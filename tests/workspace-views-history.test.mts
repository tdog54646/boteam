import assert from 'node:assert/strict'
import test from 'node:test'
import { partial } from './fixtures/partial.mts'
import { fixture, mockInvoke } from './fixtures/workspace-views.mts'
import { createWorkspaceSync } from '../src/workspace/sync.ts'
import type { HistoryAnchor, HistoryPage, HistoryResult, ViewResult } from '../shared/contracts/workspace-views.mts'
import type { ReadingRange } from '../src/history/window.ts'
import type { Channel, GroupReview, Invoke, Message, RendererState, Task, WindowView } from '../src/model.ts'
import type { DelegationView } from '../src/botDelegationViews.ts'
import type { Subagent } from '../src/subagentStatus.ts'
import { prepare } from '../desktop/sqlite.mts'

function loadedPage(result: ViewResult | HistoryResult) {
  assert.ok('page' in result && result.page)
  return result.page
}

function tail(state: RendererState) {
  assert.ok(state.view?.page)
  return state.view.page
}

test('a long direct conversation has bounded recent history and retains its prompt and forked files', async t => {
  const { db, invoke } = await fixture(t)
  db.run("INSERT INTO attachments VALUES('f','c0','note.txt',9,'file','p0-4')")
  db.run("INSERT INTO fork_attachments VALUES('p0-299','f')")
  const view = await invoke('readViews', { chatId: 'c0' })
  assert.equal(view.kind, 'reset')
  const page = loadedPage(view)
  assert.ok(page.messages.length <= 256 && page.messages.length >= 192)
  assert.equal(page.messages[0]!.author, 'user')
  assert.equal(page.messages.at(-1)!.id, 'r0-299')
  assert.equal(page.messages.at(-2)!.attachments[0]!.name, 'note.txt')
  assert.equal(page.tasks.at(-1)!.id, 't0-299')
  assert.equal(page.after, null)
  assert.ok(page.before)
  assert.ok(!JSON.stringify(view).includes('旧记录'))
  assert.ok(page.messages.every(m => m.chatId === 'c0'))
  const previous = await invoke('readHistory', { chatId: 'c0', anchor: { kind: 'before', cursor: page.before } })
  assert.equal(previous.kind, 'page')
  assert.equal(previous.page.messages.at(-1)!.id, 'r0-' + (Number(page.messages[0]!.id.split('-')[1]) - 1))
})

test('backfill anchors, same timestamps and forks retain display order across both directions and jumps', async t => {
  const { db, invoke } = await fixture(t, [531])
  db.run("UPDATE messages SET terminalBefore='p0-16' WHERE id IN ('p0-530','r0-530','p0-529','r0-529')")
  db.run("INSERT INTO attachments VALUES('f','c0','note.txt',9,'file','p0-4')")
  db.run("INSERT INTO fork_attachments VALUES('p0-529','f')")
  const full = await invoke('snapshot')
  const ids = full.messages.map(m => m.id)
  const page = (anchor: HistoryAnchor) => invoke('readHistory', { chatId: 'c0', anchor })
  let result = await page({ kind: 'latest' })
  const received = []
  while (true) {
    assert.equal(result.kind, 'page')
    received.unshift(...result.page.messages.map(m => m.id))
    assert.ok(received.length <= ids.length)
    if (!result.page.before) break
    result = await page({ kind: 'before', cursor: result.page.before })
  }
  assert.deepEqual(received, ids)
  const forward = []
  while (true) {
    assert.equal(result.kind, 'page')
    forward.push(...result.page.messages.map(m => m.id))
    assert.ok(forward.length <= ids.length)
    if (!result.page.after) break
    result = await page({ kind: 'after', cursor: result.page.after })
  }
  assert.deepEqual(forward, ids)
  const around = await page({ kind: 'around', messageId: 'r0-529' })
  assert.equal(around.kind, 'page')
  assert.equal(around.page.messages.find(m => m.id === 'p0-529')!.attachments[0]!.id, 'f')
  assert.equal(
    around.page.messages.findIndex(m => m.id === 'p0-529') + 4,
    around.page.messages.findIndex(m => m.id === 'p0-16')
  )
  assert.equal((await page({ kind: 'around', messageId: 'gone' })).kind, 'expiredCursor')
  const target = await page({ kind: 'task', taskId: 't0-15' })
  assert.equal(target.kind, 'page')
  assert.ok(target.page.messages.some(m => m.id === 'r0-15'))
})

