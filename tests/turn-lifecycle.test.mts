import type { RunningTurn } from '../desktop/workspace-types.mts'
import { mutable, partial } from './fixtures/partial.mts'
import type { AgentAdapter, AgentEmit } from '../desktop/adapters/types.mts'
import { fixtureAdapter } from './fixtures/agent-adapter.mts'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { TurnRequests, dismissRequest } from '../desktop/turns/requests.mts'
import { Workspace } from '../desktop/workspace.mts'
import { turnMetadata } from '../desktop/turn-sql.mts'

async function fixture(t: TestContext, run: AgentAdapter['run']) {
  const root = await mkdtemp(join(tmpdir(), 'boteam-turns-'))
  const ws = new Workspace({root, adapters: {codex: fixtureAdapter({run})}})
  t.after(async () => {
    await ws.close()
    await rm(root, {recursive:true, force:true})
  })
  ws.db.run(`INSERT INTO accounts(id,provider,identity,info) VALUES('a','codex','local','{"status":"ready"}')`)
  ws.db.run("INSERT INTO bots(id,accountId,name,cwd) VALUES('b','a','Tester',?)",root)
  const chatId = await ws.handle('createChat', {kind:'direct', members:['b']})
  const send = () => ws.handle('send', {chatId, text:'start', recipients:['b']})
  return {ws, chatId, send}
}

