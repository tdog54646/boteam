import assert from 'node:assert/strict'
import type { BotItem, Channel, Suggestion } from '../shared/renderer-models.mts'
import type { ReadStore } from '../desktop/queries/history.mts'
import type { SqlBindings } from '../desktop/sqlite.mts'
import type { HistoryAnchor, ViewRequest, PanelRequest } from '../shared/contracts/workspace-views.mts'
import test from 'node:test'
import { partial } from './fixtures/partial.mts'
import { fixture, initialView } from './fixtures/workspace-views.mts'
import { createWorkspaceSync } from '../src/workspace/sync.ts'

test('a window boots from a complete directory without old bodies, even before a chat is selected', async (t) => {
  const { invoke } = await fixture(t)
  const snapshot = await invoke('snapshot')
  const home = await initialView(invoke, { chatId: null })
  assert.equal(home.page, null)
  const { messages, tasks, revision, sideChats, ...directory } = snapshot
  assert.deepEqual(home.directory, directory)
  assert.equal(messages.length, 700)
  assert.equal(tasks.length, 350)
  assert.equal(sideChats.length, 0)
  assert.ok(Number.isSafeInteger(revision))
  assert.ok(!JSON.stringify(home).includes('旧记录'))
  assert.equal('messages' in home, false)
  const second = await initialView(invoke, { chatId: 'c1' })
  assert.ok(second.page)
  assert.equal(second.page.chatId, 'c1')
  assert.deepEqual(
    second.page.messages,
    messages.filter((m) => m.chatId === 'c1')
  )
  assert.deepEqual(
    second.page.tasks,
    tasks.filter((m) => m.chatId === 'c1')
  )
  assert.equal(second.page.before, null)
  assert.equal(second.page.after, null)
  assert.deepEqual(await invoke('snapshot'), snapshot)
})

test('untrusted window queries cannot request arbitrary shapes, unbounded receipts or a different chat cursor', async (t) => {
  const { invoke } = await fixture(t)
  const view = await initialView(invoke, { chatId: 'c0' })
  for (const input of [
    {},
    { chatId: 2 },
    { chatId: 'c0', draftChatIds: [null] },
    { chatId: 'c0', draftChatIds: Array(4097).fill('c0') },
    { chatId: null, since: { revision: -1 } },
  ])
    await assert.rejects(invoke('readViews', input as ViewRequest))
  for (const anchor of [
    { kind: 'before', cursor: view.page!.before },
    { kind: 'after' },
    { kind: 'sql', sql: 'select 1' },
    { kind: 'around', messageId: {} },
  ])
    await assert.rejects(invoke('readHistory', { chatId: 'c1', anchor: anchor as HistoryAnchor }))
  assert.equal((await invoke('readHistory', { chatId: 'missing', anchor: { kind: 'latest' } })).kind, 'gone')
})

test('activity, usage and legacy draft receipts survive page boundaries without including unrelated text', async (t) => {
  const { db, invoke } = await fixture(t)
  const now = new Date().toISOString()
  db.run("UPDATE tasks SET status='approval' WHERE id='t1-1'")
  db.run("UPDATE tasks SET status='running' WHERE id='t0-4'")
  db.run("UPDATE tasks SET startedAt=?,totalTokens=42 WHERE id='t1-3'", now)
  db.run("UPDATE tasks SET startedAt=?,totalTokens=90,inherited=1 WHERE id='t0-9'", now)
  db.run("INSERT INTO attachments VALUES('f','c0','note.txt',9,'file','c0')")
  db.run("UPDATE messages SET text='不可泄露的长文' WHERE id='r1-1'")
  const home = await initialView(invoke, { chatId: null, draftChatIds: ['absent', 'c0', 'c0'] })
  assert.ok(home.activity)
  assert.deepEqual(
    home.activity.tasks.map((task) => [task.chatId, task.id, task.status]),
    [
      ['c0', 't0-4', 'running'],
      ['c1', 't1-1', 'approval'],
    ]
  )
  assert.deepEqual(home.activity.usage, [['a', { today: 42, week: 42, month: 42 }]])
  assert.deepEqual(home.receipts, [{ chatId: 'c0', text: '提问 0-0', recipients: ['b'], hasAttachments: true }])
  assert.ok(!JSON.stringify(home).includes('不可泄露'))
  assert.deepEqual((await initialView(invoke, { chatId: null })).receipts, [])
  const active = await initialView(invoke, { chatId: 'c0' })
  assert.equal(
    active.activity.live.messages.some((m) => m.id === 'r0-4'),
    true
  )
  assert.equal(
    active.activity.live.messages.some((m) => m.chatId === 'c1'),
    false
  )
  assert.ok(active.page!.messages.every((m) => m.id !== 'r0-4'))
  assert.equal(active.activity.live.tasks[0]!.id, 't0-4')
})

