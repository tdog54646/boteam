import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Workspace } from '../desktop/workspace.mts'
import { readWorkspaceSection } from '../desktop/workspace-snapshot.mts'
import { applyReplyUpdates, applyWorkspaceUpdates, workspaceFeed } from '../shared/workspace-updates.mts'

const snapshot = () => ({
  chats: [{ id: 'a', pinned: false, unread: true }, { id: 'b', pinned: false, unread: false }],
  messages: [{ id: 'm', author: 'bot', chatId: 'a', text: 'old' }],
  groupReviews: [{ reviewTaskId: 'r', unread: 1 }],
  notifications: { completed: false, failed: false, schedule: false, approval: false },
  sideChats: [], tasks: [], composerSettings: [], agentVersions: {}, agentUpdates: {},
})
const flags = { section: 'chatFlags', chats: [{ id: 'a', pinned: true, unread: false }], unreadReviews: [] }
const reply = { id: 'm', chatId: 'a', text: 'new', segments: null }

test('fast and slow windows coalesce replies and sections independently, with safe legacy and structural fallback', () => {
  let reads = 0
  const feed = workspaceFeed(snapshot, section => {
    reads++
    assert.equal(section, 'chatFlags')
    return flags
  })
  const original = feed.read()
  feed.changed(reply)
  feed.changed('chatFlags')
  feed.changed('chatFlags')
  const batch = feed.read(original.revision, true)
  assert.equal(reads, 1)
  assert.deepEqual(batch.sections, [flags])
  assert.equal(applyReplyUpdates(original, batch), null)
  assert.equal(feed.read(original.revision).replies, undefined)
  const fast = applyWorkspaceUpdates(original, batch)
  assert.equal(fast.chats[1], original.chats[1])
  assert.equal(fast.groupReviews[0].unread, 0)
  assert.equal(fast.messages[0].text, 'new')
  assert.deepEqual(fast.chats[0], flags.chats[0])
  feed.changed({ ...reply, text: 'latest' })
  const later = feed.read(fast.revision, true)
  assert.equal(later.sections, undefined)
  const slow = applyWorkspaceUpdates(original, feed.read(0, true))
  assert.deepEqual(slow, applyWorkspaceUpdates(fast, later))
  assert.equal(original.chats[0].unread, true)
  assert.equal(original.groupReviews[0].unread, 1)
  assert.equal(applyWorkspaceUpdates(fast, batch), null)
  feed.changed()
  feed.changed('chatFlags')
  assert.equal(feed.read(slow.revision, true).replies, undefined)
  const legacy = workspaceFeed(snapshot)
  legacy.changed('notifications')
  assert.equal(legacy.read(0, true).replies, undefined)
})

test('unknown sections, duplicates, invalid flags and stale targets cannot partially overwrite a window', () => {
  const original = { ...snapshot(), revision: 0 }
  const next = { since: 0, revision: 1, replies: [reply] }
  for (const sections of [
    [{ section: 'accounts', accounts: [] }], [flags, flags], [null], true,
    [{ ...flags, unreadReviews: ['missing'] }], [{ ...flags, chats: [{ ...flags.chats[0], id: 'unknown' }] }],
    [{ ...flags, chats: [{ ...flags.chats[0], pinned: 'no' }] }], [{ ...flags, chats: [...flags.chats, ...flags.chats] }],
    [{ section: 'composerSettings', composerSettings: [{}] }], [{ section: 'notifications', notifications: { failed: 'no' } }],
    [{ section: 'installations', agentVersions: { codex: null }, agentUpdates: {} }],
  ]) assert.equal(applyWorkspaceUpdates(original, { ...next, sections }), null)
  assert.equal(applyWorkspaceUpdates(original, { ...next, revision: 0, replies: [], sections: [flags] }), null)
  assert.equal(original.messages[0].text, 'old')
  assert.equal(original.chats[0].unread, true)
})

test('a legacy Workspace listener receives a full refresh signal for section changes and unchanged reply objects', async t => {
  const root = await mkdtemp(join(tmpdir(), 'boteam-legacy-listener-'))
  const calls = []
  const ws = new Workspace({ root, adapters: {}, notify: (...args) => calls.push(args) })
  t.after(async () => { await ws.close(); await rm(root, { recursive: true, force: true }) })
  calls.length = 0
  await ws.handle('setNotificationSetting', { type: 'failed', enabled: false })
  ws.notify(reply)
  assert.deepEqual(calls, [[], [reply]])
})

