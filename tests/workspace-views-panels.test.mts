import assert from 'node:assert/strict'
import type { PanelRequest, SearchRequest } from '../shared/contracts/workspace-views.mts'
import test from 'node:test'
import { fixture, initialView, mockInvoke } from './fixtures/workspace-views.mts'

test('offline search pages preserve rendered Markdown matches, skip private side chats and exclude archived global hits', async t => {
  const { db, invoke } = await fixture(t, [620, 8, 2, 3])
  db.run("INSERT INTO chat_organization(chatId,archived) VALUES('c2',1)")
  db.run("INSERT INTO panel_side_chats VALUES('c3','c0','b','a','snapshot')")
  db.run("UPDATE messages SET text='旧记录[目标](https://example.test)' WHERE id='r0-605'")
  async function search(request: SearchRequest) {
    const hits = []
    let cursor: string | undefined
    do {
      const part = await invoke('findMessages', { ...request, cursor })
      hits.push(...part.hits)
      assert.ok(hits.length < 2000)
      cursor = part.next ?? undefined
    } while (cursor)
    return hits.map(x => x.messageId)
  }
  assert.deepEqual(await search({ scope: 'chat', chatId: 'c0', query: '旧记录目标' }), ['r0-605', 'r0-0'])
  assert.deepEqual(await search({ scope: 'workspace', query: '旧记录目标' }), ['r1-0', 'r0-605', 'r0-0'])
  assert.deepEqual(await search({ scope: 'chat', chatId: 'c2', query: '旧记录目标' }), ['r2-0'])
  await assert.rejects(search({ scope: 'chat', chatId: 'c3', query: '旧记录目标' }))
  await assert.rejects(search({ scope: 'chat', query: 'test' } as SearchRequest))
  await assert.rejects(search({ scope: 'workspace', query: {} } as SearchRequest))
})

test('message results retain each hit, highlight rendered text safely and restrict project, participant, archive and time scopes', async t => {
  const {db,invoke}=await fixture(t,[6,2,1,1])
  db.run("INSERT INTO chat_organization(chatId,archived) VALUES('c2',1)")
  db.run("INSERT INTO panel_side_chats VALUES('c3','c0','b','a','snapshot')")
  db.run("INSERT INTO projects(id,name) VALUES('proj','Report')")
  db.run("INSERT INTO chat_projects(chatId,projectId) VALUES('c0','proj')")
  db.run("UPDATE messages SET text=?,createdAt=? WHERE id='r0-3'",'🟢'.repeat(150)+'<b>旧记录[目标](file:///private) 决定</b>'+'Z'.repeat(800),'2026-01-07T10:00:00.000Z')
  const query={scope:'messages',query:'旧记录目标'} as const
  const results=await invoke('findMessages',query)
  assert.deepEqual(results.hits.map(h=>h.messageId),['r1-0','r0-3','r0-0'])
  const detail=results.hits[1]!.detail!
  assert.equal(detail.name,'Bot')
  assert.equal(detail.createdAt,'2026-01-07T10:00:00.000Z')
  assert.equal(detail.snippet.match,'旧记录目标')
  assert.ok(detail.snippet.before.endsWith('<b>'))
  assert.ok(detail.snippet.after.startsWith(' 决定</b>'))
  assert.ok(JSON.stringify(detail.snippet).length<360)
  assert.ok(detail.snippet.before.isWellFormed())
  const archived=await invoke('findMessages',{...query,includeArchived:true})
  assert.deepEqual(archived.hits.map(h=>h.messageId),['r2-0','r1-0','r0-3','r0-0'])
  const limited=await invoke('findMessages',{...query,includeArchived:true,projectId:'proj',botId:'b',since:Date.parse('2026-01-06')})
  assert.deepEqual(limited.hits.map(h=>h.messageId),['r0-3'])
  await assert.rejects(invoke('findMessages',{...query,botId:'missing'}))
  await assert.rejects(invoke('findMessages',{...query,since:NaN}))
  await assert.rejects(invoke('findMessages',{...query,projectId:'missing'}))
})