test('cross-page group quotes and late answers have independent related rows, never duplicate pending jobs', async t => {
  const { db, invoke } = await fixture(t, [400])
  db.run("UPDATE chats SET kind='group' WHERE id='c0'")
  db.run("UPDATE messages SET publishSeq=rowid WHERE chatId='c0'")
  db.run("UPDATE messages SET replyToMessageId='r0-3' WHERE id='p0-399'")
  db.run("UPDATE messages SET terminalBefore='p0-7' WHERE id='r0-390'")
  const page = loadedPage(await invoke('readViews', { chatId: 'c0' }))
  assert.ok(!page.messages.some(m => m.id === 'r0-3'))
  assert.equal(page.related.find(m => m.id === 'r0-3')!.text, '回答 0-3')
  assert.ok(page.answered.includes('t0-390'))
  const past = loadedPage(await invoke('readHistory', { chatId: 'c0', anchor: { kind: 'task', taskId: 't0-390' } }))
  assert.ok(past.related.some(m => m.id === 'p0-390'))
  assert.ok(past.tasks.some(task => task.id === 't0-390'))
})

test('byte budget keeps giant messages intact, including an oversized around anchor', async t => {
  const { db, invoke } = await fixture(t, [122])
  const text = '𠮷'.repeat(150_000)
  db.run("UPDATE messages SET text=? WHERE id IN ('r0-8','r0-9','r0-10')", text)
  const page = loadedPage(await invoke('readViews', { chatId: 'c0' }))
  assert.ok(page.before)
  assert.ok(Buffer.byteLength(JSON.stringify(page)) <= 512 * 1024)
  const huge = loadedPage(await invoke('readHistory', { chatId: 'c0', anchor: { kind: 'around', messageId: 'r0-9' } }))
  assert.equal(huge.messages.length, 1)
  assert.equal(huge.messages[0]!.text, text)
  assert.ok(huge.before && huge.after)
})

test('the history window jumps by task, keeps the live group mounted, bounds sequential scroll and expands exactly once', async t => {
  const { db, invoke } = await fixture(t, [1556])
  db.run("UPDATE tasks SET status='approval' WHERE id='t0-1555'")
  const sync = createWorkspaceSync(invoke, () => {}, { mode: 'scoped', chatId: 'c0' })
  const state = await sync.refresh()
  const { loadRange, windowRows } = await import('../src/history/window.ts')
  const { historyPages } = await import('../src/history/pages.ts')
  const { chatTimeline } = await import('../src/turnModel.ts')
  const signal = new AbortController().signal
  const show = (range: ReadingRange = { pages: [], detached: false }) => {
    const rows = windowRows(state, range)
    const index = chatTimeline(rows.timeline, state.chats[0]!, rows.taskTimeline, undefined, rows)
    const book = historyPages(rows.timeline, index.positions, index.liveMessages, rows)
    const groups = book.mounted(0, book.groups.length)
    return {
      rows,
      book,
      groups,
      visible: groups.filter(g => !g.hidden).flatMap(g => rows.timeline.slice(g.start, g.end).map(m => m.id)),
    }
  }
  const latest = show()
  const page = tail(state)
  const first = await loadRange(invoke, page, { pages: [], detached: false }, { kind: 'task', taskId: 't0-500' }, signal)
  assert.equal(first.target, 'r0-500')
  const earlier = show(first)
  assert.ok(earlier.visible.includes('r0-500'))
  assert.ok(!earlier.visible.includes('r0-1555'))
  assert.equal(earlier.groups.find(g => g.hidden)!.first, latest.groups.at(-1)!.first)
  assert.ok(earlier.rows.before && earlier.rows.after)
  const prev = await loadRange(invoke, page, first, { kind: 'before', cursor: earlier.rows.before }, signal)
  assert.ok(show(prev).groups.some(g => g.first === earlier.groups[0]!.first))
  let range = prev
  for (let i = 0; i < 12 && show(range).rows.after; i++) {
    range = await loadRange(invoke, page, range, { kind: 'after', cursor: show(range).rows.after! }, signal)
    assert.ok(range.pages.length <= 3)
  }
  assert.ok(show(range).visible.includes('r0-1555'))
  const all = await loadRange(invoke, page, range, { kind: 'all' }, signal)
  const expanded = show(all)
  const full = await invoke('snapshot')
  assert.deepEqual(
    expanded.visible,
    full.messages.map(m => m.id)
  )
  assert.equal(expanded.rows.before, null)
  assert.equal(expanded.rows.after, null)
  assert.equal(expanded.rows.taskTimeline.length, 1556)
})