test('preview follows the most recent owned bot answer, ignoring empty and archived chats', async (t) => {
  const { db, invoke } = await fixture(t, [4, 2, 1])
  db.run("INSERT INTO bot_profiles(botId,homeChatId,patrolSince,tidySince) VALUES('b','c0',0,0)")
  db.run("INSERT INTO bot_side_chats(chatId,botId) VALUES('c1','b'),('c2','b')")
  db.run("UPDATE messages SET text=? WHERE id='r1-1'", ' \n　 ')
  db.run("INSERT INTO chat_organization(chatId,archived) VALUES('c2',1)")
  db.run("UPDATE messages SET text=? WHERE id='r1-0'", '备注\n  后续')
  const view = await initialView(invoke, { chatId: null })
  assert.deepEqual(view.activity?.previews, [{ botId: 'b', chatId: 'c1', id: 'r1-0', text: '备注 后续' }])
})

test('draft digest confirmation uses the first user message only and omits message content', async (t) => {
  const { db, invoke } = await fixture(t)
  const draftDigest = 'a'.repeat(64)
  db.run("UPDATE messages SET inputMeta=? WHERE id='c0'", JSON.stringify({ draftDigest }))
  const full = await invoke('snapshot')
  assert.equal(full.messages[0]!.draftDigest, draftDigest)
  const view = await initialView(invoke, { chatId: null, draftChatIds: ['c0'] })
  assert.deepEqual(view.receipts, [{ chatId: 'c0', draftDigest }])
})

test('side threads must stay private to their parent and must never become primary chats', async (t) => {
  const { db, invoke } = await fixture(t, [3, 5, 2])
  db.run("INSERT INTO panel_side_chats VALUES('c2','c0','b','a','snapshot')")
  const primary = await initialView(invoke, { chatId: 'c2' })
  assert.equal(primary.page, null)
  assert.equal(
    primary.directory.chats.some((c) => c.id === 'c2'),
    false
  )
  const side = await invoke('readHistory', { chatId: 'c2', anchor: { kind: 'latest' } })
  assert.equal(side.kind, 'gone')
  const owner = await initialView(invoke, { chatId: 'c0' })
  assert.equal(owner.sideChats?.[0]?.parentId, 'c0')
  assert.equal(owner.sideChats[0].messages.length, 0)
  assert.deepEqual((await initialView(invoke, { chatId: 'c1' })).sideChats, [])
})

test('cross-chat delegation and hidden continuation semantics agree with a full workspace', async (t) => {
  const { db, invoke } = await fixture(t, [260, 210])
  db.run("INSERT INTO bot_delegations VALUES('d','t0-1','call','c0','thread','cwd','cwd','dir','t0-2',0)")
  db.run("INSERT INTO bot_delegation_children(delegationId,childTaskId,position) VALUES('d','t1-1',0)")
  db.run("UPDATE messages SET author='system',text='秘密续写' WHERE id='p0-2'")
  const { delegationViews } = await import('../src/botDelegationViews.ts')
  const expected = delegationViews(await invoke('snapshot'))
  const view = await initialView(invoke, { chatId: 'c0' })
  const actual = delegationViews(view.directory, view.delegations)
  assert.deepEqual(actual, expected)
  assert.equal(actual.byTask.get('t0-2')!.instruction, '提问 1-1')
  assert.equal(actual.byTask.get('t0-2')!.result, '回答 1-1')
  assert.equal(JSON.stringify(view).includes('秘密续写'), false)
  const result = await invoke('findMessages', { scope: 'workspace', query: '秘密续写' })
  assert.deepEqual(result.hits, [])
})