test('message search cursors cannot be applied to a different filter or leak the previous archive scope',async t=>{
  const {invoke}=await fixture(t,[550])
  const request={scope:'messages',query:'回答',includeArchived:true} as const
  const first=await invoke('findMessages',request)
  assert.ok(first.next)
  assert.ok(first.hits.length>0 && first.hits.length<=64)
  const second=await invoke('findMessages',{...request,cursor:first.next})
  assert.ok(second.hits.length)
  assert.equal(second.hits.some(h=>first.hits.some(p=>p.messageId===h.messageId)),false)
  const ids = [...first.hits, ...second.hits].map(hit => hit.messageId)
  let cursor = second.next
  while (cursor) {
    const page = await invoke('findMessages', { ...request, cursor })
    ids.push(...page.hits.map(hit => hit.messageId))
    assert.ok(ids.length <= 549)
    cursor = page.next
  }
  assert.deepEqual(ids, Array.from({length:549}, (_, i) => 'r0-' + (549 - i)))
  await assert.rejects(invoke('findMessages',{...request,includeArchived:false,cursor:first.next}))
  await assert.rejects(invoke('findMessages',{...request,since:1,cursor:first.next}))
})

test('navigation loads only prompt excerpts. An old answer and sources remain available without materializing the chat', async t => {
  const { db, invoke } = await fixture(t, [602])
  db.run("UPDATE messages SET text=? WHERE id='p0-12'", '很'.repeat(400) + '隐藏尾部')
  db.run(
    'UPDATE tasks SET events=? WHERE id=?',
    JSON.stringify([{ kind: 'webSearch', text: '搜索网页', source: { title: '旧来源' } }]),
    't0-8'
  )
  db.run("INSERT INTO attachments VALUES('f','c0','note.txt',9,'file','p0-4')")
  db.run("UPDATE messages SET text='看 https://example.org/path。' WHERE id='r0-3'")
  const turns = []
  let cursor: string | undefined
  do {
    const data = await invoke('readPanel', { kind: 'turns', chatId: 'c0', cursor })
    assert.equal(data.kind, 'turns')
    assert.ok(data.turns.length <= 512)
    turns.push(...data.turns)
    cursor = data.next ?? undefined
  } while (cursor)
  assert.equal(turns.length, 602)
  assert.equal(turns[0], 'c0')
  assert.equal(turns[12], 'p0-12')
  assert.ok(!JSON.stringify(turns).includes('提问'))
  assert.equal(turns.at(-1), 'p0-601')
  const prompts = await invoke('readPanel', { kind: 'prompts', chatId: 'c0', ids: ['p0-12', 'c0', 'r0-5', 'unknown'] })
  assert.equal(prompts.prompts.length, 2)
  assert.equal(prompts.prompts.find(m => m.id === 'p0-12')!.text, '很'.repeat(244))
  await assert.rejects(invoke('readPanel', { kind: 'prompts', chatId: 'c0', ids: Array(1025).fill('p0-12') }))
  const preview = await invoke('readPanel', { kind: 'preview', chatId: 'c0', messageId: 'p0-12' })
  assert.equal(preview.text, '回答 0-12')
  const data = await invoke('readPanel', { kind: 'sources', chatId: 'c0' })
  assert.deepEqual(
    data.sources.map(item => [item.title, item.messageId]),
    [
      ['旧来源', 'p0-8'],
      ['note.txt', 'p0-4'],
      ['example.org/path', 'r0-3'],
    ]
  )
  assert.deepEqual((await invoke('readPanel', { kind: 'files', chatId: 'c0' })).files, [{ id: 'f', name: 'note.txt' }])
  await assert.rejects(invoke('readPanel', { kind: 'secret', chatId: 'c0' } as unknown as PanelRequest))
})