test('repeated turns reuse status and placeholder statements without retaining message writes', async t => {
  let n = 0
  const {ws, chatId} = await fixture(t, async ({emit}) => {
    emit({type:'identity',value:'local'})
    emit({type:'text',value:'answer ' + ++n})
  })
  const prepare = t.mock.method(ws.db.db, 'prepare')
  for (let i = 1; i <= 3; i++) {
    await ws.handle('send', {chatId, text:'question ' + i, recipients:['b']})
    await Promise.all(ws.lanes.values())
  }
  const {messages, tasks} = ws.snapshot()
  assert.deepEqual(messages.map(row => row.text), ['question 1','answer 1','question 2','answer 2','question 3','answer 3'])
  assert.deepEqual(tasks.map(task => task.status), ['done','done','done'])
  assert.deepEqual(messages.filter(m => m.author === 'bot').map(m => m.taskId), tasks.map(t => t.id))
  const prepared = prepare.mock.calls.map(call => call.arguments[0])
  for (const sql of Object.values(turnMetadata)) {
    assert.equal(prepared.filter(query => query === sql).length, 1, sql)
  }
  const count = (pattern: RegExp) => prepared.filter(sql => pattern.test(sql)).length
  // SQLite can retain the last bound text. User input, reply bodies and
  // custom run settings should never enter the prepared statement cache.
  assert.equal(count(/^INSERT INTO messages\(id,chatId,author,/), 3)
  assert.equal(count(/^INSERT INTO tasks\(/), 3)
  assert.equal(count(/^UPDATE messages SET text=\?,segments=\?,nativeThreadId=/), 3)
})

test('cancelling while the Bot service relay opens never launches the native adapter and still closes the relay', async t => {
  const opening = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
  let launched = 0, closed = 0
  const {ws, send} = await fixture(t, async () => { launched++ })
  t.mock.method(ws.botServices, 'native', async () => {
    opening.resolve()
    await release.promise
    return {servers:[], close() { closed++ }}
  })
  try {
    await send()
    await opening.promise
    const {id} = ws.snapshot().tasks[0]!
    await ws.handle('cancel', {taskId:id})
  } finally { release.resolve() }
  await Promise.all(ws.lanes.values())
  assert.equal(ws.snapshot().tasks[0]!.status, 'interrupted')
  assert.equal(launched, 0)
  assert.equal(closed, 1)
  assert.equal(ws.running.size, 0)
})

test('a failed approval event write keeps the request pending and retryable', async t => {
  const asked = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>()
  let decision
  const {ws, send} = await fixture(t, async ({emit, approve}) => {
    emit({type:'identity', value:'local'})
    decision = approve({title:'Permission', detail:'details'})
    asked.resolve()
    await finish.promise
  })
  try {
    await send()
    await asked.promise
    const {id, approval} = ws.snapshot().tasks[0]!
    assert.ok(approval)
    const reply = () => ws.handle('approve', {taskId:id, approvalId:approval.id, allow:true})
    ws.db.db.exec(`CREATE TEMP TRIGGER decline_event BEFORE UPDATE OF events ON tasks
      BEGIN SELECT RAISE(ABORT, 'event write failed'); END`)
    await assert.rejects(reply(), /event write failed/)
    ws.db.db.exec('DROP TRIGGER decline_event')
    assert.equal(ws.snapshot().tasks[0]!.status, 'approval')
    assert.equal(ws.running.get(id)!.approval?.id, approval.id)
    await reply()
    assert.equal(await decision, true)
    await assert.rejects(reply(), /已结束/)
  } finally { finish.resolve() }
})

test('native recovery callbacks from a finished turn cannot replace the thread of a later turn', async t => {
  let recover: ((id: string) => string) | undefined
  const {ws, chatId} = await fixture(t, async ({emit, recoverSession, threadId}) => {
    emit({type:'identity', value:'local'})
    emit({type:'session', value:threadId || 'original'})
    recover = recoverSession
  })
  const ask = (requestId: string) => ws.handle('panelSideChatSend', {chatId, botId:'b', requestId, text:'start'})
  const side = await ask('one')
  await Promise.all(ws.lanes.values())
  await ask('two')
  await Promise.all(ws.lanes.values())
  assert.equal(typeof recover, 'function')
  assert.throws(() => recover!('late'))
  assert.equal(ws.db.get('SELECT threadId FROM threads WHERE chatId=?', side.chatId)!.threadId, 'original')
})

test('a cancellation during supersession of a quota wait cannot be overwritten by the new turn', async t => {
  let launched = 0
  const {ws, send} = await fixture(t, async ({emit}) => {
    launched++
    emit({type:'identity', key:'local', value:'local'})
    emit({type:'session', value:'original'})
    if (launched === 1) throw Object.assign(new Error('quota'), {code:'USAGE_LIMIT_REACHED'})
  })
  await send()
  await Promise.all(ws.lanes.values())
  assert.equal(ws.snapshot().tasks[0]!.status, 'quota')
  let interrupted
  mutable(ws).notify = () => {
    const tasks = ws.db.all<{id: string; status: string}>('SELECT id,status FROM tasks ORDER BY rowid')
    if (tasks[0]?.status === 'interrupted' && tasks[1]?.status === 'queued') {
      interrupted = tasks[1].id
      ws.cancel(interrupted)
    }
  }
  await send()
  await Promise.all(ws.lanes.values())
  assert.ok(interrupted)
  assert.equal(ws.db.get('SELECT status FROM tasks WHERE id=?',interrupted)!.status, 'interrupted')
  assert.equal(launched, 1)
})

test('a reentrant completion notification cannot append another event to the published reply', async t => {
  let late: AgentEmit, notified = false
  const {ws, send} = await fixture(t, async ({emit}) => {
    emit({type:'identity', value:'local'})
    emit({type:'text', value:'published'})
    late = emit
  })
  ws.db.run("INSERT OR REPLACE INTO settings VALUES('notification.completed','on')")
  mutable(ws).showNotification = () => {
    notified = true
    late({type:'text', value:'late'})
    late({type:'tool', value:'after completion'})
  }
  await send()
  await Promise.all(ws.lanes.values())
  assert.ok(notified)
  assert.equal(ws.snapshot().messages.at(-1)!.text, 'published')
  assert.deepEqual(ws.snapshot().tasks[0]!.events, [])
})

test('a stale waiter cannot replace the current attempt’s pending question', async () => {
  const state = partial<RunningTurn>({nativeActive:true, verified:true, controller:new AbortController(), approval:null})
  const previous = {...state, controller:new AbortController()}
  const writes: unknown[][] = []
  const requests = new TurnRequests(partial({
    running:new Map([['id',state]]), lifetime:new AbortController().signal,
    db:partial({run(...args) { writes.push(args); return {changes:1} }}),
    notify() {},
    notifyApproval:() => assert.fail('questions do not prompt for native permission'),
  }))
  const question = {id:'choice', question:'Which one?', options:[{label:'First'}]}
  assert.equal(await requests.requestAnswers('id', previous, [question]), null)
  assert.equal(await requests.requestAnswers('id', state, [{...question, isSecret:true}]), null)
  const answer = requests.requestAnswers('id', state, [question])
  const pending = state.approval
  const stale = Promise.withResolvers()
  requests.awaitUser('id', previous, {id:'stale', title:'old', resolve:stale.resolve})
  assert.equal(await stale.promise, false)
  assert.equal(state.approval, pending)
  assert.equal(writes.length, 1)
  assert.throws(() => requests.answerQuestions({taskId:'id', requestId:pending!.id, answers:{choice:'invalid'}}), /请回答/)
  dismissRequest(state)
  assert.equal(await answer, false)
  assert.equal(state.approval, null)
})

test('a pending native request and its answer invalidate only their own conversation',async()=>{
  const state=partial<RunningTurn>({chatId:'chat',nativeActive:true,verified:true,controller:new AbortController(),approval:null})
  const changes: string[]=[]
  const requests=new TurnRequests({
    running:new Map([['t',state]]),lifetime:new AbortController().signal,
    db:partial({run:()=>({changes:1}),transaction:work=>work()}),event(){},
    notify:chatId=>changes.push(chatId),notifyApproval(){},
  })
  const response=requests.requestApproval('t',state,{title:'Confirm',detail:'Apply'})
  requests.decide({taskId:'t',approvalId:state.approval!.id,allow:true})
  assert.equal(await response,true)
  const answer=requests.requestAnswers('t',state,[{id:'q',question:'What?'}])
  requests.answerQuestions({taskId:'t',requestId:state.approval!.id,answers:{q:'OK'}})
  const result = await answer
  assert.ok(result)
  assert.deepEqual(result.q!.answers,['OK'])
  assert.deepEqual(changes,['chat','chat','chat','chat'])
})
