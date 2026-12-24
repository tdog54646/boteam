import type { Account, Quota, QuotaWindow } from '../src/model.ts'
import { partial } from './fixtures/partial.mts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { accountRailQuotaReadings, onQuotaReset, subscribedRailAccounts } from '../src/accountRailQuotas.ts'

const now = Date.parse('2026-11-29T12:00:00Z')

test('long quota windows cross the timer limit without an early refresh and can be cancelled', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now })
  const limit = 2_147_483_647
  const seen: number[] = []
  onQuotaReset(now + limit + 10, deadline => seen.push(deadline))
  const stop = onQuotaReset(now + limit + 20, () => assert.fail('closed panel refreshed'))
  t.mock.timers.tick(limit)
  assert.deepEqual(seen, [])
  stop!()
  t.mock.timers.tick(30)
  assert.deepEqual(seen, [now + limit + 10])
})

test('quota reset rechecks the clock after an early wake and fires only once', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let wall = now
  t.mock.method(Date, 'now', () => wall)
  const seen: number[] = []
  onQuotaReset(now + 100, value => seen.push(value))
  wall -= 1000
  t.mock.timers.tick(101)
  assert.deepEqual(seen, [])
  wall = now + 200
  t.mock.timers.tick(2000)
  assert.deepEqual(seen, [now + 100])
  assert.equal(onQuotaReset(Infinity, () => assert.fail('no deadline')), undefined)
})
const window = (minutes: number, remainingPercent: number, options: Partial<QuotaWindow> = {}) => ({ minutes, remainingPercent, ...options })
function reading(accountId: string, model: string, windows: QuotaWindow[], age = 0): Quota {
  return { accountId, model, scope: model ? 'model' : 'account', windows, updatedAt: new Date(now - age).toISOString() }
}

test('the rail uses current subscription evidence and groups bindings of the same provider identity', () => {
  const proof = {key:'team-1', email:'one@example.test', plan:'Plus', expiresAt:now + 1000}
  const accounts = partial<Account[]>([
    {id:'native', provider:'codex', status:'ready', subscription:proof},
    {id:'managed', provider:'codex', status:'ready', note:'Work', subscription:proof},
    {id:'second', provider:'codex', status:'ready', subscription:{...proof,key:'team-2',email:'two@example.test'}},
    {id:'other', provider:'antigravity', status:'ready', subscription:{...proof,plan:'Google AI Pro'}},
    {id:'free', provider:'codex', status:'ready', plan:'free'},
    {id:'api', provider:'claude', status:'ready'},
    {id:'stale', provider:'codex', status:'ready', plan:'pro', subscription:{...proof,expiresAt:now}},
    {id:'unverified', provider:'codex', status:'ready', plan:'plus'},
  ])
  const rows = subscribedRailAccounts(accounts, now)
  assert.deepEqual(rows.map(row => [row.id, row.bindingIds]), [
    ['managed',['native','managed']], ['second',['second']], ['other',['other']],
  ])
  assert.deepEqual(rows.map(row => row.email), ['one@example.test','two@example.test','one@example.test'])
  assert.deepEqual(subscribedRailAccounts(accounts, now + 1000), [])

  const old = reading('managed', '', [window(300,90)], 10_000)
  const zero = reading('native', '', [window(300,0)])
  assert.deepEqual(accountRailQuotaReadings(rows, [old,zero], now), [{...zero,accountId:'managed'}])
})

test('Antigravity keeps both periods tied to one Gemini model even when the bound model only reports a single period', () => {
  const account = partial<Account>({ id: 'agy', provider: 'antigravity', model: 'gemini-pro' })
  const pro = reading('agy', 'gemini-pro', [window(300, 74)], 15_000)
  const flash = reading('agy', 'gemini-flash', [window(10080, 52)], 3_000)
  const claude = reading('agy', 'claude-sonnet', [window(10080, 2)])
  const gpt = reading('agy', 'gpt-5', [window(300, 6), window(10080, 4)])
  const shared = reading('agy', '', [window(10080, 8, { shared: true })])
  const expired = reading('agy', 'gemini-preview', [window(10080, 9, { resetsAt: now })])
  const snapshots = [gpt, flash, expired, pro, claude, shared]

  assert.deepEqual(accountRailQuotaReadings([account], snapshots, now), [pro])
  // A non-Gemini binding falls back to the most recent live Gemini reading.
  assert.deepEqual(accountRailQuotaReadings([{ ...account, model: 'gpt-5' }], snapshots, now), [flash])
  assert.deepEqual(accountRailQuotaReadings([account], [claude, gpt, shared, expired], now), [])
})

test('ready provider logins stay visible without a paid plan, without merging by email or revealing expired proof', () => {
  const native = {id:'local', provider:'antigravity', identity:'native:antigravity', status:'ready', loginState:'native'} as const
  const expired = {key:'old', email:'stale@example.test', plan:'Pro', expiresAt:now}
  const rows = subscribedRailAccounts(partial<Account[]>([
    {...native, subscription:expired},
    {id:'cc',provider:'claude',identity:'native:claude',status:'ready',loginState:'native'},
    {id:'free',provider:'codex',identity:'native:codex',status:'ready',loginState:'native'},
    {id:'a',provider:'codex',identity:'chatgpt:a',email:'same@example.test',status:'ready'},
    {id:'b',provider:'codex',identity:'chatgpt:b',email:'same@example.test',status:'ready'},
    {...native,id:'missing',status:'missing'},
    {...native,id:'signed-out',loginState:'signed-out'},
    {...native,id:'cloud',identity:'agy-cloud:account'},
    {...native,id:'other',provider:'hermes',identity:'native:hermes'},
    {id:'gateway',provider:'claude',identity:'gateway:team',loginState:'gateway',status:'ready'},
  ]),now)
  assert.deepEqual(rows.map(row=>row.id).sort(),['a','b','cc','free','local'])
  assert.ok(rows.every(row=>row.bindingIds.length === 1 && row.nextExpiry > now))
  assert.equal(rows.find(row=>row.id==='local')?.email,undefined)
})

test('mixed quota group labels are filtered per window only for Antigravity', () => {
  const accounts = partial<Account[]>([{ id: 'agy', provider: 'antigravity' }, { id: 'codex', provider: 'codex' }])
  const valid = window(300, 74, { group: 'Gemini Pro' })
  const other = window(10080, 11, { group: 'Claude / GPT' })
  const mixed = reading('agy', 'native-model-128', [valid, other])
  const generic = reading('codex', '', [other])
  assert.deepEqual(accountRailQuotaReadings(accounts, [mixed, generic], now),
    [{ ...mixed, windows: [valid] }, generic])
})
