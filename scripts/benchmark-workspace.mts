// Local CPU/SQLite costs only. No native model, network, Electron scheduling or DOM paint.
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Workspace } from '../desktop/workspace.mts'
import { prepare, type SqlBindings } from '../desktop/sqlite.mts'
import type { WorkspaceSnapshot } from '../shared/renderer-models.mts'
import { readWorkspaceSection } from '../desktop/workspace-snapshot.mts'
import { workspaceFeed, applyReplyUpdates, applyWorkspaceUpdates } from '../shared/workspace-updates.mts'
import { chatTimeline } from '../src/turnModel.ts'
import { inlineFiles } from '../src/inlineFiles.ts'
import { parseFileReference } from '../shared/file-preview-rules.mts'

const turns = Number(process.argv[2] ?? 5000)
assert.ok(Number.isSafeInteger(turns) && turns > 0 && turns <= 50000, 'Expected 1–50000 turns')
const root = await mkdtemp(join(tmpdir(), 'boteam-bench-'))
const app = new Workspace({ root, adapters: {} })
const db = app.db
const chatId = 'chat'
const stamp = '2026-01-01T00:00:00Z'
function seed() {
  db.run("INSERT INTO chats VALUES('chat','direct','Benchmark',?)", stamp)
  const message = db.db.prepare(`INSERT INTO messages(id,chatId,botId,author,name,text,createdAt,recipients,taskId)
    VALUES(?,'chat',?,?,?,? ,?,'["bot"]',?)`)
  const task = db.db.prepare(`INSERT INTO tasks(id,chatId,botId,accountId,messageId,status,tool,createdAt,events)
    VALUES(?,'chat','bot','local',?,?,'codex',?,'[{"kind":"command","text":"pwd"}]')`)
  for (let i = 1; i <= turns; i++) {
    message.run('u' + i, null, 'user', '我', '核对输出 ' + i, stamp, null)
    task.run('t' + i, 'u' + i, i === turns ? 'running' : 'done', stamp)
    message.run('r' + i, 'bot', 'bot', 'Tester', 'Summary '.repeat(24), stamp, 't' + i)
  }
}

// Same associations as the original Conversation render, without creating React elements.
function scan({ messages, tasks }: WorkspaceSnapshot) {
  const replied = new Set(messages.map(m => m.taskId).filter(Boolean))
  const parents = new Set(messages.map(m => m.id))
  let count = tasks.filter(t => !parents.has(t.messageId) && !replied.has(t.id)).length
  for (const m of messages) {
    if (m.taskId && tasks.find(t => t.id === m.taskId)) count++
    count += tasks.filter(t => t.messageId === m.id && !replied.has(t.id)).length
  }
  return count
}
function indexed({ messages, tasks, chats }: WorkspaceSnapshot) {
  const { byTask, pending } = chatTimeline(messages, chats[0]!, tasks)
  let count = pending.get(null)?.length || 0
  for (const m of messages) {
    if (m.taskId && byTask.get(m.taskId)) count++
    count += pending.get(m.id)?.length || 0
  }
  return count
}
function median(fn: () => void, batch = 1) {
  const samples = []
  for (let run = 0; run < 9; run++) {
    const start = performance.now()
    for (let i = 0; i < batch; i++) fn()
    if (run >= 2) samples.push((performance.now() - start) / batch)
  }
  return samples.sort((a, b) => a - b)[3]!
}
function report(label: string, baseline: number, optimized: number, precision = 3) {
  console.log(`${label}   ${baseline.toFixed(precision)} → ${optimized.toFixed(precision)}   ${(baseline / optimized).toFixed(1)}×`)
}

