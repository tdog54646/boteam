import type { MessagesRequest, RunOptions, ToolReply, ToolUse } from '../services/claude-gateway/protocol.mts'
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createGateway, type GatewayOptions } from '../services/claude-gateway/server.mts'

const key = 'sample-gateway-key-for-local-unit-test'
const model = 'test-model'
const initial = { model, messages:[{role:'user',content:'hello'}], max_tokens:100 }
const toolResult = (id: string, content: unknown, ...extra: object[]) => ({
  ...initial, messages:[...initial.messages,{role:'assistant',content:[{type:'tool_use',id,name:'Read',input:{}}]},
    {role:'user',content:[{type:'tool_result',tool_use_id:id,content},...extra]}],
})

async function host(t: TestContext, run: (hooks: RunOptions) => unknown, opts: Partial<GatewayOptions> = {}) {
  const server = createGateway({key, model, bin:'unused', cwd:process.cwd(), env:{}, ...opts,
    startRun:async hooks => {
      queueMicrotask(() => Promise.resolve().then(()=>run(hooks)).catch(hooks.onError))
      return {close() {}}
    }})
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(async () => {
    server.closeAllConnections()
    if (server.listening) await new Promise(done=>server.close(done))
  })
  const origin = 'http://127.0.0.1:' + (server.address()! as import('node:net').AddressInfo).port
  return (path='/v1/messages', body: unknown=initial, headers: Record<string,string>={'x-api-key':key}) =>
    fetch(origin+path,{method:body===null?'GET':'POST',headers, ...(body!==null && {body:JSON.stringify(body)})})
}

test('catalog requires a gateway key; token counting explicitly unavailable',async t=>{
  const request=await host(t,()=>{})
  const bad=await request('/v1/models',null,{'x-api-key':'wrong'})
  assert.equal(bad.status,401)
  const list=await request('/v1/models',null,{authorization:'Bearer '+key})
  assert.deepEqual((await list.json()).data.map((m: {id: string})=>m.id),[model])
  assert.equal((await request('/v1/messages/count_tokens')).status,501)
})

test('catalog lists all configured models and binds a tool round trip to the selected model', async t => {
  const second = 'another-model'
  const request = await host(t, async ({body,onTool,onText,onFinish}) => {
    assert.equal(body.model,second)
    const result = await onTool({name:'Read',input:{}})
    assert.ok(typeof result.content === 'string')
    onText(result.content)
    onFinish({})
  }, {models:[model,second]})
  const list = await (await request('/v1/models',null)).json()
  assert.deepEqual(list.data.map((m: {id: string}) => m.id),[model,second])
  assert.equal(list.last_id,second)
  assert.equal((await (await request('/v1/models/'+second,null)).json()).id,second)
  const waiting = await (await request('/v1/messages',{...initial,model:second})).json()
  assert.equal(waiting.model,second)
  const result = toolResult(waiting.content[0].id,'verified')
  assert.equal((await request('/v1/messages',result)).status,400)
  const completed = await (await request('/v1/messages',{...result,model:second})).json()
  assert.equal(completed.model,second)
  assert.equal(completed.content[0].text,'verified')
})

test('independent requests return Anthropic messages, stream and usage',async t=>{
  const request=await host(t,({onText,onFinish})=>{
    onText('hel'); onText('lo')
    onFinish({usage:{input_tokens:7,output_tokens:2}})
  })
  const a=await (await request()).json()
  assert.equal(a.type,'message')
  assert.deepEqual(a.content,[{type:'text',text:'hello'}])
  assert.equal(a.usage.output_tokens,2)
  assert.equal(a.stop_reason,'end_turn')
  const streamed=await request('/v1/messages?beta=true',{...initial,stream:true})
  const events=(await streamed.text()).split('\n').filter(line=>line.startsWith('data: ')).map(line=>JSON.parse(line.slice(6)))
  assert.deepEqual(events.map(e=>e.type),['message_start','content_block_start','content_block_delta','content_block_delta','content_block_stop','message_delta','message_stop'])
  assert.equal(events.at(-2).delta.stop_reason,'end_turn')
  assert.notEqual(events[0].message.id,a.id)
})