test('live pins overlap older pages only once. Related group quotes and off-page answers do not become pending jobs', async t => {
  const { db, invoke } = await fixture(t, [505])
  db.run("UPDATE tasks SET status='running' WHERE id='t0-1'")
  db.run("UPDATE chats SET kind='group' WHERE id='c0'")
  db.run('UPDATE messages SET publishSeq=rowid')
  db.run("UPDATE messages SET replyToMessageId='p0-5' WHERE id='p0-504'")
  db.run("UPDATE messages SET terminalBefore='p0-1' WHERE id='r0-499'")
  const sync = createWorkspaceSync(invoke, () => {}, { mode: 'scoped', chatId: 'c0' })
  const state = await sync.refresh()
  const { loadRange, windowRows } = await import('../src/history/window.ts')
  const { chatTimeline } = await import('../src/turnModel.ts')
  const rows = windowRows(state, { pages: [], detached: false })
  const timeline = chatTimeline(rows.timeline, state.chats[0]!, rows.taskTimeline, undefined, rows)
  assert.equal(timeline.publicMessages.get('p0-5')!.text, '提问 0-5')
  assert.equal(timeline.pending.has('p0-499'), false)
  const range = await loadRange(
    invoke,
    tail(state),
    { pages: [], detached: false },
    { kind: 'around', messageId: 'p0-1' },
    new AbortController().signal
  )
  const loaded = windowRows(state, range)
  assert.equal(loaded.timeline.filter(m => m.id === 'r0-1').length, 1)
  assert.equal(loaded.hidden.has('r0-1'), false)
})

test('page reads decode just the selected turns and never rebuild the workspace directory', async t => {
  const { ws, db, invoke } = await fixture(t, [520, 350])
  db.run("INSERT INTO panel_side_chats VALUES('c1','c0','b','a','snapshot')")
  const page = loadedPage(await invoke('readViews', { chatId: 'c0' }))
  const full = await invoke('snapshot')
  const original = ws.db.snapshot
  let reads = 0
  ws.db.snapshot = function (...args) {
    reads++
    return original.apply(this, args)
  }
  assert.ok(page.before)
  const older = await invoke('readHistory', { chatId: 'c0', anchor: { kind: 'before', cursor: page.before } })
  assert.equal(older.kind, 'page')
  const side = await invoke('readPanel', { kind: 'side', chatId: 'c1', parentId: 'c0', botId: 'b', accountId: 'a' })
  assert.equal(reads, 0)
  const expected = new Map(full.messages.map(m => [m.id, m]))
  assert.deepEqual(
    older.page.messages,
    older.page.messages.map(m => expected.get(m.id))
  )
  assert.ok(side.next)
  assert.deepEqual(side.thread.messages, full.sideChats[0]!.messages.slice(-side.thread.messages.length))
})

