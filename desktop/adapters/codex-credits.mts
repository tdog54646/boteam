import { createHash } from 'node:crypto'
import type { CodexResetResult } from '../../shared/contracts/accounts.mts'
import type { ResetRequest } from './types.mts'
import type { CodexHints } from './codex-types.mts'
import type { CodexRpc } from './codex-rpc.mts'

// Credits are separate from cash, included usage and rollover. Never derive
// them from a quota window and never claim them during ordinary quota probes.
export async function codexCredits(
  rpc: CodexRpc, hints: CodexHints, workspace: string | undefined, request: ResetRequest,
): Promise<CodexResetResult> {
  const unavailable = {state:'unavailable'} as const
  if (hints.systemDefault && (hints.provider !== 'openai' || !hints.subscriptionTransport)) return unavailable
  const {account} = await rpc.request('account/read',{refreshToken:false})
  const email = account?.email
  if (account?.type !== 'chatgpt' || typeof email !== 'string' || email.length > 320 ||
    !/^[^\s@\x00-\x1f\u202a-\u202e\u2066-\u2069]+@[^\s@\x00-\x1f\u202a-\u202e\u2066-\u2069]+$/.test(email)) return unavailable
  const limits = await rpc.request('account/rateLimits/read',{},8000)
  const owner = limits?.accountId
  if (typeof owner !== 'string' || !/^[a-zA-Z0-9_-]{1,200}$/.test(owner) || (workspace && workspace !== owner)) return unavailable
  const summary = limits.rateLimitResetCredits
  const count = summary?.availableCount
  if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) return unavailable
  const rows = summary?.credits
  const now = Date.now()
  if (rows != null && !Array.isArray(rows)) return unavailable
  const available = rows?.slice(0,100).filter(r => r?.status === 'available' &&
    (!r.resetType || r.resetType === 'codexRateLimits') && typeof r.id === 'string' &&
    r.id.length > 0 && r.id.length <= 1024 &&
    (r.expiresAt == null || (Number.isSafeInteger(r.expiresAt) && r.expiresAt * 1000 > now && r.expiresAt < 8640000000000)))
  const credit = available?.sort((a,b)=>(a.expiresAt ?? Infinity)-(b.expiresAt ?? Infinity))[0]
  if (count && rows && !credit) return unavailable
  const expiresAt = credit?.expiresAt ? credit.expiresAt * 1000 : undefined
  const bucket = limits.rateLimitsByLimitId?.codex ?? limits.rateLimits
  // The provider decides eligibility. Never offer to consume a credit for an
  // untouched or expired window, or for an unrelated per-model allowance.
  const threshold = expiresAt && expiresAt - now <= 48*3600_000 ? 0 : 20
  const eligible = count > 0 && (!bucket?.limitId || bucket.limitId === 'codex') &&
    [bucket?.primary, bucket?.secondary].some(w => w && typeof w.usedPercent === 'number' &&
      w.usedPercent > threshold && w.usedPercent <= 100 && (w.resetsAt == null || w.resetsAt * 1000 > now))
  const proof = eligible ? createHash('sha256').update(JSON.stringify([
    'boteam-codex-reset-v1', owner, email.toLowerCase(), request.account.identity, count, credit?.id, expiresAt,
    bucket?.primary?.resetsAt, bucket?.secondary?.resetsAt,
  ])).digest('hex') : undefined
  if (!request.confirmed) return {state:'offer',count,expiresAt,email,workspaceSuffix:owner.slice(-8),proof}
  if (!proof || request.confirmed.proof !== proof || request.signal.aborted || !request.confirmed.isCurrent())
    return {state:'stale'}
  // Retrying the same offer after an ambiguous transport failure (including a
  // process restart) must use the same idempotency key.
  const idempotencyKey = [proof.slice(0,8),proof.slice(8,12),'8'+proof.slice(13,16),'a'+proof.slice(17,20),proof.slice(20,32)].join('-')
  try {
    const {outcome} = await rpc.request('account/rateLimitResetCredit/consume',{
      idempotencyKey, ...(credit?.id && {creditId:credit.id}),
    },15_000)
    if (outcome === 'reset' || outcome === 'alreadyRedeemed' || outcome === 'noCredit' || outcome === 'nothingToReset')
      return {state:outcome}
  } catch {
    // A timeout does not tell us whether the server processed the request.
  }
  return {state:'uncertain'}
}