test('chat previews use the last nonempty conversation message in display order and stay scoped to a primary chat', async t => {
  const { db, invoke } = await fixture(t, [3, 2, 0, 1])
  const { loadPanel } = await import('../src/workspace/queries.ts')
  const signal = new AbortController().signal
  const read = (chatId: string) => invoke('readPanel', { kind: 'chatPreview', chatId })
  db.run("INSERT INTO panel_side_chats VALUES('c3','c0','b','a','snapshot')")
  assert.deepEqual(await read('c0'), { kind: 'chatPreview', text: '回答 0-2' })
  assert.deepEqual(await read('c2'), { kind: 'chatPreview', text: '' })
  for (const id of ['c3', 'missing', '']) await assert.rejects(read(id))

  db.run("UPDATE messages SET text=? WHERE id='r0-2'", ' \t\n\u3000')
  assert.equal((await read('c0')).text, '提问 0-2')
  db.run("UPDATE messages SET author='system',text='内部指令' WHERE id='p0-2'")
  assert.equal((await read('c0')).text, '回答 0-1')
  db.run("UPDATE messages SET terminalBefore='p0-1' WHERE id='r0-1'")
  assert.equal((await read('c0')).text, '提问 0-1')

  const request = { kind: 'chatPreview', chatId: 'c1' } as const
  const text = '预览'.repeat(119) + '🟢🟢'
  db.run("UPDATE messages SET text=? WHERE id='r1-1'", text + '不展示的尾部')
  assert.deepEqual(await loadPanel(invoke, request, signal), { kind: 'chatPreview', text })
  await assert.rejects(loadPanel(mockInvoke(async () => ({ kind: 'chatPreview', text: null })), request, signal))
})

test('side chat reads authenticate the full parent, actor and account tuple', async t => {
  const { db, invoke } = await fixture(t, [3, 2, 4])
  db.run("INSERT INTO panel_side_chats VALUES('c2','c0','b','a','snapshot')")
  const side = { kind: 'side', chatId: 'c2', parentId: 'c0', botId: 'b', accountId: 'a' } as const
  const data = await invoke('readPanel', side)
  assert.equal(data.thread.messages.length, 8)
  assert.equal(data.thread.tasks.length, 4)
  for (const change of [{ chatId: 'c0' }, { parentId: 'c1' }, { accountId: 'other' }, { botId: 'other' }])
    await assert.rejects(invoke('readPanel', { ...side, ...change }))
  await assert.rejects(invoke('readPanel', { kind: 'sources', chatId: 'c2' }))
})

test('bot workbench lists runs across chats, respects membership and never includes private side chats', async t => {
  const { db, invoke } = await fixture(t, [72, 9, 2, 4])
  db.run("INSERT INTO chat_organization(chatId,archived) VALUES('c2',1)")
  db.run("INSERT INTO panel_side_chats VALUES('c3','c0','b','a','snapshot')")
  const feed = await invoke('readPanel', { kind: 'runs', botId: 'b' })
  assert.equal(feed.runs[0]!.id, 't2-1')
  assert.equal(feed.runs[0]!.text, '提问 2-1')
  assert.ok(feed.next)
  const more = await invoke('readPanel', { kind: 'runs', botId: 'b', cursor: feed.next })
  assert.equal(feed.runs.length + more.runs.length, 83)
  assert.equal(more.runs.at(-1)!.id, 't0-0')
  const list = await invoke('readPanel', { kind: 'bot', botId: 'b' })
  assert.deepEqual(
    new Map(list.previews),
    new Map([
      ['c0', '回答 0-71'],
      ['c1', '回答 1-8'],
    ])
  )
  const lookup = (query: string) => invoke('findMessages', { scope: 'bot', botId: 'b', query })
  assert.deepEqual(
    (await lookup('旧记录')).hits.map(x => x.chatId),
    ['c1', 'c0']
  )
  assert.deepEqual((await lookup('旧记录目标')).hits, [])
  await assert.rejects(invoke('readPanel', { kind: 'runs', botId: 'gone' }))
})

