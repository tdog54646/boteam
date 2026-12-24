import { isSystemAccount } from '../shared/auth-errors.mts'
import { quotaFreshFor, quotaScope, cloudAccount, isProfileProvider, isManagedProvider, orderedAccounts, type ProviderAccountSettings } from '../shared/provider-accounts.mts'
import { readQuotaWindows } from './account-data.mts'
import { readProviderAccounts, writeProviderAccounts } from './provider-accounts.mts'
import type { UsageLimit } from '../shared/renderer-models.mts'
import type { Database } from './database.mts'
import type { QuotaRow, StoredAccount } from './rows.mts'
import type { QueuedTurn } from './workspace-types.mts'

// Matches Orca's next-account-resolution and account-cooldown-codec (61a98bbf).
// A limit is evidence about a payer, not a reason to poll every saved login.
const fallback = 5 * 3600_000

function available(account: StoredAccount, model:string, rows: QuotaRow[], settings: ProviderAccountSettings, now:number) {
  let scope:string = quotaScope(account.provider,model)
  if (account.provider==='antigravity' && scope==='all' && model) {
    const match=rows.find(row=>row.model===model)
    const family=match && readQuotaWindows(match.windows).find(w=>w.modelFamily)?.modelFamily
    if (family==='gemini' || family==='other') scope=family
  }
  let confirmedAt = 0, resetAt = 0, unknownReset = false
  for (const row of rows) {
    const at = Date.parse(row.updatedAt)
    const fresh = at > now - quotaFreshFor && at <= now
    for (const window of readQuotaWindows(row.windows)) {
      const family = window.modelFamily || quotaScope(account.provider,row.model)
      if (account.provider==='antigravity') {
        // A shared group may cover several Gemini models without applying
        // to a third-party model on the very same Google login.
        if (scope!=='all' && family!=='all' && scope!==family) continue
      } else if (row.model && model && row.model!==model && !window.shared &&
          !(account.provider==='claude' && scope==='fable' && family==='fable')) continue
      if (window.resetsAt && window.resetsAt<=now) continue
      if (window.remainingPercent === 0) {
        if (window.resetsAt) resetAt = Math.max(resetAt,window.resetsAt)
        else if (fresh) unknownReset = true
      }
      if (fresh && window.remainingPercent > 0 && !(account.provider==='antigravity' && scope==='all' && row.model!==model)) confirmedAt = Math.max(confirmedAt,at)
    }
  }
  for (const c of settings.cooldowns) {
    if (c.accountId!==account.id || c.until<=now ||
        (c.scope!=='all' && c.scope!==scope && !(account.provider==='antigravity' && scope==='all'))) continue
    if (!c.estimated) resetAt = Math.max(resetAt,c.until)
    else if (confirmedAt<=c.recordedAt) unknownReset = true
  }
  if (unknownReset || resetAt) return {spent:true,resetAt:unknownReset ? null : resetAt}
  return {spent:false,room:confirmedAt>0}
}

type SwitchSource = {
  account: StoredAccount
  model: string
  visited?: readonly string[]
  unavailable?: ReadonlySet<string>
  identity?: string
  subscription?: (id:string) => {email?:string; key?:string} | undefined
}

type Resolution = {
  account?: StoredAccount
  reason?: UsageLimit['reason']
  retry?: {id:string;at:number}
}

export function nextAccount(db: Database, source: SwitchSource, settings = readProviderAccounts(db), now = Date.now()) {
  return resolveNextAccount(db,source,settings,now).account
}

function sourcePayer({account,identity,subscription}:SwitchSource) {
  const proof = subscription?.(account.id)
  const observed = account.email || (identity?.includes('@') ? identity : undefined)
  const email = (observed || proof?.email)?.trim().toLowerCase()
  // A system CLI can have changed logins since the most recent rail refresh.
  const key = proof?.email && proof.email.trim().toLowerCase() !== email ? undefined : proof?.key
  return {email,key}
}

