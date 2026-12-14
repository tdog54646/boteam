import test from 'node:test'
import assert from 'node:assert/strict'
import { workspaceFeed, applyReplyUpdates, queueRefresh } from '../shared/workspace-updates.mts'

const main = { id: 'a', chatId: 'one', author: 'bot', text: '', attachments: [] }
const side = { id: 'b', chatId: 'two', author: 'bot', text: '' }
const original = {
  messages: [{ id: 'user' }, main],
  sideChats: [{ chatId: 'two', tasks: [], messages: [side] }],
  tasks: [{ id: 'task', status: 'running' }],
}
const reply = (message, text) => ({ id: message.id, chatId: message.chatId, text,
  segments: JSON.stringify([{ id: 'seg-0', text }]) })

test('windows that refresh at different rates see the latest reply per ID without resending unrelated history', () => {
  const feed = workspaceFeed(() => original)
  const first = feed.read()
  feed.changed(reply(main, '1'))
  const fast = applyReplyUpdates(first, feed.read(first.revision))
  assert.equal(fast.messages[1].text, '1')
  assert.equal(fast.sideChats, first.sideChats)
  feed.changed(reply(side, 'side'))
  feed.changed(reply(main, '2'))
  feed.changed(reply(main, '3'))
  const batch = feed.read(first.revision)
  assert.equal(batch.replies.length, 2)
  assert.equal(batch.tasks, undefined)
  assert.equal(batch.messages, undefined)
  const slow = applyReplyUpdates(first, batch)
  assert.deepEqual(slow, applyReplyUpdates(fast, feed.read(fast.revision)))
  assert.deepEqual(slow.messages[1].segments, [{ id: 'seg-0', text: '3' }])
  assert.equal(slow.messages[1].text, '3')
  assert.equal(slow.sideChats[0].messages[0].text, 'side')
  assert.equal(slow.messages[0], first.messages[0])
  assert.equal(slow.tasks, first.tasks)
  assert.equal(slow.sideChats[0].tasks, first.sideChats[0].tasks)
  assert.equal(first.messages[1].text, '')
  assert.equal(first.sideChats[0].messages[0].text, '')
})

test('edits, deletions and other non-text changes force an authoritative snapshot for older windows', () => {
  let state = original
  const feed = workspaceFeed(() => state)
  const old = feed.read()
  feed.changed(reply(main, 'stale'))
  const stale = feed.read(old.revision)
  state = { ...original, messages: [] }
  feed.changed()
  feed.changed(reply(side, 'later'))
  const current = feed.read(old.revision)
  assert.deepEqual(current.messages, [])
  assert.equal(applyReplyUpdates(current, stale), null)
  assert.equal(applyReplyUpdates({ ...old, messages: [] }, stale), null)
  assert.equal(applyReplyUpdates({ ...old, messages: [{ ...main, chatId: 'other' }] }, stale), null)
  assert.deepEqual(feed.read().messages, [])
  assert.deepEqual(feed.read(current.revision + 1).messages, [])
})

test('slow reads never overlap, and queued manual refreshes override incremental notifications', async () => {
  const gate = Promise.withResolvers()
  let active = 0, peak = 0
  const modes = []
  const refresh = queueRefresh(async incremental => {
    peak = Math.max(peak, ++active)
    modes.push(incremental)
    await gate.promise
    active--
    return modes.length
  })
  const initial = refresh()
  const next = [refresh(true), refresh(), refresh(true)]
  gate.resolve()
  assert.equal(peak, 1)
  assert.equal(await initial, 1)
  assert.deepEqual(await Promise.all(next), [2, 2, 2])
  assert.deepEqual(modes, [false, false])
  await refresh(true)
  assert.deepEqual(modes, [false, false, true])
})

test('a failed snapshot does not suppress a notification that arrived during the read', async () => {
  let n = 0
  const refresh = queueRefresh(async () => {
    if (!n++) throw new Error('offline')
    return 'reconnected'
  })
  const failed = refresh()
  const retry = refresh(true)
  await assert.rejects(failed, /offline/)
  assert.equal(await retry, 'reconnected')
})

test('a delayed notification after a manual refresh neither reads history again nor replaces the view', () => {
  let reads = 0
  const feed = workspaceFeed(() => { reads++; return original })
  feed.changed()
  const fresh = feed.read()
  const notice = feed.read(fresh.revision)
  assert.equal(reads, 1)
  assert.deepEqual(notice, { since: fresh.revision, revision: fresh.revision, replies: [] })
  assert.equal(applyReplyUpdates(fresh, notice), fresh)
  assert.equal(applyReplyUpdates(fresh, { ...notice, replies: [reply(main, 'stale')] }), null)
  assert.equal(feed.read().messages, original.messages)
  assert.equal(reads, 2)
})

