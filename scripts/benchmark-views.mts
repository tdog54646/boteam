// Offline cost of the actual window commands, including a structured clone.
// Use verify-streaming-ui for end-to-end Electron / DOM measurements.
import { seed, scenarios, quantile, rounded } from './view-fixtures.mts'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { viewWorkspace } from '../tests/fixtures/workspace-views.mts'

type Sample = { sql: number; read: number; total: number; queries: number; bytes?: number }

const repeats = Number(process.argv[2] ?? 30)
assert.ok(Number.isSafeInteger(repeats) && repeats >= 3 && repeats <= 100)
async function scenario(chats: number, turns: number, rich = false, activity = false) {
  const root = await mkdtemp(join(tmpdir(), 'boteam-views-'))
  const { ws, invoke: call } = viewWorkspace(root)
  try {
    seed(ws.db, root, chats, turns, rich)
    if (activity) {
      ws.db.run('UPDATE tasks SET totalTokens=320,startedAt=createdAt')
      ws.db.run(
        `UPDATE tasks SET status=CASE (rowid/100)%4 WHEN 0 THEN 'approval' WHEN 1 THEN 'queued'
        WHEN 2 THEN 'running' ELSE 'quota' END,events=? WHERE rowid%100=0`,
        JSON.stringify([{ text: 'fixture', output: 'x'.repeat(20000) }])
      )
    }
    const modes = {
      snapshot: () => call('snapshot'),
      directory: () => call('readViews', { chatId: null }),
      current: () => call('readViews', { chatId: 'c0' }),
    }
    let sql = 0,
      queries = 0
    function measure<Result>(execute: () => Result) {
      const start = performance.now()
      const rows = execute()
      sql += performance.now() - start
      queries++
      return rows
    }
    const get = ws.db.get.bind(ws.db), all = ws.db.all.bind(ws.db)
    ws.db.get = (sql, ...args) => measure(() => get(sql, ...args))
    ws.db.all = (sql, ...args) => measure(() => all(sql, ...args))
    const paths = ['snapshot', 'directory', 'current'] as const
    const samples: Sample[][] = paths.map(() => [])
    for (let round = 0; round < repeats + 2; round++) {
      for (let j = 0; j < paths.length; j++) {
        const i = (round + j) % paths.length
        queries = sql = 0
        const start = performance.now()
        const result = await modes[paths[i]!]()
        const read = performance.now() - start
        const copy = structuredClone(result)
        const total = performance.now() - start
        if (i === 0) {
          assert.ok('messages' in copy)
          assert.equal(copy.messages.length, 2 * turns * chats)
        } else {
          assert.ok('kind' in copy && copy.kind === 'reset')
          assert.equal(copy.directory.chats.length, chats)
          assert.equal(copy.page?.chatId ?? null, i === 1 ? null : 'c0')
          assert.ok((copy.page?.messages.length ?? 0) <= 256)
        }
        const bytes = round === 2 ? Buffer.byteLength(JSON.stringify(result)) : undefined
        if (round >= 2) samples[i]!.push({ sql, read, total, queries, bytes })
      }
    }
    const result: Record<string, unknown> = { chats, turns, rich, activity, repeats }
    for (const [i, rows] of samples.entries()) {
      const ms = (k: 'sql' | 'read' | 'total', q = 0.5) =>
        rounded(
          quantile(
            rows.map(r => r[k]),
            q
          )
        )
      result[paths[i]!] = {
        sql: ms('sql'),
        main: ms('read'),
        cloneIncluded: ms('total'),
        p95: ms('total', 0.95),
        queries: rows[0]!.queries,
        jsonBytes: rows[0]!.bytes,
        samples: rows.map(({ sql, read, total }) => ({
          sql: rounded(sql),
          main: rounded(read),
          cloneIncluded: rounded(total),
        })),
      }
    }
    console.log(JSON.stringify(result))
  } finally {
    await ws.close()
    await rm(root, { recursive: true, force: true })
  }
}

for (const args of scenarios) await scenario(...args)
await scenario(100, 200, false, true)
