// Offline cost of the actual window commands, including a structured clone.
// Use verify-streaming-ui for end-to-end Electron / DOM measurements.
import { seed, scenarios, quantile, rounded } from './view-fixtures.mjs'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Workspace } from '../desktop/workspace.mts'
import { createWindowCommands } from '../desktop/window-commands.mts'
import { readWorkspaceSection } from '../desktop/workspace-snapshot.mts'
import { workspaceFeed } from '../shared/workspace-updates.mts'

const repeats = Number(process.argv[2] ?? 30)
assert.ok(Number.isSafeInteger(repeats) && repeats >= 3 && repeats <= 100)
async function scenario(chats, turns, rich = false, activity = false) {
  const root = await mkdtemp(join(tmpdir(), 'boteam-views-'))
  const updates = { snapshot: () => ({}), versionSnapshot: () => ({}) }
  const feed = workspaceFeed(
    () => ({ ...ws.snapshot(), agentUpdates: {}, agentVersions: {} }),
    key => readWorkspaceSection(ws.db, updates, key)
  )
  const ws = new Workspace({ root, adapters: {}, notify: feed.changed, notifySection: feed.changed })
  try {
    ws.schedules.close()
    seed(ws.db, root, chats, turns, rich)
    if (activity) {
      ws.db.run('UPDATE tasks SET totalTokens=320,startedAt=createdAt')
      ws.db.run(
        `UPDATE tasks SET status=CASE (rowid/100)%4 WHEN 0 THEN 'approval' WHEN 1 THEN 'queued'
        WHEN 2 THEN 'running' ELSE 'quota' END,events=? WHERE rowid%100=0`,
        JSON.stringify([{ text: 'fixture', output: 'x'.repeat(20000) }])
      )
    }
    const commands = createWindowCommands({ workspace: ws, feed, updates, host: {} })
    const context = {},
      call = (...args) => commands.invoke(context, ...args)
    const modes = {
      snapshot: () => call('snapshot'),
      directory: () => call('readViews', { chatId: null }),
      current: () => call('readViews', { chatId: 'c0' }),
    }
    let sql = 0,
      queries = 0
    for (const method of ['get', 'all']) {
      const execute = ws.db[method].bind(ws.db)
      ws.db[method] = (...args) => {
        const start = performance.now()
        const rows = execute(...args)
        sql += performance.now() - start
        queries++
        return rows
      }
    }
    const samples = Object.keys(modes).map(() => [])
    const paths = Object.keys(modes)
    for (let round = 0; round < repeats + 2; round++) {
      for (let j = 0; j < paths.length; j++) {
        const i = (round + j) % paths.length
        queries = sql = 0
        const start = performance.now()
        const result = await modes[paths[i]]()
        const read = performance.now() - start
        const copy = structuredClone(result)
        const total = performance.now() - start
        if (i === 0) assert.equal(copy.messages.length, 2 * turns * chats)
        else {
          assert.equal(copy.directory.chats.length, chats)
          assert.equal(copy.page?.chatId ?? null, i === 1 ? null : 'c0')
          assert.ok((copy.page?.messages.length ?? 0) <= 256)
        }
        const bytes = round === 2 ? Buffer.byteLength(JSON.stringify(result)) : undefined
        if (round >= 2) samples[i].push({ sql, read, total, queries, bytes })
      }
    }
    const result = { chats, turns, rich, activity, repeats }
    for (const [i, rows] of samples.entries()) {
      const ms = (k, q = 0.5) =>
        rounded(
          quantile(
            rows.map(r => r[k]),
            q
          )
        )
      result[paths[i]] = {
        sql: ms('sql'),
        main: ms('read'),
        cloneIncluded: ms('total'),
        p95: ms('total', 0.95),
        queries: rows[0].queries,
        jsonBytes: rows[0].bytes,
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