test('windowed navigation covers every turn and parks keyboard, endpoint and captured pointer markers', async () => {
  const { markerGroups } = await import('../src/history/markers.ts')
  assert.deepEqual(markerGroups(4, 0, []), [0])
  const turns = 20000,
    covered = new Set()
  for (let i = 0; i < turns; i += 50) {
    const groups = markerGroups(turns, i, [4321, 6543, 15789])
    const available = new Set(groups.flatMap(start => Array.from({ length: 128 }, (_, j) => start + j)))
    assert.ok(available.size <= 1024)
    for (const marker of [0, turns - 1, 4321, 6543, 15789, i, Math.min(turns - 1, i + 75)]) assert.ok(available.has(marker))
    for (const turn of available) if (turn < turns) covered.add(turn)
  }
  assert.equal(covered.size, turns)
})

test('history cursors survive text updates but expire on backfill, deletion or unrelated process identity', async t => {
  const { db, invoke, ws, feed } = await fixture(t, [550, 3])
  const page = loadedPage(await invoke('readViews', { chatId: 'c0' }))
  assert.ok(page.before)
  const read = (cursor: string) => invoke('readHistory', { chatId: 'c0', anchor: { kind: 'before', cursor } })
  ws.notify({ id: 'r0-549', chatId: 'c0', text: 'more', segments: null })
  feed.changed({ chatIds: ['c1'] })
  assert.equal((await read(page.before)).kind, 'page')
  db.run("UPDATE messages SET terminalBefore='p0-2' WHERE id='p0-544'")
  feed.changed({ chatIds: ['c0'] })
  assert.equal((await read(page.before)).kind, 'expiredCursor')
  const fresh = await invoke('readHistory', { chatId: 'c0', anchor: { kind: 'latest' } })
  assert.ok(fresh.kind === 'page' && fresh.page.before)
  assert.equal((await read(fresh.page.before)).kind, 'page')
  ws.notify()
  assert.equal((await read(fresh.page.before)).kind, 'expiredCursor')
  const other = await fixture(t, [550])
  assert.equal(
    (await other.invoke('readHistory', { chatId: 'c0', anchor: { kind: 'before', cursor: page.before } })).kind,
    'expiredCursor'
  )
})

test('a concurrent append invalidates the page chain without mistaking missing targets or invalid data for new history', async t => {
  const { invoke, db, feed } = await fixture(t, [450])
  const { loadRange, recent, windowRows, ExpiredHistoryCursor } = await import('../src/history/window.ts')
  const sync = createWorkspaceSync(invoke, () => {}, { mode: 'scoped', chatId: 'c0' })
  const start = await sync.refresh()
  const signal = AbortSignal.timeout(5000)
  let page = 0
  const interrupt = mockInvoke(async (...request) => {
    if (++page === 2) {
      db.run("INSERT INTO messages(id,chatId,author,name,text,createdAt,recipients) VALUES('late','c0','user','我','追加',?,'[]')",
        new Date().toISOString())
      feed.changed({ chatIds: ['c0'] })
    }
    return invoke(...request)
  })
  const expand = (read: Invoke) => loadRange(read, tail(start), recent, { kind: 'all' }, signal)
  await assert.rejects(expand(interrupt), error => error instanceof ExpiredHistoryCursor && error.name === 'ExpiredHistoryCursor')
  assert.equal(page, 2)
  const current = await sync.refresh(true)
  const range = await loadRange(invoke, tail(current), recent, { kind: 'all' }, signal)
  const ids = windowRows(current, range).timeline.map(m => m.id)
  assert.equal(ids.length, 901)
  assert.equal(new Set(ids).size, 901)
  assert.equal(ids.at(-1), 'late')
  const rejected = (error: unknown) => error instanceof Error && !(error instanceof ExpiredHistoryCursor) && /历史记录已更改/.test(error.message)
  await assert.rejects(loadRange(invoke, tail(current), range, { kind: 'around', messageId: 'deleted' }, signal), rejected)
  await assert.rejects(expand(mockInvoke(async () => ({ kind: 'gone' }))), rejected)
  await assert.rejects(expand(mockInvoke(async () => ({ kind: 'page', page: {} }))), rejected)
})