test('the desktop checks the owning account on every side read and expires windows at the nearest time-driven value', async (t) => {
  const { db, invoke } = await fixture(t, [6, 2])
  db.run("INSERT INTO panel_side_chats VALUES('c1','c0','b','a','snapshot')")
  db.run("INSERT INTO accounts(id,provider,identity,info) VALUES('x','codex','changed','{}')")
  db.run("UPDATE bots SET accountId='x' WHERE id='b'")
  const owner = await initialView(invoke, { chatId: 'c0' })
  assert.equal(owner.sideChats.length, 0)
  await assert.rejects(invoke('readPanel', { kind: 'side', chatId: 'c1', parentId: 'c0', botId: 'b', accountId: 'a' }))
  const { nextDeadline } = await import('../desktop/queries/versions.mts')
  const now = +new Date(2026, 8, 9, 14)
  const directory = { ...owner.directory, channels: [partial<Channel>({ pending: [{ expiresAt: now + 2000 }] })] }
  assert.equal(nextDeadline({ directory, activity: owner.activity }, now), now + 2000)
  assert.equal(nextDeadline({ directory, activity: owner.activity }, now + 2000), +new Date(2026, 8, 10))
  // Exercise a one-day threshold outside the current picker options.
  const bot = directory.bots[0]!
  bot.itemsStale = 1 as typeof bot.itemsStale
  bot.items = [partial<BotItem>({ updatedAt: now - 86400000 + 4000, status: 'working' })]
  assert.equal(nextDeadline({ directory, activity: owner.activity }, now + 2000), now + 4000)
})

test('a large on-page live answer occurs only once in the response, off-page tasks stay interactive', async (t) => {
  const { db, invoke } = await fixture(t)
  db.run("UPDATE tasks SET status='approval' WHERE id IN ('t0-0','t0-299')")
  db.run("UPDATE messages SET text=? WHERE id='r0-299'", 'on-page-token-123' + 'x'.repeat(255000))
  const result = await initialView(invoke, { chatId: 'c0' })
  assert.equal(JSON.stringify(result).split('on-page-token-123').length, 2)
  assert.deepEqual(
    result.activity.live.messages.map((m) => m.id),
    ['c0', 'r0-0']
  )
  assert.deepEqual(
    result.activity.live.tasks.map((t) => t.id),
    ['t0-0']
  )
  assert.deepEqual(
    result.activity.tasks.map((t) => t.id),
    ['t0-0', 't0-299']
  )
  assert.ok(result.page!.tasks.some((t) => t.id === 't0-299'))
})

test('off-page subagents carry their public identity and timing without a full tool log', async (t) => {
  const { db, invoke } = await fixture(t)
  const agent = { id: 'job', status: 'completed', name: '小明' }
  db.run(
    'UPDATE tasks SET events=? WHERE id=?',
    JSON.stringify([{ text: 'task', output: 'private output', agent, observedAt: 314 }]),
    't0-1'
  )
  const scope = await initialView(invoke, { chatId: 'c0' })
  assert.deepEqual(scope.activity.agents[0]?.events, [{ agent, observedAt: 314 }])
  const bot = await invoke('readPanel', { kind: 'bot', botId: 'b' })
  assert.deepEqual(bot.agents, scope.activity.agents)
  assert.ok(!JSON.stringify(bot).includes('private output'))
})

test('activity summaries do not decode unrelated task logs or arbitrary message IDs supplied as draft scopes', async (t) => {
  const { db, invoke } = await fixture(t, [3, 520])
  db.run(
    "UPDATE tasks SET status='running',events=? WHERE id='t1-250'",
    JSON.stringify([{ text: 'large', output: 'raw'.repeat(50000) }])
  )
  const read = db.history.bind(db),
    decoded: string[] = []
  db.history = (scope) => {
    const result = read(scope)
    decoded.push(...result.messages.map((m) => m.id), ...result.tasks.map((t) => t.id))
    return result
  }
  const scope = await initialView(invoke, { chatId: 'c0', draftChatIds: ['c0', 'p1-210', 'r1-250'] })
  assert.deepEqual(
    scope.receipts.map((r) => r.chatId),
    ['c0']
  )
  assert.equal(scope.activity.tasks[0]!.id, 't1-250')
  for (const id of ['p1-210', 'r1-250', 't1-250']) assert.ok(!decoded.includes(id), id)
})

test('a suggestion disappears at the same instant as the storage query, even while the desktop is idle', async (t) => {
  const { invoke } = await fixture(t, [1])
  const { nextDeadline } = await import('../desktop/queries/versions.mts')
  const now = +new Date(2026, 4, 5, 13)
  const { directory, activity } = await initialView(invoke, { chatId: null })
  directory.bots[0]!.suggestions = [partial<Suggestion>({ createdAt: now - 3 * 86400000 + 1000 })]
  assert.equal(nextDeadline({ directory, activity }, now), now + 1001)
})

