import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { TurnRequests, dismissRequest } from '../desktop/turns/requests.mts'
import { Workspace } from '../desktop/workspace.mts'

async function fixture(t, run) {
  const root = await mkdtemp(join(tmpdir(), 'boteam-turns-'))
  const ws = new Workspace({root, adapters: {codex: {run}}})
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

test('cancelling while the Bot service relay opens never launches the native adapter and still closes the relay', async t => {
  const opening = Promise.withResolvers(), release = Promise.withResolvers()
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
    const {id} = ws.snapshot().tasks[0]
    await ws.handle('cancel', {taskId:id})
  } finally { release.resolve() }
  await Promise.all(ws.lanes.values())
  assert.equal(ws.snapshot().tasks[0].status, 'interrupted')
  assert.equal(launched, 0)
  assert.equal(closed, 1)
  assert.equal(ws.running.size, 0)
})

test('a failed approval event write keeps the request pending and retryable', async t => {
  const asked = Promise.withResolvers(), finish = Promise.withResolvers()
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
    const {id, approval} = ws.snapshot().tasks[0]
    const reply = () => ws.handle('approve', {taskId:id, approvalId:approval.id, allow:true})
    ws.db.db.exec(`CREATE TEMP TRIGGER decline_event BEFORE UPDATE OF events ON tasks
      BEGIN SELECT RAISE(ABORT, 'event write failed'); END`)
    await assert.rejects(reply(), /event write failed/)
    ws.db.db.exec('DROP TRIGGER decline_event')
    assert.equal(ws.snapshot().tasks[0].status, 'approval')
    assert.equal(ws.running.get(id).approval?.id, approval.id)
    await reply()
    assert.equal(await decision, true)
    await assert.rejects(reply(), /已结束/)
  } finally { finish.resolve() }
})

test('native recovery callbacks from a finished turn cannot replace the thread of a later turn', async t => {
  let recover
  const {ws, chatId} = await fixture(t, async ({emit, recoverSession, threadId}) => {
    emit({type:'identity', value:'local'})
    emit({type:'session', value:threadId || 'original'})
    recover = recoverSession
  })
  const ask = requestId => ws.handle('panelSideChatSend', {chatId, botId:'b', requestId, text:'start'})
  const side = await ask('one')
  await Promise.all(ws.lanes.values())
  await ask('two')
  await Promise.all(ws.lanes.values())
  assert.equal(typeof recover, 'function')
  assert.throws(() => recover('late'))
  assert.equal(ws.db.get('SELECT threadId FROM threads WHERE chatId=?', side.chatId).threadId, 'original')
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
  assert.equal(ws.snapshot().tasks[0].status, 'quota')
  let interrupted
  ws.notify = () => {
    const tasks = ws.db.all('SELECT id,status FROM tasks ORDER BY rowid')
    if (tasks[0]?.status === 'interrupted' && tasks[1]?.status === 'queued') {
      interrupted = tasks[1].id
      ws.cancel(interrupted)
    }
  }
  await send()
  await Promise.all(ws.lanes.values())
  assert.ok(interrupted)
  assert.equal(ws.db.get('SELECT status FROM tasks WHERE id=?',interrupted).status, 'interrupted')
  assert.equal(launched, 1)
})

test('a reentrant completion notification cannot append another event to the published reply', async t => {
  let late, notified = false
  const {ws, send} = await fixture(t, async ({emit}) => {
    emit({type:'identity', value:'local'})
    emit({type:'text', value:'published'})
    late = emit
  })
  ws.db.run("INSERT OR REPLACE INTO settings VALUES('notification.completed','on')")
  ws.showNotification = () => {
    notified = true
    late({type:'text', value:'late'})
    late({type:'tool', value:'after completion'})
  }
  await send()
  await Promise.all(ws.lanes.values())
  assert.ok(notified)
  assert.equal(ws.snapshot().messages.at(-1).text, 'published')
  assert.deepEqual(ws.snapshot().tasks[0].events, [])
})

test('a stale waiter cannot replace the current attempt’s pending question', async () => {
  const state = {nativeActive:true, verified:true, controller:new AbortController(), approval:null}
  const previous = {...state, controller:new AbortController()}
  const writes = []
  const requests = new TurnRequests({
    running:new Map([['id',state]]), lifetime:new AbortController().signal,
    db:{run(...args) { writes.push(args); return {changes:1} }},
    notify() {},
    notifyApproval:() => assert.fail('questions do not prompt for native permission'),
  })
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
  assert.throws(() => requests.answerQuestions({taskId:'id', requestId:pending.id, answers:{choice:'invalid'}}), /请回答/)
  dismissRequest(state)
  assert.equal(await answer, false)
  assert.equal(state.approval, null)
})