test('window consumers fetch complete hit IDs and prompt excerpts, cancel obsolete reads and merge side pages in order', async t => {
  const { invoke, db } = await fixture(t, [558, 1, 330])
  db.run("INSERT INTO panel_side_chats VALUES('c2','c0','b','a','snapshot')")
  const { loadPanel, searchMessages } = await import('../src/workspace/queries.ts')
  const signal = new AbortController().signal
  const request: SearchRequest = { scope: 'workspace', query: '旧记录目标' }
  const hits = await searchMessages(invoke, request, signal)
  assert.deepEqual(
    hits.map(h => h.messageId),
    ['r1-0', 'r0-0']
  )
  const { chatSearch } = await import('../src/chatSearch.ts')
  const found = new Map<string, string>()
  const { directory } = await initialView(invoke, { chatId: null })
  const chats = chatSearch(directory.chats, directory.projects, new Set())(request.query, [], found, hits)
  assert.equal(chats.length, 2)
  assert.equal(found.get('c0'), 'r0-0')
  const turns = await loadPanel(invoke, { kind: 'turns', chatId: 'c0' }, signal)
  assert.equal(turns.kind, 'turns')
  assert.equal(turns.turns.length, 558)
  const thread = await loadPanel(invoke, { kind: 'side', chatId: 'c2', botId: 'b', parentId: 'c0', accountId: 'a' }, signal)
  assert.equal(thread.kind, 'side')
  assert.deepEqual(thread.thread, (await invoke('snapshot')).sideChats[0])
  const runs = await loadPanel(invoke, { kind: 'runs', botId: 'b' }, signal, 55)
  assert.equal(runs.kind, 'runs')
  assert.ok(runs.runs.length >= 55 && runs.runs.length <= 100)
  const controller = new AbortController()
  let calls = 0
  await assert.rejects(
    searchMessages(
      mockInvoke(async (...args) => {
        calls++
        const result = await invoke(...args)
        controller.abort()
        return result
      }),
      request,
      controller.signal
    ),
    { name: 'AbortError' }
  )
  assert.equal(calls, 1)
})

test('Bot lookup can cross several scan pages without skipping the oldest hit', async t => {
  const { invoke } = await fixture(t, [600, 30])
  const { searchMessages } = await import('../src/workspace/queries.ts')
  const hits = await searchMessages(invoke, { scope: 'bot', botId: 'b', query: '旧记录' }, new AbortController().signal)
  assert.deepEqual(
    hits.map(h => h.messageId),
    ['r1-0', 'r0-0']
  )
})

test('source and evidence batches preserve order, linked attachments, deduplication and targets from the full history', async t => {
  const { db, invoke } = await fixture(t, [740, 2])
  db.transaction(() => {
    for (let n = 0; n < 740; n++) {
      const id = 'r0-' + n
      db.run('UPDATE messages SET text=? WHERE id=?', 'https://example.org/test/' + n + ' https://example.org/base', id)
      db.run(
        'UPDATE tasks SET events=? WHERE id=?',
        JSON.stringify([{ source: { title: '检索 ' + n }, text: '搜索网页' }]),
        't0-' + n
      )
      db.run("INSERT INTO attachments VALUES(?,'c0',?,9,'file',?)", 'file' + n, '文件' + n + '.txt', id)
    }
    db.run("INSERT INTO fork_attachments VALUES('r0-739','file0')")
  })
  const { conversationSources } = await import('../shared/conversation-sources.mts')
  const { loadPanel } = await import('../src/workspace/queries.ts')
  const full = await invoke('snapshot'),
    signal = new AbortController().signal
  const expected = conversationSources(
    full.messages.filter(m => m.chatId === 'c0'),
    full.tasks,
    [],
    ''
  )
  for (const kind of ['files', 'sources'] as const) {
    const req = { kind, chatId: 'c0' }
    const first = await invoke('readPanel', req)
    assert.ok(first.next, kind)
    await assert.rejects(invoke('readPanel', { ...req, chatId: 'c1', cursor: first.next }))
    const result = await loadPanel(invoke, req, signal)
    assert.equal(result.kind, kind)
    assert.equal(result.next, null)
    if (result.kind === 'sources') assert.deepEqual(result.sources, expected)
    else {
      assert.equal(result.files.length, 740)
      assert.equal(result.files.at(-1)!.id, 'file739')
    }
  }
})

test('late or malformed panel responses cannot cross thread bindings, loop over a cursor or replace valid hits', async t => {
  const { db, invoke } = await fixture(t, [1, 2])
  db.run("INSERT INTO panel_side_chats VALUES('c1','c0','b','a','snapshot')")
  const { loadPanel, searchMessages } = await import('../src/workspace/queries.ts')
  const side = { kind: 'side', chatId: 'c1', parentId: 'c0', botId: 'b', accountId: 'a' } as const
  const { thread } = await invoke('readPanel', side)
  const signal = new AbortController().signal
  for (const patch of [
    { parentId: 'other' },
    { accountId: 'other' },
    { botId: 'other' },
    { chatId: 'other' },
    { messages: [{ id: 'bad', chatId: 'c0' }] },
  ])
    await assert.rejects(loadPanel(mockInvoke(async () => ({ kind: 'side', thread: { ...thread, ...patch }, next: null })), side, signal))
  await assert.rejects(
    searchMessages(
      mockInvoke(async () => ({ hits: [{ chatId: 'c0', messageId: null }], next: null })),
      { scope: 'workspace', query: 'a' },
      signal
    )
  )
  const cursors = ['a', 'b', 'a', null]
  await assert.rejects(
    loadPanel(mockInvoke(async () => ({ kind: 'turns', turns: [], next: cursors.shift() })), { kind: 'turns', chatId: 'c0' }, signal)
  )
  assert.equal(cursors.length, 1)
})

