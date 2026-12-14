import type { WorkspaceResources } from './workspace-resources.mts'
import type { Account } from '../shared/renderer-models.mts'
import type { Accounts } from './accounts.mts'
import { isSystemAccount } from '../shared/auth-errors.mts'

type SubscriptionContext = Pick<WorkspaceResources, 'db' | 'closed' | 'lifetime' | 'adapters' | 'notify' | 'startup'> & {
  accounts: Pick<Accounts, 'locateSystem'>
}

interface SubscriptionEntry {
  id: string
  binding: string
  queued: boolean
  controller: AbortController
  timer?: NodeJS.Timeout
  value?: Account['subscription']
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
      if (this.workspace.startup || account.status !== 'ready' || !this.workspace.adapters[account.provider]?.subscription) continue
      active.add(account.id)
      const binding = JSON.stringify([account.provider,account.identity,account.source,account.bin,account.bindingRevision])
      let entry = this.entries.get(account.id)
      if (entry?.binding !== binding) {
        if (entry) this.discard(entry)
        entry = {id:account.id, binding, queued:true, controller:new AbortController()}
        this.entries.set(account.id, entry)
      }
      if (entry.value && entry.value.expiresAt > Date.now()) account.subscription = entry.value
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
    const signal = entry.controller.signal
    try {
      let account = this.workspace.db.account(entry.id)
      if (isSystemAccount(account)) {
        const paths = await this.workspace.accounts.locateSystem(account.provider)
        account = {...account,...paths, bin:paths.bin || ''}
      }
      if (account.bin && !signal.aborted) {
        const evidence = await this.workspace.adapters[account.provider]?.subscription?.({account, signal})
        if (evidence?.key && evidence.email && evidence.plan) {
          proof = {key:account.provider + ':' + evidence.key, email:evidence.email, plan:evidence.plan, expiresAt:Date.now() + validFor}
        }
      }
    } catch {
      // A failed native read cannot establish a subscription.
    }
    if (signal.aborted) return
    const changed = Boolean(entry.value || proof)
    entry.value = proof
    entry.timer = setTimeout(() => {
      entry.queued = true
      this.pump()
    }, proof ? refreshAfter : retryAfter)
    entry.timer.unref()
    if (changed) this.workspace.notify()
  }
}