test('backfills in another chat do not force local history and search to sort the whole conversation', async t => {
  const { db, invoke } = await fixture(t, [700, 320])
  db.run("UPDATE messages SET terminalBefore='p1-1' WHERE id='r1-319'")
  const scans: string[][] = []
  const all = db.all.bind(db)
  db.all = (sql, ...args) => {
    if (args[0] === 'c0' && /ORDER BY[\s\S]+LIMIT \?/.test(sql)) {
      scans.push(
        prepare<{ detail: string }>(db.db, 'EXPLAIN QUERY PLAN ' + sql)
          .all(...args)
          .map(step => step.detail)
      )
    }
    return all(sql, ...args)
  }
  const latest = () => invoke('readHistory', { chatId: 'c0', anchor: { kind: 'latest' } })
  assert.equal(loadedPage(await latest()).messages.at(-1)!.id, 'r0-699')
  assert.ok((await invoke('findMessages', { scope: 'chat', chatId: 'c0', query: '回答' })).next)
  assert.equal(scans.length, 2)
  for (const plan of scans) assert.doesNotMatch(plan.join('\n'), /TEMP B-TREE FOR ORDER BY/)

  // A large set of backfills must use safe ordering even when the matching
  // anchor lies beyond the bounded probe.
  db.run("UPDATE messages SET terminalBefore='p1-1' WHERE chatId='c1' AND id<>'p1-1'")
  db.run("UPDATE messages SET terminalBefore='p0-1' WHERE id='r0-699'")
  assert.equal(loadedPage(await latest()).messages.at(-1)!.id, 'p0-699')
})

test('an expanded window bridges only the displaced prefix and discards all old pages on workspace replacement', async () => {
  const { windowRows } = await import('../src/history/window.ts')
  const message = (id: string) => partial<Message>({ id, chatId: 'a' })
  const task = (messageId: string) => partial<Task>({ id: 't' + messageId, messageId, chatId: 'a' })
  const page = (ids: string[]): HistoryPage => ({
    chatId: 'a',
    messages: ids.map(message),
    tasks: ids.map(task),
    answered: [],
    related: [],
    before: null,
    after: null,
  })
  const range = {
    all: true,
    detached: false,
    pages: [page(['early'])],
    boundary: { epoch: 'old', page: page(['edge', 'retained', 'removed']) },
  }
  function read(epoch: string) {
    const timeline = ['retained', 'new'].map(message)
    const taskTimeline = timeline.map(m => task(m.id))
    const view: WindowView = {
      version: { epoch, generation: 0, revision: 0, chatId: 'a' },
      historyVersion: 0, sideVersion: 0, refreshAt: 0, receipts: [],
      activity: { tasks: [], usage: [], agents: [], previews: [] },
      delegations: { tasks: [], messages: [] },
      page: { ...page([]), pinned: 0, firstId: 'retained', lastId: 'new', before: 'cursor' },
    }
    return windowRows({ timeline, taskTimeline, view }, range)
  }
  const joined = read('old')
  assert.deepEqual(
    joined.timeline.map(m => m.id),
    ['early', 'edge', 'retained', 'new']
  )
  assert.deepEqual(joined.taskTimeline.map(t => t.messageId).sort(), ['early', 'edge', 'new', 'retained'])
  const replaced = read('replacement')
  assert.deepEqual(
    replaced.timeline.map(m => m.id),
    ['retained', 'new']
  )
  assert.deepEqual(
    replaced.taskTimeline.map(t => t.messageId),
    ['retained', 'new']
  )
})

