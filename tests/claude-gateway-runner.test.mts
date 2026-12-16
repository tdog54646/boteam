import { once } from 'node:events'
import type { ModelRequest } from './fixtures/claude-gateway-model.mts'
import type { MessagesRequest, OutputBlock, RunResult, ToolCall, ToolUse, ToolResult } from '../services/claude-gateway/protocol.mts'
import { partial } from './fixtures/partial.mts'
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { startClaudeRun } from '../services/claude-gateway/runner.mts'

const base = {
  model: 'claude-sonnet-4-6', stream: true, max_tokens: 2000,
  system: [{ type: 'text', text: 'Use the Mac project.' }],
  messages: [{ role: 'user', content: 'Read guide.md' }],
  tools: [{ name: 'Read', description: 'Read a local file', input_schema: {type:'object', properties:{path:{type:'string'}}} }],
}

async function pretendClaude() {
  const { spawn } = await import('node:child_process')
  const { createInterface } = await import('node:readline')
  const args = process.argv.slice(2)
  const flag = (key: string) => args[args.indexOf(key) + 1]
  const emit = (value: unknown) => console.log(JSON.stringify(value))
  if (!args.includes('--strict-mcp-config') || !args.includes('--tools') || flag('--tools') !== '' ||
    process.env.ANTHROPIC_BASE_URL || process.env.ANTHROPIC_API_KEY || process.env.BOTEAM_CLAUDE_GATEWAY_KEY) process.exit(2)
  if (process.env.CASE === 'runaway') {
    emit({type:'stream_event',event:{type:'content_block_delta',delta:{type:'text_delta',
      text:JSON.stringify({pid:process.pid,systemFile:flag('--system-prompt-file')})}}})
    setInterval(() => {}, 1000)
    return
  }
  const input = createInterface({input:process.stdin})[Symbol.asyncIterator]()
  const {value} = await input.next()
  if (JSON.parse(value!).message.role !== 'user') process.exit(3)
  if (process.env.CASE === 'terminal') {
    emit({type:'stream_event',event:{type:'message_delta',delta:{stop_reason:'tool_use'}}})
    emit({type:'stream_event',event:{type:'message_start'}})
    if (process.env.FINAL_DELTA) emit({type:'stream_event',event:{type:'message_delta',delta:{stop_reason:process.env.FINAL_DELTA}}})
    emit({type:'result',subtype:'success',is_error:false,result:'last',stop_reason:process.env.FINAL_RESULT})
    return
  }
  const conf = JSON.parse(flag('--mcp-config')!).mcpServers.boteam_client
  if (process.env.CASE === 'drop-helper') {
    const {connect} = await import('node:net')
    const socket = connect(conf.args[1])
    socket.on('error',()=>{})
    socket.once('connect', () => {
      socket.end(JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'Read',arguments:{}}})+'\n')
    })
    setInterval(() => {}, 1000)
    return
  }
  const helper = spawn(conf.command, conf.args, {stdio:['pipe','pipe','ignore'], env:{...process.env, ...conf.env}})
  const lines = createInterface({input:helper.stdout})[Symbol.asyncIterator]()
  let id = 0
  async function rpc(method: string, params: object) {
    helper.stdin.write(JSON.stringify({jsonrpc:'2.0', id: ++id, method, params}) + '\n')
    return JSON.parse((await lines.next()).value!)
  }
  await rpc('initialize', {protocolVersion:'2025-03-26',capabilities:{},clientInfo:{name:'test',version:'1'}})
  const list = await rpc('tools/list', {})
  if (list.result.tools.map((t: {name: string})=>t.name).join(',') !== 'Read') process.exit(4)
  const unknown = await rpc('tools/call', {name:'Bash',arguments:{}})
  if (!unknown.error && !unknown.result?.isError) process.exit(5)
  const call = await rpc('tools/call', {name:'Read',arguments:{path:'guide.md'}})
  if (!call.result || call.result.content[0].text !== 'From Mac') process.exit(6)
  const text = call.result.isError ? 'denied' : 'read'
  emit({type:'stream_event',event:{type:'content_block_delta',delta:{type:'text_delta',text}}})
  emit({type:'assistant',message:{content:[{type:'text',text}]}})
  emit({type:'result',subtype:'success',is_error:false,result:text,usage:{input_tokens:123,output_tokens:3}})
  helper.stdin.end()
}

async function fixture(t: TestContext) {
  const dir = await mkdtemp(path.join(tmpdir(), 'bt-runner-test-'))
  t.after(() => rm(dir, {recursive:true,force:true}))
  const bin = path.join(dir, 'fake-claude.mjs')
  await writeFile(bin, '#!' + process.execPath + '\nawait (' + pretendClaude.toString() + ')()\n', {mode:0o700})
  return {bin, cwd:dir}
}