test('concurrent client tools share a turn and their results are matched atomically by ID',async t=>{
  let starts=0
  const request=await host(t,async({onTool,onText,onFinish})=>{
    starts++
    const values=await Promise.all([onTool({name:'Read',input:{path:'a'}}),onTool({name:'Read',input:{path:'b'}})])
    onText(values.map(v=>v.content).join('/')); onFinish({})
  })
  const waiting: {stop_reason: string, content: [ToolUse, ToolUse]}=await (await request()).json()
  assert.equal(waiting.stop_reason,'tool_use')
  assert.deepEqual(waiting.content.map(tool => tool.input.path),['a','b'])
  const [a,b]=waiting.content
  const result=(tool: ToolUse,content: unknown)=>({type:'tool_result',tool_use_id:tool.id,content})
  const respond=(blocks: object[])=>request('/v1/messages',{...initial,messages:[
    ...initial.messages,{role:'assistant',content:waiting.content},{role:'user',content:blocks},
  ]})
  assert.equal((await respond([result(a,'one')])).status,400)
  assert.equal((await respond([result(b,'two'),result(b,'twice')])).status,400)
  const final=await (await respond([result(b,'two'),result(a,'one')])).json()
  assert.equal(final.content[0].text,'one/two')
  assert.equal((await respond([result(a,'one'),result(b,'two')])).status,400)
  assert.equal(starts,1)
})

test('a local approval can wait longer than the model idle timeout',async t=>{
  const request=await host(t,async({onTool,onText,onFinish})=>{
    const result=await onTool({name:'Edit',input:{}})
    assert.ok(typeof result.content === 'string')
    onText(result.content); onFinish({})
  },{idleTimeoutMs:50,toolTimeoutMs:5_000})
  const first=await (await request()).json()
  await new Promise(done=>setTimeout(done,120))
  const final=await (await request('/v1/messages',toolResult(first.content[0].id,'approved'))).json()
  assert.equal(final.content?.[0]?.text,'approved')
})

test('streamed tool_use has complete input deltas and stops once',async t=>{
  const request=await host(t,async({onTool,onFinish})=>{
    await onTool({name:'Read',input:{path:'local.txt'}}); onFinish({})
  })
  const response=await request('/v1/messages',{...initial,stream:true})
  const events=(await response.text()).split('\n').filter(l=>l.startsWith('data: ')).map(l=>JSON.parse(l.slice(6)))
  const tool=events.find(e=>e.content_block?.type==='tool_use').content_block
  assert.equal(tool.name,'Read')
  assert.deepEqual(JSON.parse(events.find(e=>e.delta?.type==='input_json_delta').delta.partial_json),{path:'local.txt'})
  assert.equal(events.at(-2).delta.stop_reason,'tool_use')
  assert.equal((await (await request('/v1/messages',toolResult(tool.id,'ok'))).json()).stop_reason,'end_turn')
})

test('expired tools and invalid inputs fail closed without echoing prompt or credentials',async t=>{
  const {promise: closed, resolve: ended} = Promise.withResolvers<void>()
  const request=await host(t,async({onTool,signal})=>{
    signal!.addEventListener('abort', () => ended(),{once:true})
    await onTool({name:'Read',input:{}})
  },{toolTimeoutMs:40,maxBodyBytes:1024})
  const a=await (await request()).json()
  await closed
  assert.equal((await request('/v1/messages',toolResult(a.content[0].id,'foo'))).status,400)
  const tooBig=await request('/v1/messages',{...initial,messages:[{role:'user',content:'private-content'.repeat(140)}]})
  assert.equal(tooBig.status,413)
  assert.doesNotMatch(await tooBig.text(),/private-content|sample-gateway/)
  assert.equal((await request('/v1/messages',{...initial,model:'other'})).status,404)
})

test('stream failures after partial output send an Anthropic error without subprocess details',async t=>{
  const request=await host(t,({onText,onError})=>{
    onText('first'); onError(new Error('private-token-value'))
  })
  const res=await request('/v1/messages',{...initial,stream:true})
  assert.equal(res.status,200)
  const body=await res.text()
  assert.match(body,/event: error\n/)
  assert.doesNotMatch(body,/private-token-value|event: message_stop/)
})

test('overload rejects an independent run while awaiting a tool, but its result can continue',async t=>{
  const request=await host(t,async({onTool,onFinish})=>{
    await onTool({name:'Read',input:{}}); onFinish({})
  },{maxRuns:1})
  const waiting=await (await request()).json()
  assert.equal((await request()).status,529)
  const resumed=await (await request('/v1/messages',toolResult(waiting.content[0].id,'ok'))).json()
  assert.equal(resumed.stop_reason,'end_turn')
})

test('stream reader disconnect interrupts its Claude process',async t=>{
  const {promise: closed, resolve: aborted} = Promise.withResolvers<void>()
  const request=await host(t,({onText,signal})=>{
    signal!.addEventListener('abort', () => aborted(),{once:true}); onText('in progress')
  })
  const res=await request('/v1/messages',{...initial,stream:true})
  await res.body!.cancel()
  await closed
})