test('run rows keep the continuation identity but omit the private system prompt', async t => {
  const { db, invoke } = await fixture(t, [3, 1])
  db.run("INSERT INTO bot_delegations VALUES('d','t0-1','call','c0','thread','cwd','cwd','dir','t0-2',0)")
  db.run("INSERT INTO bot_delegation_children(delegationId,childTaskId,position) VALUES('d','t1-0',0)")
  db.run("UPDATE messages SET author='system',text='秘密续写' WHERE id='p0-2'")
  const feed = await invoke('readPanel', { kind: 'runs', botId: 'b' })
  assert.equal(feed.runs.find(r => r.messageId === 'p0-2')!.text, '')
  assert.equal(feed.runs.find(r => r.messageId === 'p0-1')!.text, '提问 0-1')
})

test('a frozen search corpus keeps the same ordering, membership and latest targets as a full snapshot', async t => {
  const { db, invoke } = await fixture(t, [390, 140, 6, 5])
  const { searchMessages } = await import('../src/workspace/queries.ts')
  const { chatSearch, messageMatches } = await import('../src/chatSearch.ts')
  const { delegationViews } = await import('../src/botDelegationViews.ts')
  db.run("INSERT INTO chat_organization(chatId,archived) VALUES('c2',1)")
  db.run("INSERT INTO panel_side_chats VALUES('c3','c0','b','a','snapshot')")
  db.run("INSERT INTO bot_delegations VALUES('d','t0-1','call','c0','thread','cwd','cwd','dir','t0-2',0)")
  db.run("INSERT INTO bot_delegation_children(delegationId,childTaskId,position) VALUES('d','t1-1',0)")
  db.run("UPDATE messages SET author='system',text='隐藏指令' WHERE id='p0-2'")
  db.run("UPDATE messages SET text='版本**Check**与[说明](https://test.example/LINK)！' WHERE id IN ('r0-0','r1-0')")
  db.run("UPDATE messages SET text='调用 `CHECK`。 A+B？' WHERE id='r0-8'")
  db.run("UPDATE messages SET terminalBefore='p0-1',text='版本Check尾部' WHERE id='r0-389'")
  const full = await invoke('snapshot')
  const hidden = delegationViews(full).continuationInputs
  const projects = [{ id: 'project', pinned: false, sectionId: null, name: '工程名', folders: ['/src/work/目录'] }]
  const chats = full.chats.map(chat => (chat.id === 'c1' ? { ...chat, projectId: 'project' } : chat))
  const find = chatSearch(chats, projects, hidden)
  const match = messageMatches()
  for (const query of [
    '旧记录',
    '回答',
    '版本check',
    'check与说明',
    '说明',
    'CHECK',
    'A+B？',
    'chat 1',
    '目录',
    '工程名',
    '不存在',
    '隐藏指令',
    'https://test.example/LINK',
  ]) {
    const remote = await searchMessages(invoke, { scope: 'workspace', query }, AbortSignal.timeout(5000))
    const before = new Map<string, string>(),
      after = new Map<string, string>()
    assert.deepEqual(find(query, [], after, remote), find(query, full.messages, before), query)
    assert.deepEqual(after, before, query)
    const hits = await searchMessages(invoke, { scope: 'chat', chatId: 'c0', query }, AbortSignal.timeout(5000))
    const expected = full.messages.filter(m => m.chatId === 'c0' && !hidden.has(m.id) && match(m, query.toLocaleLowerCase()))
    assert.deepEqual(
      hits.map(h => h.messageId),
      expected.reverse().map(m => m.id),
      query
    )
  }
})