test('runner exposes only declared Mac tools, relays denied results and emits each text delta once', {timeout:10000}, async t => {
  const files = await fixture(t)
  const done = Promise.withResolvers<RunResult>()
  const calls: ToolCall[] = [], chunks: string[] = []
  const run = await startClaudeRun({
    ...files,body:base,env:{...process.env, ANTHROPIC_BASE_URL:'http://127.0.0.1:7',ANTHROPIC_API_KEY:'unused',BOTEAM_CLAUDE_GATEWAY_KEY:'unused'},
    onTool:async call=>{ calls.push(call); return {content:'From Mac',is_error:true} },
    onText:text=>chunks.push(text),onFinish:done.resolve,onError:done.reject,
  })
  t.after(run.close)
  const {usage} = await done.promise
  assert.ok(usage)
  assert.equal(usage.input_tokens, 123)
  assert.equal(usage.output_tokens, 3)
  assert.deepEqual(chunks,['denied'])
  assert.deepEqual(calls,[{name:'Read',input:{path:'guide.md'}}])
})

test('runner reports the final native reason without inheriting an intermediate MCP tool stop', async t => {
  const files = await fixture(t)
  for (const [fields, expected] of [
    [{FINAL_DELTA:'end_turn',FINAL_RESULT:'max_tokens'},'max_tokens'],
    [{FINAL_DELTA:'refusal'},'refusal'],
    [{},undefined],
  ] as const) {
    const done = Promise.withResolvers<RunResult>()
    const run = await startClaudeRun({...files,body:base,env:{...process.env,CASE:'terminal',...fields},
      onText(){},onTool: () => assert.fail('unexpected tool call'),onFinish:done.resolve,onError:done.reject})
    t.after(run.close)
    assert.equal((await done.promise).stopReason,expected)
  }
})

test('runner terminates its remote process when the caller aborts', {timeout:60000}, async t => {
  const { access } = await import('node:fs/promises')
  const files = await fixture(t)
  const ready = Promise.withResolvers<string>()
  const abort = new AbortController()
  const run = await startClaudeRun({...files,body:base,env:{...process.env,CASE:'runaway'},
    signal:abort.signal,onText:ready.resolve,onTool: () => assert.fail('unexpected tool call'),onError:ready.reject,onFinish(){}})
  t.after(run.close)
  const {pid,systemFile} = JSON.parse(await ready.promise)
  assert.doesNotThrow(() => process.kill(pid,0))
  await access(systemFile)
  abort.abort()
  await run.close()
  assert.throws(() => process.kill(pid,0), {code:'ESRCH'})
  await assert.rejects(access(path.dirname(systemFile)), {code:'ENOENT'})
})

test('runner reports a disconnected helper while a Mac tool is still waiting', {timeout:10000}, async t => {
  const files = await fixture(t)
  const error = Promise.withResolvers<Error>()
  const pending = Promise.withResolvers<{ content: string; }>()
  const run = await startClaudeRun({...files,body:base,env:{...process.env,CASE:'drop-helper'},
    onText(){},onTool:() => pending.promise,onError:error.resolve,onFinish(){}})
  t.after(run.close)
  assert.match((await error.promise).message, /工具连接/)
  pending.resolve({content:'late result'})
  await run.close()
})

test('unsupported features produce a request error before launching Claude', async () => {
  for (const props of [{stop_sequences:['STOP']}, {tools:[{type:'computer_20250124', name:'computer'}]},
    {tools:[{...base.tools[0],name:'Read\n'}]}, {tools:[base.tools[0],base.tools[0]],tool_choice:{type:'none'}}]) {
    await assert.rejects(startClaudeRun(partial({body:{...base,...props},bin:'/no-such-binary'})), {code:'INVALID_REQUEST'})
  }
})