test('tool results and text for one turn coalesce independently, including in a side chat', () => {
  const task = { id: 't', chatId: 'one', status: 'running', events: [] }
  const other = { ...task, chatId: 'two', id: 't2' }
  const feed = workspaceFeed(() => ({
    messages: [{ ...main, taskId: task.id }], tasks: [task],
    sideChats: [{ chatId: 'two', messages: [{ ...side, taskId: other.id }], tasks: [other] }],
  }))
  const before = feed.read()
  const tools = (message, taskId, status) => ({ id: message.id, chatId: message.chatId, taskId, events: JSON.stringify([{ status }]) })
  feed.changed(tools(main, 't', 'running'))
  feed.changed(reply(main, 'progress'))
  const first = applyReplyUpdates(before, feed.read(before.revision))
  assert.equal(first.tasks[0].events[0].status, 'running')
  assert.equal(first.messages[0].text, 'progress')
  assert.equal(first.sideChats, before.sideChats)
  assert.deepEqual(task.events, [])
  feed.changed(tools(side, 't2', 'done'))
  feed.changed(tools(main, 't', 'done'))
  feed.changed(reply(side, 'side text'))
  const late = applyReplyUpdates(before, feed.read(before.revision))
  assert.deepEqual(late, applyReplyUpdates(first, feed.read(first.revision)))
  assert.equal(late.sideChats[0].messages[0].text, 'side text')
  assert.equal(late.sideChats[0].tasks[0].events[0].status, 'done')
  assert.equal(late.tasks[0].events[0].status, 'done')
  assert.deepEqual(other.events, [])
})

test('a tool update cannot attach to a completed, mismatched or missing task', () => {
  const task = { id: 'task', chatId: 'one', status: 'running' }
  const current = { ...original, revision: 1, messages: [{ ...main, taskId: task.id }] }
  const patch = { since: 1, revision: 2, replies: [{ id: main.id, chatId: main.chatId, taskId: task.id, events: '[]' }] }
  for (const tasks of [[], [{ ...task, status: 'done' }], [{ ...task, chatId: 'two' }]]) {
    assert.equal(applyReplyUpdates({ ...current, tasks }, patch), null)
  }
  assert.equal(applyReplyUpdates({ ...current, tasks: [task], messages: [main] }, patch), null)
})

test('a persisted tool list cannot erase transient profile notices or a resolved subagent name', () => {
  for (const event of [{ kind: 'botContext', changed: ['soul'] }, { agent: { id: 'agy:1', name: 'Review' } }]) {
    const previous = { ...original, revision: 1, messages: [{ ...main, taskId: 't' }],
      tasks: [{ id: 't', chatId: 'one', status: 'running', events: [event] }] }
    const patch = { id: main.id, chatId: main.chatId, taskId: 't', events: '[{"kind":"command"}]' }
    assert.equal(applyReplyUpdates(previous, { since: 1, revision: 2, replies: [patch] }), null)
  }
})

test('streaming a legacy command and a current event produces a uniform task timeline', () => {
  const task = { id:'t', chatId:'one', status:'running', events:[] }
  const before = { ...original, revision:1, messages:[{...main,taskId:task.id}], tasks:[task] }
  const events = JSON.stringify(['执行命令 · pwd', {kind:'read', path:'a.md'}])
  const update = {id:main.id,chatId:main.chatId,taskId:'t',events}
  const next = applyReplyUpdates(before, {since:1,revision:2,replies:[update]})
  assert.deepEqual(next.tasks[0].events, [{text:'执行命令 · pwd'}, {kind:'read', path:'a.md'}])
  assert.deepEqual(task.events, [])
})

test('malformed incremental data requests a fresh snapshot without editing the current state', () => {
  const task = { id:'t', chatId:'one', status:'running', events:[] }
  const before = { ...original, revision:1, messages:[{...main,taskId:task.id}], tasks:[task] }
  const update = reply(main, 'changed')
  for (const bad of [
    {...update, segments:'invalid JSON'}, {...update, segments:'{}'}, {...update, segments:'[null]'},
    {...update, segments:'[{"text":2}]'}, {...update, text:42},
    {...update, events:'[]'}, {...update, segments:undefined}, {...update, taskId:'t', events:'[]'},
    {id:main.id, chatId:main.chatId, taskId:task.id, events:'not json'},
    {id:main.id, chatId:main.chatId, taskId:task.id, events:'[false]'},
  ]) {
    assert.equal(applyReplyUpdates(before, {since:1, revision:2, replies:[update, bad]}), null)
  }
  assert.equal(applyReplyUpdates(before, {since:1, revision:NaN, replies:[update]}), null)
  assert.equal(before.messages[0].text, '')
  assert.deepEqual(task.events, [])
})
