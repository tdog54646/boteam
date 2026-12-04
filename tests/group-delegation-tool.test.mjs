import assert from 'node:assert/strict'
import test from 'node:test'
import { openReviewBridge } from '../desktop/adapters/group-review-tool.mjs'

const peers = [
  { id:'a', name:'开发', provider:'antigravity', modes:['task'] },
  { id:'c', name:'评审', provider:'codex', modes:['task','review'] },
]

async function serve(t, members = peers, verifyCaller, batch = false, beforeReceipt, crossChat = false) {
  const calls = [], batches = []
  const bridge = await openReviewBridge({ members, verifyCaller, crossChat,
    ...(batch && {async requestBatch(input, key) {
      batches.push({input,key})
      await beforeReceipt?.()
      return {delegationId:'batch-test',status:'queued',count:input.length}
    }}), async request(input, key) {
    calls.push({input,key})
    return {delegationId:'test',status:'queued'}
  }})
  t.after(() => bridge.close())
  let id = 0
  const post = async (method,params) => {
    const res = await fetch(bridge.config.url, {method:'POST',
      headers:{...bridge.config.headers,'Content-Type':'application/json'},
      body:JSON.stringify({jsonrpc:'2.0',id:++id,method,params})})
    assert.equal(res.status,200)
    return (await res.json()).result
  }
  return {calls, batches, list:()=>post('tools/list',{}),
    delegate:(args,meta)=>post('tools/call',{name:'delegate_to_member',arguments:args, _meta:meta})}
}

test('the native catalog advertises each addressable member and the worktree semantics of both modes', async t => {
  const {list} = await serve(t)
  const {tools:[tool]} = await list()
  assert.deepEqual(tool.inputSchema.properties.mode.enum, ['task','review'])
  assert.deepEqual(tool.inputSchema.properties.botId.enum, ['a','c'])
  assert.match(tool.inputSchema.properties.botId.description,/开发/)
  assert.match(tool.description,/worktree/i)
})

test('cross-chat dispatch describes separate task chats and distinguishes duplicate Bot names by ID', async t => {
  const members = peers.map(peer => ({...peer,name:'Worker',modes:['task']}))
  const f = await serve(t,members,undefined,true,undefined,true)
  const {tools:[tool]} = await f.list()
  assert.match(tool.description,/separate chat/)
  assert.deepEqual(tool.inputSchema.properties.mode.enum,['task'])
  assert.deepEqual(tool.inputSchema.properties.botId.enum,['a','c'])
  const result = await f.delegate({botId:'c',task:'Generate the report'})
  assert.equal(result.isError,undefined)
  assert.deepEqual(f.calls.map(call=>call.input.botId),['c'])
})

test('only advertised modes can dispatch and identical implicit and explicit tasks share a receipt', async t => {
  const f = await serve(t)
  const args = {botId:'a',task:'  处理异常输入  '}
  for (const extra of [{mode:'review'},{mode:'unknown'},{mode:null},{botId:'elsewhere'}, {permission:'full'}])
    assert.equal((await f.delegate({...args,...extra})).isError,true)
  const receipt = await f.delegate(args)
  assert.equal(receipt.isError,undefined)
  assert.deepEqual(await f.delegate({...args,mode:'task'}),receipt)
  assert.deepEqual(f.calls.map(call=>call.input),[{botId:'a',task:'处理异常输入',mode:'task'}])
})

test('Codex accepts an explicit ordinary task as well as the previous review invocation', async t => {
  for (const [provided,expected] of [[{},'review'],[{mode:'task'},'task']]) {
    const f = await serve(t)
    const result = await f.delegate({botId:'c',task:'inspect stage',...provided})
    assert.equal(result.isError,undefined)
    assert.equal(f.calls[0].input.mode,expected)
  }
})

test('native caller verification protects new dispatches and cached receipts', async t => {
  const f = await serve(t,peers,meta=>meta?.threadId === 'parent')
  const args = {botId:'a',task:'audit'}
  assert.equal((await f.delegate(args)).isError,true)
  assert.equal(f.calls.length,0)
  assert.equal((await f.delegate(args,{threadId:'parent'})).isError,undefined)
  const denied = await f.delegate(args,{threadId:'other'})
  assert.equal(denied.isError,true)
  assert.doesNotMatch(denied.content[0].text,/delegationId/)
  assert.equal(f.calls.length,1)
})

const parallelTasks = [{botId:'c', task:'实现解析器'}, {botId:'a', task:'编写示例'}]
const readOnlyPeer = {id:'r', name:'只读评审', modes:['review']}