test('the common no-item, no-quota directory skips task and usage-limit joins for absent data', async (t) => {
  const { invoke, db } = await fixture(t, [300])
  const select = db.all.bind(db),
    expensive: string[] = []
  db.all = (sql, ...args) => {
    if (
      /SELECT id FROM tasks WHERE status IN|SELECT chatItemId FROM tasks|FROM usage_limit_runs s JOIN tasks/.test(sql)
    )
      expensive.push(sql)
    return select(sql, ...args)
  }
  const view = await initialView(invoke, { chatId: null })
  assert.equal(view.directory.bots[0]!.items.length, 0)
  assert.deepEqual(expensive, [])
})

test('expiry checks distinguish sidebar grace, automatic resume eligibility, planned items and snoozes', async (t) => {
  const { invoke } = await fixture(t, [1])
  const { nextDeadline } = await import('../desktop/queries/versions.mts')
  const now = +new Date(2026, 9, 12, 10),
    day = 86400000
  const { directory, activity } = await initialView(invoke, { chatId: null })
  const limit = { provider: 'codex', queued: false, endedAt: now - day, automatic: true, resetsAt: now - 599000 }
  activity.tasks = [{ id: 't', chatId: 'c0', botId: 'b', status: 'quota', usageLimit: limit }]
  assert.equal(nextDeadline({ directory, activity }, now), now + 1000)
  limit.resetsAt = now - day + 3000
  assert.equal(nextDeadline({ directory, activity }, now), now + 3001)
  limit.automatic = false
  const bot = directory.bots[0]!
  bot.itemsStale = 3
  bot.items = [partial<BotItem>({ updatedAt: now - 10 * day, snoozedUntil: now - 9 * day + 4000, status: 'planned' })]
  assert.equal(nextDeadline({ directory, activity }, now), now + 4000)
  bot.items[0]!.snoozedUntil = now + 5000
  assert.equal(nextDeadline({ directory, activity }, now), now + 5000)
  bot.items[0]!.snoozedUntil = null
  bot.items[0]!.status = 'done'
  assert.equal(nextDeadline({ directory, activity }, now), +new Date(2026, 9, 13))
})

test('an active page, an old page and history sources never expose hidden delegation input', async (t) => {
  const { invoke, db } = await fixture(t, [300, 3])
  db.run("INSERT INTO bot_delegations VALUES('d','t0-1','call','c0','thread','cwd','cwd','dir','t0-295',0)")
  db.run("INSERT INTO bot_delegation_children(delegationId,childTaskId,position) VALUES('d','t1-0',0)")
  db.run("UPDATE messages SET author='system',text='秘密续写 https://hidden.example/private' WHERE id='p0-295'")
  const fresh = await initialView(invoke, { chatId: 'c0' })
  const around = await invoke('readHistory', { chatId: 'c0', anchor: { kind: 'around', messageId: 'r0-295' } })
  const sources = await invoke('readPanel', { kind: 'sources', chatId: 'c0' })
  for (const result of [fresh, around, sources])
    assert.equal(JSON.stringify(result).includes('hidden.example'), false, result.kind)
  const full = await invoke('snapshot')
  assert.ok(full.messages.some((m) => m.text.includes('hidden.example')))
  const { matchesSnapshot } = await import('../src/workspace/compare.ts')
  const sync = createWorkspaceSync(invoke, () => {}, { mode: 'views', chatId: 'c0' })
  assert.ok(matchesSnapshot(await sync.refresh(), full))
})

test('usage reads one result per account and preserves local calendar windows and legacy dates', async (t) => {
  const { db, invoke } = await fixture(t, [520, 44, 8])
  const { usageSummary } = await import('../desktop/queries/activity.mts')
  const { accountTokenUsage } = await import('../shared/token-usage.mts')
  db.run("INSERT INTO panel_side_chats VALUES('c2','c0','b','a','snapshot')")
  db.run("INSERT INTO accounts(id,provider,identity,info) VALUES('second','codex','second','{}')")
  for (const now of [new Date(2026, 0, 1, 15), new Date(2026, 2, 11, 15), new Date(2026, 10, 4, 15)]) {
    const midnight = (offset: number) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset)
    db.run('UPDATE tasks SET totalTokens=11,startedAt=?,createdAt=?', midnight(-1).toISOString(), now.toISOString())
    db.run("UPDATE tasks SET accountId='second',startedAt=NULL,status='failed' WHERE id='t0-0'")
    db.run("UPDATE tasks SET startedAt=NULL,status='queued' WHERE id='t0-1'")
    db.run("UPDATE tasks SET inherited=1 WHERE id='t0-2'")
    for (const [i, value] of [
      midnight(-6).toISOString(),
      new Date(+midnight(-6) - 1).toISOString(),
      midnight(0).toISOString(),
      midnight(1).toISOString(),
      new Date(+midnight(1) - 1).toISOString(),
      'invalid',
      '',
      now.toUTCString(),
      now.toString(),
      '2026-01-01T00:15:00+05:45',
      '2026-01-01T00:02:00',
    ].entries())
      db.run('UPDATE tasks SET startedAt=? WHERE id=?', value, 't0-' + (i + 3))
    const full = await invoke('snapshot')
    const expected = [...accountTokenUsage(full.tasks, now)]
    let returned = 0
    const store: ReadStore = {
      get: db.get.bind(db),
      all<Row extends object>(sql: string, ...args: SqlBindings) {
        const rows = db.all<Row>(sql, ...args)
        returned += rows.length
        return rows
      },
    }
    const usage = usageSummary(store, now)
    assert.ok(returned <= expected.length, 'decoded ' + returned + ' rows for ' + expected.length + ' accounts')
    assert.deepEqual(usage, expected)
  }
})

