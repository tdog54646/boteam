// Opt-in test server: real upstream Claude Code calling a deterministic loopback
// model. The authenticated service uses services/claude-gateway/launch.mts.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createGateway } from '../../services/claude-gateway/server.mts'
import { gatewayConfig } from '../../services/claude-gateway/launch.mts'
import type { InputBlock, OutputBlock, ToolCall, ToolResult, ToolUse } from '../../services/claude-gateway/protocol.mts'

type ModelResponse = OutputBlock | ToolUse
type Content = string | (InputBlock | ModelResponse | ToolResult)[]
export interface ModelRequest {
  messages: { role: string; content: Content }[]
  tools: { name: string }[]
  model?: string
  stream?: boolean
  thinking?: unknown
  output_config?: {
    effort?: string
    format?: { type?: string; schema?: { properties?: { title?: unknown } } }
  }
}
interface Options {
  key: string
  model?: string
  models?: string[]
  bin: string
  port?: number
  respond?: (body: ModelRequest) => ModelResponse | ModelResponse[]
}

const prefix = 'mcp__boteam_client__'
const toolNames = ['Bash','Edit','Read']
const contentText = (content: Content) => typeof content === 'string' ? content
  : content.map(block => block.type === 'text' ? block.text : '').join('\n')

export function* smokeSteps(prompt: string): Generator<ToolCall, string, string> {
  const file_path = prompt.match(/SMOKE_TARGET=(\/[^\r\n]*?\/task\.txt)/)?.[1]
  assert.ok(file_path,'Smoke user message must name its target')
  const read = yield {name:'Read',input:{file_path}}
  const old_string = read.match(/\bbefore-[0-9a-f]{32}\b/)?.[0]
  assert.ok(old_string,'Client Read must return the random file contents')
  yield {name:'Edit',input:{file_path,old_string,new_string:old_string.replace('before-','after-')}}
  const bash = yield {name:'Bash',input:{command:'node verify.mjs',description:'Run the local smoke verifier'}}
  assert.match(bash,/SMOKE_CHECK_OK/)
  return 'SMOKE_CHECK_OK'
}

export function nextBlock(body: ModelRequest): ModelResponse {
  const prompt = body.messages.map(m => contentText(m.content)).join('\n')
  // Reply only from the evidence that reached the server-side model. Each
  // marker is generated in the disposable desktop profile on the other host.
  const users = body.messages.filter(message=>message.role==='user').map(message=>contentText(message.content)).join('\n')
  const stage = [...users.matchAll(/LINE_CHECK_(PERSONAL|PLUGIN|TERMINAL|RETURN)\b/g)].at(-1)?.[1]
  if (body.output_config?.format?.schema?.properties?.title)
    return {type:'text',text:JSON.stringify({title:'Local project verification'})}
  if (stage) {
    const read = (label: string) => users.match(new RegExp(label+'=([a-f0-9]{32})\\b'))?.[1]
    const digest = (...values: string[]) => createHash('sha256').update(values.join('/')).digest('hex').slice(0,16)
    const note = read('LINE_CHAT_NOTE'), terminal = read('LINE_TERMINAL_NOTE')
    if (stage === 'PERSONAL' || stage === 'PLUGIN') {
      const skill = read('LINE_'+stage+'_SKILL')
      return {type:'text',text:skill ? stage+'-'+digest(skill) : 'Missing skill instructions'}
    }
    if (!note || !terminal) return {type:'text',text:'Missing conversation history'}
    if (stage==='RETURN') {
      const reply='TERMINAL-'+digest('TERMINAL',note,terminal)
      const sawReply=body.messages.some(message=>message.role==='assistant' && contentText(message.content).includes(reply))
      if (!sawReply) return {type:'text',text:'Missing terminal assistant reply'}
    }
    return {type:'text',text:stage+'-'+digest(stage,note,terminal)}
  }
  const selected = prompt.match(/DESKTOP_SMOKE_MODEL=([\w.-]+)/)?.[1]
  const names = body.tools.map(t => t.name).sort()
  const effort = prompt.match(/DESKTOP_SMOKE_EFFORT=([a-z]+)/)?.[1]
  if (effort) assert.equal(body.output_config?.effort,effort,'Wrong effort reached upstream Claude Code')
  if (selected) {
    assert.equal(body.model,selected,'Wrong model reached upstream Claude Code')
    assert.ok(names.every(name => name.startsWith(prefix)), 'Server exposed its own tools')
    for (const name of toolNames) assert.ok(names.includes(prefix+name),'Missing client tool '+name)
  } else {
    assert.deepEqual(names,toolNames.map(name => prefix+name))
  }
  const blocks = body.messages.flatMap(m => Array.isArray(m.content) ? m.content : [])
  const steps = smokeSteps(prompt)
  let next = steps.next()
  for (const use of blocks.filter(b => b.type === 'tool_use')) {
    assert.ok(!next.done)
    assert.equal(use.name,prefix+next.value.name)
    const result = blocks.find((b): b is ToolResult => b.type === 'tool_result' && b.tool_use_id === use.id)
    assert.ok(result && !result.is_error && result.content !== undefined, 'Missing successful client result for '+use.name)
    next = steps.next(contentText(result.content))
  }
  if (next.done) return {type:'text',text:next.value}
  const {name,input} = next.value
  return {type:'tool_use',id:'toolu_bt_native_'+name.toLowerCase(),name:prefix+name,input}
}