export function resolveNextAccount(db: Database, source: SwitchSource, settings = readProviderAccounts(db), now = Date.now()): Resolution {
  const {account, model, visited, unavailable, subscription} = source
  const {provider} = account
  if (cloudAccount(account)) return {reason:'billing'}
  if (!isManagedProvider(provider) || isProfileProvider(provider) && settings.selected[provider]!==account.id) return {}
  const integration=provider==='opencode' && model.includes('/') ? model.split('/')[0] : undefined
  if (integration && !account.organization?.split(', ').includes(integration)) return {}
  const order = orderedAccounts(db.accounts(),provider,settings.order[provider])
  const start = order.findIndex(candidate => candidate.id === account.id)
  const after = start === -1 ? order : [...order.slice(start+1),...order.slice(0,start)]
  const excluded = new Set([...visited ?? [],account.id])
  const paused = new Set(settings.paused[provider])
  const proof = sourcePayer(source)
  const quota = Map.groupBy(db.all<QuotaRow>(`SELECT q.* FROM quota_usage q JOIN accounts a
    ON a.id=q.accountId WHERE a.provider=?`,provider),row=>row.accountId)
  let unknown: StoredAccount | undefined
  let reason: Resolution['reason'] = 'only'
  let retry: Resolution['retry']
  const active = settings.selected[provider]
  // Concurrent stops on the same login join a choice made by the first one.
  // The caller checks that no manual selection happened in the meantime.
  const joining = active && active !== account.id
  for (const candidate of after) {
    const payer = subscription?.(candidate.id)
    if (cloudAccount(candidate) || (joining && candidate.id !== active) || excluded.has(candidate.id) ||
        (integration && !candidate.organization?.split(', ').includes(integration)) ||
        (proof.key && payer?.key === proof.key) ||
        (account.credentialSource || account.source) === (candidate.credentialSource || candidate.source) ||
        (isSystemAccount(account) && !(proof.key && payer?.key) && proof.email &&
          (candidate.email || payer?.email)?.trim().toLowerCase() === proof.email)) continue
    if (paused.has(candidate.id)) {
      if (reason==='only') reason='paused'
      continue
    }
    if (candidate.status !== 'ready' || candidate.loginState === 'signed-out' || candidate.identity.startsWith('source:') ||
        !candidate.bin || !candidate.source || unavailable?.has(candidate.id)) {
      if (reason!=='spent') reason=unavailable?.has(candidate.id) ? 'busy' : 'sign-in'
      continue
    }
    const verdict = available(candidate,model,quota.get(candidate.id) ?? [],settings,now)
    if (verdict.room) return {account:candidate}
    if (!verdict.spent) unknown ??= candidate
    else {
      reason='spent'
      if (verdict.resetAt && (!retry || retry.at>verdict.resetAt)) retry={id:candidate.id,at:verdict.resetAt}
    }
  }
  return unknown ? {account:unknown} : {reason,retry}
}

export function switchAfterLimit(db: Database, source: SwitchSource, reset: number | null, revision: number,
  confirmed?: {id:string; enableAuto?:boolean}) {
  return db.transaction(() => {
    const settings = readProviderAccounts(db)
    const {account,model} = source
    const now = Date.now()
    if (cloudAccount(account) || (!settings.automatic && !confirmed) || settings.revision !== revision || !isManagedProvider(account.provider) ||
        (reset !== null && reset <= now)) return
    if (account.provider==='opencode' && model.includes('/') && !account.organization?.split(', ').includes(model.split('/')[0]!)) return
    const scope = quotaScope(account.provider,model)
    const accounts = new Set([account.id])
    const {key} = sourcePayer(source)
    if (key) for (const candidate of orderedAccounts(db.accounts(),account.provider)) {
      if (!cloudAccount(candidate) && source.subscription?.(candidate.id)?.key===key) accounts.add(candidate.id)
    }
    const until = reset ?? now + fallback
    for (const accountId of accounts) {
      const prior = settings.cooldowns.find(c => c.accountId===accountId && c.scope===scope)
      if (!prior || (prior.estimated && reset !== null) || prior.estimated === (reset === null) && prior.until < until) {
        settings.cooldowns = settings.cooldowns.filter(c => c !== prior)
        settings.cooldowns.push({accountId,scope,until,estimated:reset===null,recordedAt:now})
      }
    }
    const next = nextAccount(db,source,settings,now)
    if (confirmed) {
      if (!next || next.id!==confirmed.id) throw new Error('可用账户已经变化，请刷新后重新选择。')
      if (confirmed.enableAuto === true) settings.automatic = true
    }
    if (next) settings.selected[account.provider] = next.id
    writeProviderAccounts(db,settings,Boolean(confirmed))
    return next
  })
}

// Preserve the exact stopped state until the next CLI has proved a new session.
// A rejected login has not yet received the prompt and can be skipped safely.
export function beforeSwitch(db:Database, task:QueuedTurn) {
  if (!task.quotaResume?.switched || !task.bot.ordinary) return
  return db.get<{accountId:string; tool:string; identity:string; verifiedKey:string; error:string; completedAt:string; startedAt:string|null}>(
    "SELECT accountId,tool,identity,verifiedKey,error,completedAt,startedAt FROM tasks WHERE id=? AND status='quota'", task.id)
}

export function rejectDestination(db:Database, task:QueuedTurn, prior:NonNullable<ReturnType<typeof beforeSwitch>>, revision:number) {
  const rejected = task.account
  const provider = rejected.provider
  if (!isManagedProvider(provider) || isSystemAccount(rejected)) return
  return db.transaction(() => {
    const account = db.account(prior.accountId)
    if (account.provider!==provider || account.identity!==prior.verifiedKey ||
        !db.run(`UPDATE tasks SET status='quota',accountId=?,tool=?,identity=?,verifiedKey=?,error=?,completedAt=?,startedAt=?
          WHERE id=? AND status='running' AND accountId=?`,account.id,prior.tool,prior.identity,prior.verifiedKey,
          prior.error,prior.completedAt,prior.startedAt,task.id,rejected.id).changes) return
    db.run(`UPDATE accounts SET info=json_set(info,'$.status','login','$.loginState','signed-out','$.reason','授权已过期，请重新授权。')
      WHERE id=? AND identity=? AND json_valid(info)`,rejected.id,rejected.identity)
    const settings = readProviderAccounts(db)
    if (settings.revision === revision && settings.selected[provider] === rejected.id) {
      if (isSystemAccount(account)) delete settings.selected[provider]
      else settings.selected[provider] = account.id
      writeProviderAccounts(db,settings,false)
    }
    return {...task,account,bot:{...task.bot,accountId:account.id},
      triedAccounts:[...task.triedAccounts ?? [],rejected.id]}
  })
}