// The original path resolver copied and filtered the entire file set once per
// code span. This fixture consists entirely of short, unique relative paths.
function measureFileLinks(count: number) {
  const known = new Set(Array.from({ length: count }, (_, i) => '/project/src/' + i + '/index.js'))
  const text = [...known].map(file => '`' + file.slice(9) + '`').join(' ')
  function scanFiles() {
    const files = new Set(known), references = new Map<string, string>()
    for (const [, code] of text.matchAll(/(?<!`)`([^`\n]{1,240})`(?!`)/g)) {
      const { path } = parseFileReference(code!)!
      const suffix = '/' + path
      const matches = [...files].filter(file => file.endsWith(suffix))
      if (matches.length === 1) references.set(path, matches[0]!)
    }
    return references
  }
  const direct = () => inlineFiles(text, known).references
  const matches = scanFiles()
  assert.equal(matches.size, count)
  assert.deepEqual(direct(), matches)
  report(`Resolve ${count} inline file links (ms)`, median(scanFiles), median(direct))
}

try {
  console.log(`${turns} turns · Node ${process.version} · median of 7 samples after 2 warm-ups`)
  const uncached: typeof db = Object.create(db)
  uncached.all = <Row extends object>(sql: string, ...args: SqlBindings) => prepare<Row>(db.db, sql).all(...args)
  uncached.get = <Row extends object>(sql: string, ...args: SqlBindings) => prepare<Row>(db.db, sql).get(...args)
  assert.deepEqual(uncached.snapshot(), db.snapshot())
  report('Read empty database snapshot (ms)', median(() => uncached.snapshot(), 50), median(() => db.snapshot(), 50))
  db.transaction(seed)
  const updates = {snapshot: () => ({}), versionSnapshot: () => ({})}
  const feed = workspaceFeed(() => ({ ...app.snapshot(), agentUpdates: {}, agentVersions: {} }),
    section => readWorkspaceSection(db, updates, section))
  function snapshot() {
    const state = structuredClone(feed.read())
    assert.ok('messages' in state)
    return state
  }
  let view = snapshot()
  assert.equal(scan(view), turns)
  assert.equal(indexed(view), turns)
  report('Match messages to tasks (ms)', median(() => scan(view)), median(() => indexed(view)))
  const update = db.db.prepare('UPDATE messages SET text=?,segments=? WHERE id=?')
  let sequence = 0
  let payload: ReturnType<typeof feed.read> | undefined
  function write() {
    const text = 'Summary '.repeat(24) + (++sequence)
    const segments = JSON.stringify([{ id: 's', text }])
    const id = 'r' + turns
    update.run(text, segments, id)
    return { id, chatId, text, segments }
  }
  const full = median(() => {
    write()
    view = snapshot()
  })
  const bytes = (obj: unknown) => Buffer.byteLength(JSON.stringify(obj))
  const fullSize = bytes(view)
  feed.changed()
  view = snapshot()
  function stream() {
    feed.changed(write())
    payload = structuredClone(feed.read(view.revision))
    const next = 'replies' in payload ? applyReplyUpdates(view, payload) : payload
    assert.ok(next)
    view = next
  }
  const partial = median(stream, 10)
  assert.ok(payload && 'replies' in payload)
  assert.deepEqual(view, structuredClone(feed.read()))
  report('Write, snapshot, structured clone and merge (ms)', full, partial)
  report('Snapshot payload (JSON bytes)', fullSize, bytes(payload), 0)
  // Same pin write, same SQLite file. Compare the legacy full-read request
  // against the negotiated section batch, including IPC-style cloning on each.
  const pin = db.db.prepare(`INSERT INTO chat_organization(chatId,pinned) VALUES(?,1)
    ON CONFLICT(chatId) DO UPDATE SET pinned=1-pinned`)
  function toggle(useSections: boolean) {
    pin.run(chatId)
    feed.changed('chatFlags')
    payload = structuredClone(feed.read(view.revision, useSections))
    const next = 'replies' in payload ? applyWorkspaceUpdates(view, payload) : payload
    assert.ok(next)
    view = next
  }
  const legacy = median(() => toggle(false))
  assert.equal('replies' in payload, false)
  const size = bytes(payload)
  feed.changed()
  view = snapshot()
  const history = view.messages
  const flags = median(() => toggle(true), 10)
  assert.equal(payload.sections?.[0]?.section, 'chatFlags')
  assert.equal(view.messages, history)
  assert.deepEqual(view, structuredClone(feed.read()))
  report('Pin chat, clone and merge (ms)', legacy, flags)
  report('Pin update payload (JSON bytes)', size, bytes(payload), 0)
  measureFileLinks(Math.min(turns, 5000))
} finally {
  await app.close()
  await rm(root, { recursive: true, force: true })
}
