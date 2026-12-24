import type { WorkspaceResources } from './workspace-resources.mts'
import type { Account } from '../shared/renderer-models.mts'
import type { Accounts } from './accounts.mts'
import type { ComposerSettings } from './composer.mts'
import { isSystemAccount } from '../shared/auth-errors.mts'

type SubscriptionContext = Pick<WorkspaceResources, 'db' | 'closed' | 'lifetime' | 'adapters' | 'notify' | 'startup'> & {
  accounts: Pick<Accounts, 'locateSystem' | 'updating'>
  composer: Pick<ComposerSettings, 'recordQuota'>
}

interface SubscriptionEntry {
  id: string
  binding: string
  queued: boolean
  controller: AbortController
  timer?: NodeJS.Timeout
  value?: Account['subscription']
  nativeLogin?: Account['nativeLogin']
  unscoped?: boolean
}
// A local fallback ID can distinguish two rows in the rail. Only a provider-issued
// scope proves that two logins with the same email have separate quotas.
export function currentPayer(source:Pick<AccountSubscriptions,'entries'>, id:string) {
  const entry = source.entries.get(id)
  const proof = entry?.value
  if (!proof || proof.expiresAt <= Date.now()) return
  return {email:proof.email, key:entry.unscoped ? undefined : proof.key}
}
const refreshAfter = 4 * 60_000
const validFor = 5 * 60_000
const retryAfter = 60_000

// Evidence belongs to the current native login. Keep it out of saved accounts
// and backups, which can outlive a logout or a change of workspace.
export class AccountSubscriptions {
  readonly workspace: SubscriptionContext
  readonly entries: Map<string, SubscriptionEntry>
  readonly pending: Set<Promise<void>>

  constructor(workspace: SubscriptionContext) {
    this.workspace = workspace
    this.entries = new Map()
    this.pending = new Set()
    workspace.lifetime.signal.addEventListener('abort', () => {
      for (const entry of this.entries.values()) this.discard(entry)
      this.entries.clear()
    }, {once:true})
  }
  discard(entry: SubscriptionEntry) {
    clearTimeout(entry.timer)
    entry.controller.abort()
  }
  attach(accounts: Account[]) {
    if (this.workspace.closed) return
    const active = new Set()
    for (const account of accounts) {
      delete account.subscription
      delete account.nativeLogin
      if (this.workspace.startup || account.status !== 'ready' || account.loginState === 'signed-out' ||
        !this.workspace.adapters[account.provider]?.subscription) continue
      active.add(account.id)
      const binding = JSON.stringify([account.provider,account.identity,account.source,account.bin,account.bindingRevision])
      let entry = this.entries.get(account.id)
      if (entry?.binding !== binding) {
        if (entry) this.discard(entry)
        entry = {id:account.id, binding, queued:true, controller:new AbortController()}
        this.entries.set(account.id, entry)
      }
      if (entry.value && entry.value.expiresAt > Date.now()) account.subscription = entry.value
      if (entry.nativeLogin && entry.nativeLogin.expiresAt > Date.now()) account.nativeLogin = entry.nativeLogin
    }
    for (const [id, entry] of this.entries) {
      if (!active.has(id)) {
        this.discard(entry)
        this.entries.delete(id)
      }
    }
    this.pump()
  }
  pump() {
    for (const entry of this.entries.values()) {
      if (this.pending.size >= 2 || this.workspace.closed) return
      if (!entry.queued) continue
      entry.queued = false
      const check = this.check(entry)
      this.pending.add(check)
      void check.finally(() => {
        this.pending.delete(check)
        this.pump()
      })
    }
  }
  async check(entry: SubscriptionEntry) {
    let proof
    let nativeLogin: Account['nativeLogin']
    const signal = entry.controller.signal
    try {
      let account = this.workspace.db.account(entry.id)
      if (isSystemAccount(account)) {
        const paths = await this.workspace.accounts.locateSystem(account.provider)
        account = {...account,...paths, bin:paths.bin || ''}
      }
      if (account.bin && !signal.aborted) {
        const evidence = await this.workspace.adapters[account.provider]?.subscription?.({account, signal,
          reportEmail: email => {
            if (isSystemAccount(account) && !signal.aborted && email.length <= 254 && /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(email))
              nativeLogin = {email:email.toLowerCase(),expiresAt:Date.now()+validFor}
          },
          // A successful native /usage report is useful even if the paid-tier
          // check takes longer or fails. It is never evidence for auto-switching.
          reportUsage: report => {
            if (signal.aborted || this.workspace.closed || this.workspace.accounts.updating.has(entry.id) ||
              account.provider !== 'antigravity' || !isSystemAccount(account)) return
            const current = this.workspace.db.account(entry.id)
            if (current.status !== 'ready' || current.loginState === 'signed-out' || current.identity !== account.identity ||
              current.bin !== account.bin || current.source !== account.source || !isSystemAccount(current)) return
            for (const reading of report.related?.slice(0,100) || []) this.workspace.composer.recordQuota(entry.id,reading)
            if (this.workspace.composer.recordQuota(entry.id,report)) this.workspace.notify()
          },
        })
        if (evidence?.key && evidence.email && evidence.plan) {
          entry.unscoped = evidence.unscoped
          proof = {key:account.provider + ':' + evidence.key, email:evidence.email, plan:evidence.plan, expiresAt:Date.now() + validFor}
        }
      }
    } catch {
      // A failed native read cannot establish a subscription.
    }
    if (signal.aborted) return
    const changed = Boolean(entry.value || proof || entry.nativeLogin || nativeLogin)
    entry.value = proof
    entry.nativeLogin = proof ? undefined : nativeLogin
    entry.timer = setTimeout(() => {
      entry.queued = true
      this.pump()
    }, proof || nativeLogin ? refreshAfter : retryAfter)
    entry.timer.unref()
    if (changed) this.workspace.notify()
  }
}