test('batch schema offers distinct task-capable members only when the host supports parallel dispatch', async t => {
  const schema = async (members, enabled) => {
    const f = await serve(t, members, undefined, enabled)
    return (await f.list()).tools[0].inputSchema
  }
  const available = await schema([...peers, readOnlyPeer], true)
  assert.equal(available.type, 'object')
  const items = available.properties.assignments
  assert.equal(items.minItems, 2)
  assert.deepEqual(items.items.properties.botId.enum, ['a', 'c'])
  assert.deepEqual(items.items.required, ['botId', 'task'])
  assert.deepEqual(items.items.additionalProperties, false)
  assert.ok(!available.required?.includes('botId'))
  for (const unavailable of [await schema(peers, false), await schema([peers[0], readOnlyPeer], true)]) {
    assert.equal(unavailable.properties.assignments, undefined)
    assert.deepEqual(unavailable.required, ['botId', 'task'])
  }
})

test('a batch queues in one host call, and reordered transport retries share the receipt', {timeout: 5000}, async t => {
  const started = Promise.withResolvers(), release = Promise.withResolvers()
  const f = await serve(t, peers, meta => meta?.threadId === 'parent', true, () => {
    started.resolve()
    return release.promise
  })
  const meta = {threadId:'parent'}
  const args = {assignments: parallelTasks}
  const retry = {assignments: parallelTasks.slice().reverse().map(task => ({...task, task:' '+task.task+' '}))}
  assert.equal((await f.delegate(args)).isError, true)
  const firstCall = f.delegate(args, meta)
  await Promise.race([started.promise, firstCall.then(() => assert.fail('batch never reached host'))])
  const secondCall = f.delegate(retry, meta)
  try {
    assert.equal((await f.delegate(parallelTasks[0], meta)).isError, true)
  } finally {
    release.resolve()
  }
  const [first, second] = await Promise.all([firstCall, secondCall])
  assert.equal(first.isError, undefined)
  assert.deepEqual(second, first)
  assert.deepEqual(JSON.parse(first.content[0].text.split('\n')[0]), {delegationId:'batch-test', status:'queued', count:2})
  assert.equal((await f.delegate(args, {threadId:'other'})).isError, true)
  assert.equal((await f.delegate({assignments:[parallelTasks[0], {...parallelTasks[1], task:'新任务'}]}, meta)).isError, true)
  assert.equal(f.calls.length, 0)
  assert.equal(f.batches.length, 1)
  assert.deepEqual(f.batches[0].input, parallelTasks)
  const restarted = await serve(t, peers, undefined, true)
  await restarted.delegate(retry)
  assert.equal(restarted.batches[0].key, f.batches[0].key)
})

test('an invalid batch never queues a partial assignment or consumes the turn', async t => {
  const f = await serve(t, [...peers, readOnlyPeer], undefined, true)
  const [one, two] = parallelTasks
  for (const assignments of [[], [one], [one, one], [one, null], [one, {...two, botId:'r'}],
    [one, {...two, task:' '}], [one, {...two, task:'x'.repeat(8001)}], [one, {...two, botId:'foreign'}],
    [one, {...two, mode:'review'}], [one, {...two, permission:'full'}]])
    assert.equal((await f.delegate({assignments})).isError, true)
  assert.equal((await f.delegate({assignments:parallelTasks, ...one})).isError, true)
  assert.equal(f.calls.length, 0)
  assert.equal(f.batches.length, 0)
  assert.equal((await f.delegate(one)).isError, undefined)
  assert.equal((await f.delegate({assignments:parallelTasks})).isError, true)
  assert.equal(f.calls.length, 1)
  assert.equal(f.batches.length, 0)
  const singleOnly = await serve(t)
  assert.equal((await singleOnly.delegate({assignments:parallelTasks})).isError, true)
})

test('cross-chat actions include takeover and consultation and preserve the default assignment to Codex', async t => {
  const modes = ['task','handoff','review','question']
  for (const mode of modes) {
    const member = {id:'c', name:'Worker', provider:'codex', modes}
    const f = await serve(t,[member],undefined,false,undefined,true)
    const catalog = (await f.list()).tools[0]
    assert.deepEqual(new Set(catalog.inputSchema.properties.mode.enum),new Set(modes))
    const receipt = await f.delegate({botId:'c',task:'read this brief',...(mode!=='task' && {mode})})
    assert.equal(receipt.isError,undefined)
    assert.equal(f.calls[0].input.mode,mode)
    const restricted = await serve(t,[{...member,modes:[mode]}],undefined,false,undefined,true)
    await restricted.delegate({botId:'c',task:'read this brief'})
    assert.equal(restricted.calls[0].input.mode,mode)
  }
})