test('other chats expose only a bounded request preview and retire it on resolution', async t => {
  const { db, invoke } = await fixture(t,[3,3])
  const requestedAt=Date.now()
  const questions=[{id:'q',question:'Choose\n  a design '+ 'a'.repeat(200), options:[{label:'private option'}]}]
  const put=(id:string,request:unknown)=>db.run("UPDATE tasks SET status='approval',approval=? WHERE id=?",JSON.stringify(request),id)
  put('t1-0',{id:'r1',kind:'questions',questions,requestedAt})
  put('t1-1',{id:'r2',title:'Run tests',detail:'private command',requestedAt})
  put('t1-2',{id:'r3',kind:'questions',questions:42})
  const home=await initialView(invoke,{chatId:null})
  const [first,second,broken]=home.activity.tasks
  assert.deepEqual(first!.request,{id:'r1',kind:'questions',preview:'Choose a design '+'a'.repeat(144),at:requestedAt})
  assert.deepEqual(second!.request,{id:'r2',kind:'approval',preview:'Run tests',at:requestedAt})
  assert.equal(broken!.request,undefined)
  assert.doesNotMatch(JSON.stringify(home.activity),/private (option|command)/)
  const other=await initialView(invoke,{chatId:'c0'})
  assert.deepEqual(other.activity.tasks,home.activity.tasks)
  db.run("UPDATE tasks SET status='running',approval=NULL WHERE id='t1-0'")
  db.run("UPDATE tasks SET status='interrupted',approval=NULL WHERE id='t1-1'")
  assert.ok((await initialView(invoke,{chatId:null})).activity.tasks.every(t=>!t.request))
})

test('the inbox routes a side request through its current parent without exposing the side conversation',async t=>{
  const {db,invoke}=await fixture(t,[3,3])
  db.run("INSERT INTO panel_side_chats VALUES('c1','c0','b','a','snapshot')")
  db.run("UPDATE tasks SET status='approval',approval=? WHERE id='t1-1'",JSON.stringify({id:'ack',title:'Check?',detail:'private',requestedAt:50}))
  const home=await initialView(invoke,{chatId:null})
  assert.deepEqual(home.activity.sideRequests,[{id:'t1-1',chatId:'c0',botId:'b',status:'approval',side:true,request:{id:'ack',kind:'approval',preview:'',at:50}}])
  assert.deepEqual(home.sideChats,[])
  assert.doesNotMatch(JSON.stringify(home.activity),/private|Check\?/)
  db.run("UPDATE panel_side_chats SET accountId='different'")
  assert.deepEqual((await initialView(invoke,{chatId:null})).activity.sideRequests,[])
})

test('recent outcomes are bounded, on demand and exclude archived chats and side conversations',async t=>{
  const {db,invoke}=await fixture(t,[120,2,2])
  db.run("INSERT INTO panel_side_chats VALUES('c1','c0','b','a','snapshot')")
  db.run("INSERT INTO chat_organization(chatId,archived) VALUES('c2',1)")
  db.run("UPDATE tasks SET status='failed' WHERE id='t0-3'")
  const done=await invoke('readPanel',{kind:'outcomes',status:'done'})
  assert.equal(done.kind,'outcomes')
  assert.equal(done.rows.length,100)
  assert.ok(done.rows.every(r=>r.chatId==='c0'&&r.id!=='t0-3'))
  const failed=await invoke('readPanel',{kind:'outcomes',status:'failed'})
  assert.equal(failed.kind,'outcomes')
  assert.deepEqual(failed.rows.map(r=>r.id),['t0-3'])
  const invalid={kind:'outcomes',status:'approval'}
  await assert.rejects(invoke('readPanel',invalid as PanelRequest))
})