test('a malformed result never consumes a waiting tool',async t=>{
  const request=await host(t,async({onTool,onFinish})=>{
    await onTool({name:'Read',input:{}}); onFinish({})
  })
  const waiting=await (await request()).json()
  const result=toolResult(waiting.content[0].id,'ok')
  const invalid=toolResult(waiting.content[0].id,[{type:'unknown_block'}])
  assert.equal((await request('/v1/messages',invalid)).status,400)
  assert.equal((await request('/v1/messages',result)).status,200)
})

test('a tool can return a supported inline image to the same Claude process',async t=>{
  const blocks=[{type:'image',source:{type:'base64',media_type:'image/png',data:'aGVsbG8='}}]
  let received: ToolReply | undefined
  const request=await host(t,async({onTool,onFinish})=>{
    received=await onTool({name:'Read',input:{}}); onFinish({})
  })
  const waiting=await (await request()).json()
  const res=await request('/v1/messages',toolResult(waiting.content[0].id,blocks))
  assert.equal(res.status,200)
  assert.deepEqual(received!.content,blocks)
})

test('terminal reasons survive both Messages formats and unknown reasons do not leak',async t=>{
  let nativeReason: string
  const request=await host(t,({onFinish})=>onFinish({stopReason:nativeReason}))
  for (const reason of ['end_turn','max_tokens','refusal','model_context_window_exceeded']) {
    nativeReason=reason
    assert.equal((await (await request()).json()).stop_reason,reason)
    const stream=await request('/v1/messages',{...initial,stream:true})
    const events=(await stream.text()).split('\n').filter(line=>line.startsWith('data: ')).map(line=>JSON.parse(line.slice(6)))
    assert.equal(events.find(e=>e.type==='message_delta').delta.stop_reason,reason)
  }
  for (const reason of ['tool_use','private-unsupported-reason']) {
    nativeReason=reason
    const response=await request()
    assert.equal(response.status,502)
    assert.doesNotMatch(await response.text(),/private-unsupported-reason/)
  }
})

test('closing a desktop relay releases only the pending approvals owned by its client',async t=>{
  const {openClaudeGatewayRelay}=await import('../desktop/adapters/claude-gateway-relay.mts')
  let active=0
  const server=createGateway({key,model,startRun:async({onTool,onFinish,signal})=>{
    active++
    signal!.addEventListener('abort',()=>active--,{once:true})
    onTool({name:'Edit',input:{}}).then(()=>onFinish({}),()=>{})
    return {close(){}}
  }})
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(()=>{server.closeAllConnections();server.close()})
  const url='http://127.0.0.1:'+(server.address()! as import('node:net').AddressInfo).port
  const a=await openClaudeGatewayRelay({url,key},model)
  const b=await openClaudeGatewayRelay({url,key},model)
  t.after(()=>Promise.all([a.close(),b.close()]))
  const send=async(relay: typeof a, body: object)=>fetch(relay.url+'/v1/messages',{method:'POST',headers:{'x-api-key':relay.token},body:JSON.stringify(body)})
  const first=await (await send(a,initial)).json()
  const second=await (await send(b,initial)).json()
  assert.equal(active,2)
  assert.equal((await send(b,toolResult(first.content[0].id,'wrong client'))).status,400)
  await a.close()
  assert.equal(active,1)
  assert.equal((await send(b,toolResult(second.content[0].id,'own approval'))).status,200)
  assert.equal(active,0)
})

test('user text alongside a tool result continues once with separate user and tool content',async t=>{
  const bodies: MessagesRequest[]=[]
  const request=await host(t,async({body,onTool,onText,onFinish})=>{
    bodies.push(body)
    if (bodies.length===1) await onTool({name:'Read',input:{}})
    else { onText('continued'); onFinish({}) }
  })
  const waiting=await (await request()).json()
  const answer=toolResult(waiting.content[0].id,'Contents from Mac',{type:'text',text:'Also describe the result'})
  const response=await request('/v1/messages',answer)
  assert.equal(response.status,200)
  assert.equal((await response.json()).content[0].text,'continued')
  assert.deepEqual(bodies[1]!.messages.at(-2)!.content,[answer.messages.at(-1)!.content[0]])
  assert.deepEqual(bodies[1]!.messages.at(-1)!.content,[{type:'text',text:'Also describe the result'}])
  assert.equal((await request('/v1/messages',answer)).status,400)
})

test('active upstream thinking keeps the model alive before the first answer token',async t=>{
  const request=await host(t,async({onActivity,onText,onFinish})=>{
    for(let n=0;n<4;n++) {
      await new Promise(done=>setTimeout(done,30))
      onActivity!()
    }
    onText('after thinking'); onFinish({})
  },{idleTimeoutMs:90})
  const response=await request()
  assert.equal(response.status,200)
  assert.equal((await response.json()).content[0].text,'after thinking')
})