test('SQLite section reads equal the full public snapshot and never load history', async t => {
  const root = await mkdtemp(join(tmpdir(), 'boteam-sections-'))
  const updates = { snapshot: () => ({}), versionSnapshot: () => ({}) }
  let reads = 0
  const feed = workspaceFeed(() => {
    reads++
    return { ...ws.snapshot(), agentUpdates: updates.snapshot(), agentVersions: updates.versionSnapshot() }
  }, section => readWorkspaceSection(ws.db, updates, section))
  const ws = new Workspace({ root, adapters: { codex: {} }, notify: feed.changed, notifySection: feed.changed })
  t.after(async () => { await ws.close(); await rm(root, { recursive: true, force: true }) })
  ws.db.run('INSERT INTO accounts(id,provider,identity,info) VALUES(?,?,?,?)', 'ac', 'codex', 'owner', '{"status":"ready"}')
  const botId = await ws.handle('createBot', { accountId: 'ac', name: 'Test' })
  const chatId = await ws.handle('createChat', { kind: 'direct', members: [botId] })
  // A group assignment also has its own badge. Reading the chat clears it via
  // clear_group_assignment_unread, so both projections must travel together.
  const now = new Date().toISOString()
  ws.db.run("INSERT INTO messages(id,chatId,author,name,text,createdAt,recipients) VALUES('p',?,'user','Me','test',?,'[]')",chatId,now)
  for (const id of ['parent','review']) ws.db.run(
    "INSERT INTO tasks(id,chatId,botId,accountId,messageId,status,tool,createdAt) VALUES(?,?,?,'ac','p','done','codex',?)",
    id,chatId,botId,now)
  ws.db.run(`INSERT INTO group_reviews(id,chatId,parentTaskId,callId,reviewTaskId,writerThreadId,cwd,canonicalCwd,directoryIdentity,stopped)
    VALUES('batch',?,'parent','call','review','writer','','','',1)`, chatId)
  ws.db.run("INSERT INTO group_review_children(delegationId,taskId,position,unread) VALUES('batch','review',0,1)")
  // Simulate the structured clone at the IPC boundary, including prototype-less SQLite rows.
  const read = (...args) => structuredClone(feed.read(...args))
  const original = read()
  await ws.handle('setChatPinned', { chatId, pinned: true })
  await ws.handle('setChatUnread', { chatId, unread: true })
  await ws.handle('setComposerSettings', { chatId, botId, permission: 'default' })
  await ws.handle('setNotificationSetting', { type: 'failed', enabled: true })
  updates.versionSnapshot = () => ({ codex: { checking: true, installed: null, latest: null, available: null } })
  feed.changed('installations')
  const sql = []
  const all = ws.db.all.bind(ws.db)
  ws.db.all = (statement, ...args) => { sql.push(statement); return all(statement, ...args) }
  const batch = read(original.revision, true)
  assert.equal(reads, 1)
  assert.doesNotMatch(sql.join('\n'), /\b(messages|tasks|attachments)\b/i)
  assert.deepEqual(batch.sections.map(s => s.section).sort(), ['chatFlags','composerSettings','installations','notifications'])
  const result = applyWorkspaceUpdates(original, batch)
  assert.equal(result.groupReviews[0].unread, 1)
  assert.equal(result.messages, original.messages)
  assert.equal(result.tasks, original.tasks)
  assert.deepEqual(result, read())
  await ws.handle('setViewedChat', { chatId }, { window: { isFocused: () => true } })
  await ws.handle('setChatPinned', { chatId, pinned: false })
  const cleared = applyWorkspaceUpdates(result, read(result.revision, true))
  assert.equal(cleared.chats.find(chat => chat.id === chatId).unread, false)
  assert.equal(cleared.groupReviews[0].unread, 0)
  assert.equal(result.groupReviews[0].unread, 1)
  assert.deepEqual(cleared, read())
  await ws.handle('setChatArchived', { chatId, archived: true })
  assert.equal(feed.read(cleared.revision, true).replies, undefined)
})