// Set this only to run the installed upstream CLI against an isolated loopback model.
test('native upstream Claude Code calls the stdio helper and reads the Mac result', {
  skip: !process.env.BOTEAM_TEST_UPSTREAM_CLAUDE, timeout: 30000,
}, async t => {
  const {createServer} = await import('node:http')
  const dir = await mkdtemp(path.join(tmpdir(), 'bt-upstream-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const image = {type:'image',source:{type:'base64',media_type:'image/png',
    data:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/ehsAAAAASUVORK5CYII='}}
  const history = [
    {role:'user',content:'Read the previous image'},
    {role:'assistant',content:[{type:'tool_use',id:'toolu_past',name:'Read',input:{path:'old.png'}}]},
    {role:'user',content:[{type:'tool_result',tool_use_id:'toolu_past',content:[image]}]},
    {role:'assistant',content:[{type:'text',text:'This was the previous turn.'}]},
  ]
  const offered: string[][] = [], answered: ToolResult[] = [], requests: ModelRequest['messages'][] = []
  const model = createServer(async (req,res) => {
    if (req.method !== 'POST' || req.url!.split('?')[0] !== '/v1/messages') {
      res.writeHead(404).end()
      return
    }
    let raw = ''
    for await (const chunk of req) raw += chunk
    const request: ModelRequest = JSON.parse(raw)
    requests.push(request.messages)
    const result = request.messages.flatMap(m=>Array.isArray(m.content)?m.content:[])
      .find((b): b is ToolResult => b.type === 'tool_result' && b.tool_use_id === 'toolu_native_mac_read')
    offered.push(request.tools?.map(tool=>tool.name) || [])
    if (result) answered.push(result)
    const block = result ? {type:'text',text:'The client returned guide.md.'}
      : {type:'tool_use',id:'toolu_native_mac_read',name:'mcp__boteam_client__Read',input:{path:'guide.md'}}
    const reason = result ? 'end_turn' : 'tool_use'
    const message = {id:'msg_native_'+offered.length,type:'message',role:'assistant',model:request.model,
      content:[],stop_reason:null,stop_sequence:null,usage:{input_tokens:10,output_tokens:1}}
    if (!request.stream) {
      res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({...message,content:[block],stop_reason:reason}))
      return
    }
    res.writeHead(200,{'content-type':'text/event-stream'})
    const event = (type: string,data: object) => res.write('event: '+type+'\ndata: '+JSON.stringify({type,...data})+'\n\n')
    event('message_start',{message})
    event('content_block_start',{index:0,content_block:result?{type:'text',text:''}:{...block,input:{}}})
    event('content_block_delta',{index:0,delta:result?{type:'text_delta',text:block.text}:{type:'input_json_delta',partial_json:JSON.stringify(block.input)}})
    event('content_block_stop',{index:0})
    event('message_delta',{delta:{stop_reason:reason,stop_sequence:null},usage:{output_tokens:3}})
    event('message_stop',{})
    res.end()
  })
  model.listen(0, '127.0.0.1')
  await once(model, 'listening')
  t.after(()=>{model.closeAllConnections(); model.close()})
  const wrapper = path.join(dir,'loopback-claude')
  // Only this test's isolated binary wrapper sees the fixture address. No real account,
  // user configuration or external model is used; all other hosts use a closed proxy.
  await writeFile(wrapper,'#!/bin/sh\nexport ANTHROPIC_BASE_URL="$FIXTURE_ADDR" ANTHROPIC_API_KEY=dummy-loopback-only\nexec "$TEST_CLAUDE_BIN" --bare "$@"\n',{mode:0o700})
  const calls: ToolCall[] = [], text: string[] = [], done = Promise.withResolvers<RunResult>()
  const run = await startClaudeRun({
    body:{...base,messages:[...history,...base.messages]},bin:wrapper,cwd:dir,
    env:{HOME:dir,CLAUDE_CONFIG_DIR:path.join(dir,'claude'),PATH:process.env.PATH,
      TEST_CLAUDE_BIN:process.env.BOTEAM_TEST_UPSTREAM_CLAUDE,
      FIXTURE_ADDR:'http://127.0.0.1:'+(model.address()! as import('node:net').AddressInfo).port,CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',
      FORCE_AUTOUPDATE_CHECK:'0',DISABLE_AUTOUPDATER:'1',ENABLE_CLAUDEAI_MCP_SERVERS:'0',
      NO_PROXY:'127.0.0.1,localhost',HTTP_PROXY:'http://127.0.0.1:1',HTTPS_PROXY:'http://127.0.0.1:1'},
    onTool:async call=>{calls.push(call);return {content:'mac-file-nonce'}},
    onText:chunk=>text.push(chunk),onFinish:done.resolve,onError:done.reject,
  })
  t.after(run.close)
  await done.promise
  assert.deepEqual(calls,[{name:'Read',input:{path:'guide.md'}}])
  assert.equal(text.join(''),'The client returned guide.md.')
  const prior = requests[0]!.slice(0,-1)
  assert.deepEqual(prior.map(m=>m.role),history.map(m=>m.role))
  const call = prior[1]!.content[0], result = prior[2]!.content[0], reply = prior[3]!.content[0]
  assert.ok(typeof call === 'object' && call.type === 'tool_use')
  assert.equal(call.name,'mcp__boteam_client__Read')
  assert.equal(call.id,'toolu_past')
  assert.ok(typeof result === 'object' && result.type === 'tool_result')
  assert.equal(result.tool_use_id,'toolu_past')
  assert.ok(Array.isArray(result.content) && result.content[0]?.type === 'image')
  assert.deepEqual(result.content[0].source,image.source)
  assert.ok(typeof reply === 'object' && reply.type === 'text')
  assert.equal(reply.text,'This was the previous turn.')
  assert.deepEqual(offered[0],['mcp__boteam_client__Read'])
  assert.match(JSON.stringify(answered[0]!.content),/mac-file-nonce/)
})

test('native upstream offers a parallel Read batch and preserves real user instructions returned alongside results', {
  skip:!process.env.BOTEAM_TEST_UPSTREAM_CLAUDE,timeout:30_000,
},async t=>{
  const {startDualNative}=await import('./fixtures/claude-gateway-model.mts')
  const key='local-parallel-read-fixture'
  const requests: ModelRequest[]=[]
  const gateway=await startDualNative({key,model:base.model,bin:process.env.BOTEAM_TEST_UPSTREAM_CLAUDE!,respond:body=>{
    requests.push(body)
    if(requests.length===1) return ['one','two'].map(name=>({type:'tool_use',id:'toolu_'+name,
      name:'mcp__boteam_client__Read',input:{path:name}}))
    return {type:'text',text:'Both reads and the new instruction arrived.'}
  }})
  t.after(gateway.stop)
  const send=async (messages: MessagesRequest['messages'])=>{
    const res=await fetch(gateway.url+'/v1/messages',{method:'POST',headers:{'x-api-key':key},
      body:JSON.stringify({...base,stream:false,messages})})
    assert.equal(res.status,200)
    return res.json()
  }
  const first: { content: ToolUse[] }=await send(base.messages)
  assert.deepEqual(first.content.map(tool=>tool.input.path),['one','two'])
  const results=first.content.map(tool=>({type:'tool_result',tool_use_id:tool.id,content:'Mac: '+tool.input.path})).reverse()
  const fresh={type:'text',text:'Please compare both files'}
  const second=await send([...base.messages,{role:'assistant',content:first.content},{role:'user',content:[...results,fresh]}])
  assert.equal(second.stop_reason,'end_turn')
  assert.equal(requests.length,2)
  const turns=requests[1]!.messages
  const resultBlocks=turns.filter(turn=>turn.role==='user').flatMap(turn=>Array.isArray(turn.content) ? turn.content : [])
    .filter(block=>block.type==='tool_result')
  assert.deepEqual(resultBlocks.map(block=>[block.tool_use_id,block.content]),
    results.map(block=>[block.tool_use_id,block.content]))
  const last = turns.at(-1)!
  assert.equal(last.role,'user')
  assert.ok(Array.isArray(last.content) && last.content.some(block=>block.type === 'text' && block.text===fresh.text))
})

test('native signed thinking and redacted blocks retain their order and signatures', {
  skip:!process.env.BOTEAM_TEST_UPSTREAM_CLAUDE,timeout:30_000,
},async t=>{
  const {startDualNative}=await import('./fixtures/claude-gateway-model.mts')
  const key='local-signed-thinking-fixture'
  const thinking={type:'adaptive',display:'omitted'}
  const blocks: OutputBlock[]=[{type:'thinking',thinking:'',signature:'signed-fixture'},
    {type:'redacted_thinking',data:'encrypted-fixture'},{type:'text',text:'answer'}]
  const received: unknown[]=[]
  const gateway=await startDualNative({key,model:base.model,bin:process.env.BOTEAM_TEST_UPSTREAM_CLAUDE!,respond:body=>{
    received.push(body.thinking)
    return blocks
  }})
  t.after(gateway.stop)
  const send=(stream: boolean,config=thinking)=>fetch(gateway.url+'/v1/messages',{method:'POST',headers:{'x-api-key':key},
    body:JSON.stringify({...base,stream,thinking:config})})
  const first=await (await send(false)).json()
  assert.deepEqual(first.content,blocks)
  const events=(await (await send(true)).text()).split('\n').filter(line=>line.startsWith('data: ')).map(line=>JSON.parse(line.slice(6)))
  assert.deepEqual(events.filter(e=>e.type==='content_block_start').map(e=>e.content_block.type),blocks.map(b=>b.type))
  assert.equal(events.find(e=>e.delta?.type==='signature_delta').delta.signature,'signed-fixture')
  const summarized={type:'adaptive',display:'summarized'}
  assert.equal((await send(false,summarized)).status,200)
  assert.deepEqual(received,[thinking,thinking,summarized])
})
