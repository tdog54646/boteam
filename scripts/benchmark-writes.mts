// Exercise BoTeam's existing send, guard, publish and completion path. An
// in-memory adapter replaces the external agent. No network or user profile.
import assert from 'node:assert/strict'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Workspace } from '../desktop/workspace.mts'
import { workspaceFeed } from '../shared/workspace-updates.mts'
import { seed, quantile } from './view-fixtures.mts'

const count = Number(process.argv[2] ?? 60)
assert.ok(Number.isSafeInteger(count) && count >= 3 && count <= 500)
const root = await mkdtemp(join(tmpdir(), 'boteam-sends-'))
const feed = workspaceFeed(() => assert.fail('Writes must not read a full workspace'))
const ws = new Workspace({
  root,
  notify: feed.changed,
  notifySection: feed.changed,
  notifyChats: chatIds => feed.changed({ chatIds }),
  adapters: {
    codex: {
      permissionModes: ['default'],
      detect: () => assert.fail('Unexpected account discovery'),
      prepare: async () => assert.fail('Unexpected account setup'),
      async run({ emit }) {
        emit({ type: 'identity', value: 'local' })
        emit({ type: 'text', value: '检查完成' })
      },
    },
  },
})
const { db } = ws
type Phase = 'send' | 'publish'
const transactions: { phase: Phase; elapsed: number }[] = []
let phase: Phase | null
const execute = db.run.bind(db),
  transaction = db.transaction.bind(db)
try {
  ws.schedules.close()
  seed(db, root, 100, 200)
  // Time the actual transactions. Ignore scheduling, stats and all unrelated
  // writes when determining the duration of each of these two phases.
  db.run = (sql, ...params) => {
    if (/INSERT INTO tasks\s*\(/i.test(sql)) phase = 'send'
    if (/UPDATE tasks SET status='done'/i.test(sql)) phase = 'publish'
    return execute(sql, ...params)
  }
  db.transaction = action => {
    phase = null
    const start = performance.now()
    const result = transaction(action)
    const elapsed = performance.now() - start
    if (phase) transactions.push({ phase, elapsed })
    return result
  }
  const metrics = ['send', 'publish', 'submit', 'total'] as const
  const samples: Record<typeof metrics[number], number>[] = []
  for (let i = -5; i < count; i++) {
    if (i === 0) {
      // Measure bytes appended by this batch alone, before any checkpoint.
      db.db.exec('PRAGMA wal_checkpoint(TRUNCATE); PRAGMA wal_autocheckpoint=0;')
    }
    transactions.length = 0
    const start = performance.now()
    await ws.handle('send', { chatId: 'c0', recipients: ['b'], text: '检查 ' + i })
    const sent = performance.now()
    await Promise.all(ws.lanes.values())
    const complete = performance.now()
    assert.equal(db.get('SELECT status FROM tasks ORDER BY rowid DESC LIMIT 1')?.status, 'done')
    assert.deepEqual(
      transactions.map(t => t.phase),
      ['send', 'publish']
    )
    if (i >= 0)
      samples.push({
        send: transactions[0]!.elapsed,
        publish: transactions[1]!.elapsed,
        submit: sent - start,
        total: complete - start,
      })
  }
  const walBytes = (await stat(join(root, 'workspace.sqlite3-wal'))).size
  const pages = db.get('PRAGMA page_count')!.page_count
  assert.equal(db.get('SELECT count(*) AS n FROM tasks')?.n, 20000 + count + 5)
  const report = Object.fromEntries(
    metrics.map(key => {
      const values = samples.map(row => row[key])
      return [key, { median: quantile(values, 0.5), p95: quantile(values, 0.95) }]
    })
  )
  console.log(JSON.stringify({ kind: 'write', count, walBytes, pages, ms: report, samples }))
} finally {
  await ws.close()
  await rm(root, { recursive: true, force: true })
}
