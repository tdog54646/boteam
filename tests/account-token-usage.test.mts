import { partial } from './fixtures/partial.mts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { accountTokenUsage } from '../src/accountTokenUsage.ts'

const timestamp = (...parts: [number, number, number, number?, number?, number?]) => new Date(...parts).toISOString()

test('account usage groups measured turns by their original account and local start date', () => {
  const today = new Date(2026, 2, 2, 15)
  const start = timestamp(2026, 2, 2)
  const task = { accountId: 'personal', status: 'done', startedAt: start, totalTokens: 5, inherited: 0 }
  const tasks = [
    task,
    { ...task, startedAt: timestamp(2026, 2, 1, 23, 59, 59), completedAt: start, totalTokens: 7 },
    { ...task, startedAt: timestamp(2026, 1, 24), totalTokens: 11 },
    { ...task, startedAt: timestamp(2026, 1, 23, 23, 59, 59), totalTokens: 100 },
    { ...task, startedAt: timestamp(2026, 2, 3), totalTokens: 100 },
    { ...task, accountId: 'work', startedAt: null, createdAt: start, status: 'failed', totalTokens: 13 },
    { ...task, accountId: 'work', status: 'running', totalTokens: 3 },
    { ...task, inherited: 1 },
    { ...task, startedAt: null, createdAt: start, status: 'queued' },
    { ...task, totalTokens: null },
    { ...task, startedAt: null, createdAt: null },
  ]
  assert.deepEqual(accountTokenUsage(tasks as import('../shared/token-usage.mts').UsageRow[], today), new Map([
    ['personal', { today: 5, week: 23, month: 12 }],
    ['work', { today: 16, week: 16, month: 16 }],
  ]))
})

test('seven local days can be shorter or longer than 168 hours across daylight saving changes', () => {
  for (const [month, date] of [[2, 11], [10, 4]] as const) {
    const midnight = new Date(2026, month, date - 6)
    const tasks = [midnight, new Date(+midnight - 1)].map((start, i) => ({
      accountId: 'work', status: 'done', inherited: 0, startedAt: start.toISOString(), totalTokens: i ? 3 : 2,
    }))
    const usage = accountTokenUsage(partial(tasks), new Date(2026, month, date)).get('work')!
    assert.equal(usage.week, 2)
  }
})