function reply(res: ServerResponse, body: ModelRequest, response: ModelResponse | ModelResponse[]) {
  const blocks = Array.isArray(response) ? response : [response]
  const final = !blocks.some(block=>block.type === 'tool_use')
  const message = {id:'msg_bt_'+body.messages.length,type:'message',role:'assistant',model:body.model,
    content:[],stop_reason:null,stop_sequence:null,usage:{input_tokens:10,output_tokens:1}}
  const delta = {stop_reason:final?'end_turn':'tool_use',stop_sequence:null}
  if (!body.stream) return void res.writeHead(200,{'Content-Type':'application/json'})
    .end(JSON.stringify({...message,...delta,content:blocks}))
  res.writeHead(200,{'Content-Type':'text/event-stream'})
  const event = (type: string, data: object) => res.write('event: '+type+'\ndata: '+JSON.stringify({type,...data})+'\n\n')
  event('message_start',{message})
  for (const [index,block] of blocks.entries()) {
    if (block.type === 'thinking') {
      event('content_block_start',{index,content_block:{type:'thinking',thinking:'',signature:''}})
      event('content_block_delta',{index,delta:{type:'thinking_delta',thinking:block.thinking}})
      event('content_block_delta',{index,delta:{type:'signature_delta',signature:block.signature}})
    } else if (block.type === 'redacted_thinking') {
      event('content_block_start',{index,content_block:block})
    } else {
      const text = block.type === 'text'
      event('content_block_start',{index,content_block:text ? {type:'text',text:''} : {...block,input:{}}})
      event('content_block_delta',{index,delta:text ? {type:'text_delta',text:block.text}
        : {type:'input_json_delta',partial_json:JSON.stringify(block.input)}})
    }
    event('content_block_stop',{index})
  }
  event('message_delta',{delta,usage:{output_tokens:3}})
  event('message_stop',{})
  res.end()
}

async function listen(server: Server, port: number) {
  server.listen(port,'127.0.0.1')
  await once(server,'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  return 'http://127.0.0.1:'+address.port
}

function close(server?: Server) {
  if (!server?.listening) return
  return new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections() })
}

export async function startDualNative({key,model,models,bin,port=0,respond=nextBlock}: Options) {
  const cwd = await mkdtemp(join(tmpdir(),'bt-native-model-'))
  const fixture = createServer(async (req,res) => {
    if (req.method !== 'POST' || req.url?.split('?')[0] !== '/v1/messages') return void res.writeHead(404).end()
    try {
      let raw = ''
      for await (const chunk of req) raw += chunk
      const body: ModelRequest = JSON.parse(raw)
      reply(res,body,respond(body))
    } catch {
      res.writeHead(400,{'Content-Type':'application/json'}).end(JSON.stringify({type:'error',
        error:{type:'invalid_request_error',message:'Unexpected tool sequence at the deterministic model'}}))
    }
  })
  let gateway: Server | undefined
  const stop = async () => {
    await Promise.all([close(gateway),close(fixture)])
    await rm(cwd,{recursive:true,force:true})
  }
  try {
    const modelUrl = await listen(fixture,0)
    const wrapper = join(cwd,'test-claude')
    await writeFile(wrapper,[
      '#!/bin/sh',
      'export ANTHROPIC_BASE_URL="$FIXTURE_MODEL_URL" ANTHROPIC_API_KEY=fixture-loopback-only',
      'exec "$FIXTURE_CLAUDE_BIN" --bare "$@"',
    ].join('\n')+'\n',{mode:0o700})
    gateway = createGateway({key,model,models,bin:wrapper,cwd,env:{
      HOME:cwd,TMPDIR:cwd,CLAUDE_CONFIG_DIR:join(cwd,'claude'),PATH:process.env.PATH,
      FIXTURE_CLAUDE_BIN:bin,FIXTURE_MODEL_URL:modelUrl,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',DISABLE_AUTOUPDATER:'1',ENABLE_CLAUDEAI_MCP_SERVERS:'0',
      NO_PROXY:'127.0.0.1,localhost',HTTP_PROXY:'http://127.0.0.1:1',HTTPS_PROXY:'http://127.0.0.1:1',
    }})
    const url = await listen(gateway,port)
    return {url,modelUrl,stop}
  } catch (error) {
    await stop()
    throw error
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] !== '--serve') throw new Error('Use --serve to start the dual-native test fixture')
  const {url,stop} = await startDualNative(gatewayConfig(process.env))
  console.log('Dual-native test fixture (deterministic model) listening on '+url)
  await new Promise(resolve => { process.once('SIGINT',resolve); process.once('SIGTERM',resolve) })
  await stop()
}
