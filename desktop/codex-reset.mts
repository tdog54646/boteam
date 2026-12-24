import { isSystemAccount } from '../shared/auth-errors.mts'
import type { CodexResetOffer, CodexResetResult } from '../shared/contracts/accounts.mts'
import type { CommandArgs } from '../shared/ipc.mts'
import { currentPayer, type AccountSubscriptions } from './account-subscriptions.mts'
import { readProviderAccounts, writeProviderAccounts } from './provider-accounts.mts'
import type { WorkspaceResources } from './workspace-resources.mts'
import type { Accounts } from './accounts.mts'
import type { ComposerSettings } from './composer.mts'

type ResetContext = Pick<WorkspaceResources,'db'|'lifetime'|'closed'|'notify'|'adapters'|'bindingRevisions'> & {
  accounts: Pick<Accounts,'current'|'updating'>
  subscriptions: Pick<AccountSubscriptions,'entries'>
  composer: Pick<ComposerSettings,'readQuota'>
}

// Shared by all windows, including a detached chat or a second settings view.
const pending = new WeakSet<ResetContext>()
const handled = new WeakMap<ResetContext, Set<string>>()

export async function codexReset(
  ws: ResetContext, {accountId, proof}: CommandArgs<'codexReset'>,
  confirm: (offer: CodexResetOffer, organization?: string | null) => Promise<boolean>,
): Promise<CodexResetResult> {
  if (typeof accountId !== 'string' || !accountId || accountId.length > 256 ||
    (proof !== undefined && (typeof proof !== 'string' || !/^[a-f0-9]{64}$/.test(proof)))) return {state:'stale'}
  if (pending.has(ws)) return {state:'busy'}
  if (proof && handled.get(ws)?.has(proof)) return {state:'stale'}
  const reset = ws.adapters.codex?.resetCredits
  if (!reset) return {state:'unavailable'}
  if (proof) pending.add(ws)
  let submitted = false
  try {
    let account = ws.db.account(accountId)
    if (account.provider !== 'codex') return {state:'stale'}
    const system = isSystemAccount(account)
    if (system) account = await ws.accounts.current(account)
    const revision = ws.bindingRevisions.get(accountId)
    const signal = ws.lifetime.signal
    const current = () => {
      if (ws.closed || signal.aborted || ws.accounts.updating.has(accountId) ||
          revision !== ws.bindingRevisions.get(accountId)) return false
      const selected = readProviderAccounts(ws.db).selected.codex
      if (system ? !!selected : selected !== accountId) return false
      const stored = ws.db.account(accountId)
      return account.status === 'ready' && stored.status === 'ready' &&
        stored.identity === account.identity && stored.source === account.source &&
        stored.credentialSource === account.credentialSource && stored.bin === account.bin
    }
    if (!current()) return {state:'stale'}
    const offer = await reset({account,signal})
    if (!current()) return {state:'stale'}
    if (offer.state !== 'offer') return offer
    if (offer.proof && handled.get(ws)?.has(offer.proof)) return {state:'stale'}
    if (!proof) return offer
    if (offer.proof !== proof) return {state:'stale'}
    // No provider connection is kept open during a native confirmation. The
    // adapter re-attests the *same* account, scope, eligibility and offer.
    if (!await confirm(offer, account.organization)) return {state:'cancelled'}
    if (!current()) return {state:'stale'}
    const startedAt=Date.now()
    const payer=currentPayer(ws.subscriptions,accountId)?.key
    submitted = true
    const result = await reset({account,signal,confirmed:{proof,isCurrent:current}})
    if (result.state === 'reset' || result.state === 'alreadyRedeemed') {
      const recent = handled.get(ws) ?? new Set<string>()
      recent.add(proof)
      if (recent.size > 100) recent.delete(recent.values().next().value!)
      handled.set(ws,recent)
      // A reset has been acknowledged. Drop an older limit only if a second,
      // authenticated account-level reading also shows available quota.
      if (current()) {
        const fresh = await ws.composer.readQuota(account,'',true).catch(()=>null)
        if (fresh?.scope === 'account' && fresh.windows.length && fresh.windows.every(w=>w.remainingPercent>0) &&
            Date.parse(fresh.updatedAt) >= startedAt && current()) {
          const settings = readProviderAccounts(ws.db)
          settings.cooldowns = settings.cooldowns.filter(c => c.recordedAt>startedAt || c.scope!=='all' ||
            (c.accountId!==accountId && (!payer || currentPayer(ws.subscriptions,c.accountId)?.key!==payer)))
          writeProviderAccounts(ws.db,settings,false)
          ws.notify()
        }
      }
    }
    return result
  } catch {
    return {state:submitted ? 'uncertain' : 'unavailable'}
  } finally {
    if (proof) pending.delete(ws)
  }
}