test('revalidating expanded history reuses unchanged rows but never hides an old edit or task change', async t => {
  const { invoke } = await fixture(t)
  const { loadRange, windowRows } = await import('../src/history/window.ts')
  const sync = createWorkspaceSync(invoke, () => {}, { mode: 'scoped', chatId: 'c0' })
  const state = await sync.refresh()
  const all = await loadRange(
    invoke,
    tail(state),
    { pages: [], detached: false },
    { kind: 'all' },
    AbortSignal.timeout(5000)
  )
  const rows = windowRows(state, all)
  const confirm = (range: ReadingRange) => windowRows(state, range, rows)
  assert.ok(confirm(structuredClone(all)) === rows, 'unchanged history should keep the rendered timeline')
  for (const change of [
    { hidden: new Set([rows.timeline[0]!.id]) },
    { requests: new Map([['retired-task', 'retired-message']]) },
    { indices: new Map([[0, 0]]) },
  ]) {
    const stale = { ...rows, ...change }
    assert.ok(windowRows(state, all, stale) !== stale)
  }
  for (const change of [
    (page: HistoryPage) => {
      page.messages[0]!.text += ' edited'
    },
    (page: HistoryPage) => {
      page.tasks[0]!.status = 'failed'
    },
    (page: HistoryPage) => {
      page.answered = []
    },
    (page: HistoryPage) => {
      page.related.push({ ...page.messages[0]!, id: 'related' })
    },
  ]) {
    const next = structuredClone(all)
    change(next.pages[0]!)
    assert.ok(confirm(next) !== rows)
  }
})

test('an expanded chat keeps row context across account discovery but reapplies every visible change', async t => {
  const { db, invoke, ws } = await fixture(t)
  const { historyContext, windowRows, loadRange, recent } = await import('../src/history/window.ts')
  const sync = createWorkspaceSync(invoke, () => {}, { mode: 'scoped', chatId: 'c0' })
  const read = async () => {
    const { chats, bots, accounts, channels, delegation, groupReviews } = await sync.refresh(true)
    return {
      chat: chats.find(c => c.id === 'c0')!,
      members: bots,
      agents: [] as Subagent[],
      bots,
      accounts,
      channels,
      delegation,
      groupReviews,
    }
  }
  const before = await read()
  const first = historyContext(before)
  const expand = async (previous?: ReturnType<typeof windowRows>) => {
    const state = sync.current
    const range = await loadRange(invoke, tail(state), recent, { kind: 'all' }, AbortSignal.timeout(5000))
    return windowRows(state, range, previous)
  }
  const original = await expand()
  const cursor = tail(sync.current).before
  db.run("UPDATE accounts SET info=json_set(info,'$.bin','/verified') WHERE id='a'")
  ws.notify()
  const next = await read()
  assert.equal(next.accounts[0]!.bin, '/verified')
  assert.notEqual(next.chat, before.chat)
  assert.notEqual(tail(sync.current).before, cursor)
  assert.ok((await expand(original)) === original, 'a new cursor alone must not recreate unchanged rendered rows')
  assert.equal(historyContext(next, first), first)
  assert.equal('bin' in first.accounts[0]!, false)
  db.run("UPDATE messages SET text='newer' WHERE id='r0-2'")
  ws.notifyChats(['c0'])
  await read()
  const edited = await expand(original)
  assert.ok(edited !== original)
  assert.equal(edited.timeline.find(m => m.id === 'r0-2')!.text, 'newer')
  assert.equal(original.timeline.find(m => m.id === 'r0-2')!.text, '回答 0-2')
  const mutations: ((data: typeof next) => void)[] = [
    data => (data.accounts[0]!.status = 'login'),
    data => (data.accounts[0]!.loginState = 'signed-out'),
    data => (data.accounts[0]!.identity = 'native:codex'),
    data => (data.accounts[0]!.note = 'Login required'),
    data => (data.accounts[0]!.provider = 'claude'),
    data => (data.chat.name = 'Renamed'),
    data => (data.members = []),
    data => (data.bots[0]!.name = 'Renamed'),
    data => data.agents.push(partial<Subagent>({ id: 'worker' })),
    data => data.groupReviews.push(partial<GroupReview>({ reviewTaskId: 'task' })),
    data => data.delegation.byTask.set('task', partial<DelegationView>({})),
    data => data.channels.push(partial<Channel>({ id: 'test', configured: true, chats: [{ id: 'c0' }] })),
  ]
  for (const mutate of mutations) {
    const changed = structuredClone(next)
    mutate(changed)
    assert.notEqual(historyContext(changed, first), first, String(mutate))
  }
})
