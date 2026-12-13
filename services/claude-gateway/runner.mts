import { randomUUID } from 'node:crypto'
import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

import {
  isInlineImage, isInlinePdf, record, usageKeys, type ClaudeStreamFrame, type InputBlock,
  type McpRequest, type MessagesRequest, type RunHandle, type RunOptions, type ThinkingBlock,
  type ToolDefinition, type ToolResult, type ToolUse, type Usage,
} from './protocol.mts'
export { isInlinePdf } from './protocol.mts'

const helper = fileURLToPath(new URL(import.meta.url.endsWith('.mts') ? './helper.mts' : './helper.mjs', import.meta.url))
// Match Claude Code's built-in read-only tools. Other client tools keep MCP's
// default serialization, including Bash, edits and plugin-defined tools.
const readOnlyTools = new Set(['Read','Glob','Grep'])
const toolName = /^[a-zA-Z0-9_-]{1,128}$/
const acceptedFields = new Set(['model','stream','system','messages','tools','tool_choice','metadata',
  'max_tokens','thinking','context_management','output_config','cache_control','temperature','stop_sequences'])

function invalid(message: string): never {
  throw Object.assign(new Error(message), {code: 'INVALID_REQUEST', publicMessage: message})
}

function inputBlock(block: unknown): InputBlock {
  if (isInlinePdf(block)) return {type:'document',source:{type:'base64',media_type:'application/pdf',data:block.source.data}}
  if (record(block) && block.type === 'text' && typeof block.text === 'string') return {type:'text',text:block.text}
  if (isInlineImage(block))
    return {type:'image',source:{type:'base64',media_type:block.source.media_type,data:block.source.data}}
  invalid('该网关目前只接受文本、内嵌图片或 PDF 作为本轮输入。')
}

export function prepareClaudeRequest(body: MessagesRequest) {
  if (!record(body) || Object.keys(body).some(key => !acceptedFields.has(key)))
    invalid('该请求包含网关无法转交的模型参数。')
  if (typeof body.model !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.:[\]-]{0,127}$/.test(body.model))
    invalid('Claude 模型名无效。')
  if (!Number.isSafeInteger(body.max_tokens) || body.max_tokens < 1) invalid('max_tokens 无效。')
  if ((body.temperature !== undefined && body.temperature !== 1) ||
      (body.stop_sequences !== undefined && (!Array.isArray(body.stop_sequences) || body.stop_sequences.length)))
    invalid('该网关不支持自定义采样或停止序列。')
  if (body.context_management !== undefined) {
    if (!record(body.context_management)) invalid('该网关不支持指定的上下文裁剪策略。')
    const edits = body.context_management.edits
    if (!Array.isArray(edits) || edits.some((edit: unknown) => !record(edit) || edit.type !== 'clear_thinking_20251015' || edit.keep !== 'all') ||
      Object.keys(body.context_management).some(key => key !== 'edits')) invalid('该网关不支持指定的上下文裁剪策略。')
  }
  const output = body.output_config ?? {}
  if (!record(output) || Object.keys(output).some(key => !['effort','format'].includes(key)) ||
    (output.effort !== undefined && (typeof output.effort !== 'string' || !['low','medium','high','xhigh','max'].includes(output.effort))))
    invalid('该网关不支持指定的输出格式或推理强度。')
  const format = output.format
  if (format !== undefined && (!record(format) || format.type !== 'json_schema' ||
      !record(format.schema) || Object.keys(format).some(key => !['type','schema'].includes(key))))
    invalid('网关需要有效的 JSON Schema 输出格式。')
  const thinking = body.thinking
  if (thinking !== undefined && (!record(thinking) || typeof thinking.type !== 'string' || !['adaptive','disabled','enabled'].includes(thinking.type) ||
      (thinking.display !== undefined && (thinking.type === 'disabled' || typeof thinking.display !== 'string' || !['omitted','summarized'].includes(thinking.display))) ||
      Object.keys(thinking).some(key => !['type','display','budget_tokens'].includes(key)) ||
      (thinking.type === 'enabled' && !(typeof thinking.budget_tokens === 'number' && Number.isSafeInteger(thinking.budget_tokens) && thinking.budget_tokens > 0))))
    invalid('该网关不支持指定的思考模式或展示方式。')
  const choice = body.tool_choice
  if (choice !== undefined && (!record(choice) || typeof choice.type !== 'string' || !['auto','none'].includes(choice.type) ||
      choice.disable_parallel_tool_use === true || Object.keys(choice).some(key => !['type','disable_parallel_tool_use'].includes(key))))
    invalid('该网关只支持自动选择工具或禁用工具。')
  const declared = new Map<string, ToolDefinition>()
  const tools = body.tools ?? []
  if (!Array.isArray(tools)) invalid('工具列表无效。')
  for (const tool of tools) {
    if (!record(tool) || typeof tool.name !== 'string' || !toolName.test(tool.name) || declared.has(tool.name) ||
      (tool.type !== undefined && tool.type !== 'custom') || !record(tool.input_schema) ||
      (tool.description !== undefined && typeof tool.description !== 'string') ||
      (tool.allowed_callers && (!Array.isArray(tool.allowed_callers) || tool.allowed_callers.some((c: unknown) => c !== 'direct'))))
      invalid('该请求包含不支持的工具类型、重复名称或无效的输入定义。')
    declared.set(tool.name,{name:tool.name,description:tool.description || '',inputSchema:tool.input_schema,
      ...(readOnlyTools.has(tool.name) && {annotations:{readOnlyHint:true}})})
  }
  if (choice?.type === 'none') declared.clear()
  let system = body.system ?? ''
  if (Array.isArray(system)) system = system.map((block: unknown) => {
    if (!record(block) || block.type !== 'text' || typeof block.text !== 'string') invalid('不支持的系统提示格式。')
    return block.text
  }).join('\n\n')
  if (typeof system !== 'string') invalid('不支持的系统提示格式。')
  const messages = body.messages
  const current = Array.isArray(messages) ? messages.at(-1) : undefined
  if (current?.role !== 'user' ||
      messages.some(m => !['user','assistant'].includes(m?.role) || !(Array.isArray(m.content) || typeof m.content === 'string')))
    invalid('对话记录无效。')
  const last = current.content
  const content: InputBlock[] = typeof last === 'string' ? [{type:'text',text:last}] : last.map(inputBlock)
  const history = messages.slice(0,-1).map(message => {
    const blocks = typeof message.content === 'string' ? [{type:'text',text:message.content}] : message.content
    return {role:message.role,content:blocks.map(block => historyBlock(message.role,block))}
  })
  return {system,content,history,declared,effort:output.effort,format,thinking}
}

const clientToolPrefix = 'mcp__boteam_client__'

function historyBlock(role: string, block: unknown): InputBlock | ThinkingBlock | ToolUse | ToolResult {
  if (!record(block)) invalid('历史记录包含不支持的内容类型。')
  if (block?.type === 'text' || (role === 'user' && (block?.type === 'image' || isInlinePdf(block)))) return inputBlock(block)
  if (role === 'assistant') {
    if (block?.type === 'tool_use' && typeof block.id === 'string' && typeof block.name === 'string' &&
        toolName.test(block.name) && record(block.input))
      return {type:'tool_use',id:block.id,name:clientToolPrefix+block.name,input:block.input}
    if (block?.type === 'thinking' && typeof block.thinking === 'string' && typeof block.signature === 'string')
      return {type:'thinking',thinking:block.thinking,signature:block.signature}
    if (block?.type === 'redacted_thinking' && typeof block.data === 'string')
      return {type:'redacted_thinking',data:block.data}
  }
  if (role === 'user' && block?.type === 'tool_result' && typeof block.tool_use_id === 'string') {
    const value = block.content ?? ''
    if (typeof value !== 'string' && !Array.isArray(value)) invalid('历史工具结果的内容无效。')
    return {type:'tool_result',tool_use_id:block.tool_use_id,content:typeof value === 'string' ? value : value.map(inputBlock),
      ...(block.is_error === true && {is_error:true})}
  }
  invalid('历史记录包含不支持的内容类型。')
}

// Resume the history supplied by this caller in a fresh, private transcript.
// Claude assigns the original roles and pairs tool_use/tool_result by ID.
// Nothing is added to the service user's persistent conversation library.
async function writeHistory(folder: string, history: ReturnType<typeof prepareClaudeRequest>['history'], model: string) {
  const sessionId = randomUUID()
  const file = path.join(folder,sessionId+'.jsonl')
  let parentUuid: string | null = null
  const lines = history.map(({role,content}) => {
    const uuid = randomUUID()
    const message = role === 'user' ? {role,content} : {role,content,type:'message',id:'msg_'+randomUUID(),
      model,stop_reason:content.some(block=>block.type === 'tool_use') ? 'tool_use' : 'end_turn',stop_sequence:null,
      usage:{input_tokens:0,output_tokens:0}}
    const entry = {type:role,message,uuid,parentUuid,sessionId,isSidechain:false,timestamp:new Date().toISOString()}
    parentUuid = uuid
    return JSON.stringify(entry)
  })
  await writeFile(file,lines.join('\n')+'\n',{mode:0o600})
  return file
}

// The only executable named in the MCP configuration is the bundled stdio transport.
// Its socket lives in a mode-0700 per-run directory, with no TCP listener or shared token.
function attachMcp(socket: Socket, tools: Map<string, ToolDefinition>, onTool: RunOptions['onTool'], fail: (error: Error) => void) {
  const lines = createInterface({input:socket,crlfDelay:Infinity})
  let activeCalls = 0
  function disconnect() {
    lines.close()
    socket.destroy()
  }
  lines.on('error', disconnect)
  socket.on('error', disconnect)
  socket.once('close', () => {
    if (activeCalls) fail(new Error('服务端 Claude 的工具连接在返回结果前断开。'))
  })
  const send = (frame: object) => {
    if (!socket.destroyed && !socket.writableEnded) socket.write(JSON.stringify({jsonrpc:'2.0',...frame}) + '\n')
  }
  lines.on('line', async line => {
    let id: McpRequest['id'] = null
    try {
      const msg: McpRequest = JSON.parse(line)
      if (msg.jsonrpc !== '2.0' || msg.id === undefined) return
      id = msg.id
      let result: object
      if (msg.method === 'initialize') {
        const offered = msg.params?.protocolVersion
        const protocolVersion = ['2024-11-05','2025-03-26','2025-06-18','2025-11-25'].includes(offered ?? '') ? offered : '2025-11-25'
        result = {protocolVersion,capabilities:{tools:{}},serverInfo:{name:'boteam-client',version:'1'}}
      } else if (msg.method === 'ping') result = {}
      else if (msg.method === 'tools/list') result = {tools:[...tools.values()]}
      else if (msg.method === 'tools/call') {
        const {name, arguments:input = {}} = msg.params || {}
        if (!name || !tools.has(name) || !record(input)) {
          send({id,error:{code:-32602,message:'Unknown tool or invalid arguments'}})
          return
        }
        activeCalls++
        let reply: Awaited<ReturnType<typeof onTool>>
        try {
          reply = await onTool({name,input})
        } finally {
          activeCalls--
        }
        const blocks: InputBlock[] = typeof reply?.content === 'string' ? [{type:'text',text:reply.content}] : reply?.content
        if (!Array.isArray(blocks)) throw new Error()
        const content = blocks.map(block => {
          if (block?.type === 'text' && typeof block.text === 'string') return {type:'text',text:block.text}
          if (block?.type === 'image' && block.source?.type === 'base64')
            return {type:'image',mimeType:block.source.media_type,data:block.source.data}
          throw new Error()
        })
        result = {content,isError:reply?.is_error === true}
      } else {
        send({id,error:{code:-32601,message:'Method not found'}})
        return
      }
      send({id,result})
    } catch {
      send({id,error:{code:-32603,message:'Client tool call failed or returned unsupported content'}})
    }
  })
}

// Never inherit a local gateway endpoint or key into the upstream process. Claude
// loads its own existing server-side account from HOME / CLAUDE_CONFIG_DIR.
export function upstreamEnv(env: NodeJS.ProcessEnv) {
  const out = {...env}
  for (const key of Object.keys(out)) {
    if (/^(?:ANTHROPIC_(?:AUTH|API_KEY|BASE_URL|CUSTOM_HEADERS|PROFILE|FOUNDRY|BEDROCK|VERTEX)|CLAUDE_CODE_(?:USE_|BASE_URL|HOST_|SESSION_ACCESS|API_KEY)|BOTEAM_(?:CLAUDE_)?GATEWAY|MAGPIE_|CLAUDECODE$)/i.test(key)) delete out[key]
  }
  return out
}

export async function startClaudeRun({body,bin = 'claude',cwd,env = process.env,toolTimeoutMs,signal,onTool,onText,onThinking,onActivity,onFinish,onError}: RunOptions): Promise<RunHandle> {
  const req = prepareClaudeRequest(body)
  signal?.throwIfAborted()
  const folder = await mkdtemp(path.join(tmpdir(),'bt-c-'))
  const workDir = cwd || folder
  const socketName = path.join(folder,'mcp.sock')
  const sockets = new Set<Socket>()
  let child: ChildProcess | undefined, childClosed = Promise.resolve(), closed = false, cleanup: Promise<void> | undefined
  const server = createServer(socket => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
    attachMcp(socket,req.declared,onTool,fail)
  })
  function close() {
    if (closed) return cleanup
    closed = true
    signal?.removeEventListener('abort',close)
    if (child?.pid) {
      try { process.kill(-child.pid,'SIGKILL') } catch { child.kill('SIGKILL') }
    }
    const listenerClosed = server.listening ? new Promise<void>(resolve => { server.close(() => resolve()) }) : Promise.resolve()
    for (const socket of sockets) socket.destroy()
    cleanup = Promise.all([childClosed, listenerClosed])
      .then(() => rm(folder,{recursive:true,force:true,maxRetries:2}))
      .catch(()=>{})
    return cleanup
  }
  function fail(error: Error) {
    if (closed) return
    close()
    onError(error)
  }
  try {
    server.listen(socketName)
    await once(server,'listening')
    const config = {mcpServers:{boteam_client:{command:process.execPath,args:[helper,socketName]}}}
    const systemFile = path.join(folder,'system.txt')
    const instruction = 'Project paths and tools refer to the calling client. Use only its advertised MCP tools. When you need a tool, make a real tool call.'
    await writeFile(systemFile,[req.system,instruction].filter(Boolean).join('\n\n'),{mode:0o600})
    const settings = {disableAllHooks:true,autoMemoryEnabled:false}
    let settingsArg = JSON.stringify(settings)
    if (req.format) {
      // A schema can exceed the operating system's argv size limit. Claude Code
      // reads this private settings file before making its upstream model call.
      const extra = {output_config:{format:req.format,...(req.effort && {effort:req.effort})},
        ...(req.thinking && {thinking:req.thinking})}
      settingsArg = path.join(folder,'settings.json')
      await writeFile(settingsArg,JSON.stringify({...settings,env:{CLAUDE_CODE_EXTRA_BODY:JSON.stringify(extra)}}),{mode:0o600})
    }
    const args = ['-p','--verbose','--input-format','stream-json','--output-format','stream-json','--include-partial-messages',
      '--model',body.model,'--tools','','--strict-mcp-config','--mcp-config',JSON.stringify(config),
      '--allowedTools','mcp__boteam_client__*','--permission-mode','dontAsk','--disable-slash-commands',
      '--setting-sources','','--settings',settingsArg,
      '--no-session-persistence','--system-prompt-file',systemFile]
    if (req.history.length) args.push('--resume',await writeHistory(folder,req.history,body.model))
    if (req.effort) args.push('--effort',req.effort)
    const childEnv = upstreamEnv(env)
    if (toolTimeoutMs) {
      childEnv.MCP_TOOL_TIMEOUT = String(toolTimeoutMs)
      childEnv.CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT = String(toolTimeoutMs)
    }
    childEnv.CLAUDE_CODE_MAX_OUTPUT_TOKENS = String(body.max_tokens)
    childEnv.CLAUDE_CODE_THINKING_DISPLAY_UPDATES = '0'
    if (req.thinking && !req.format) childEnv.CLAUDE_CODE_EXTRA_BODY = JSON.stringify({thinking:req.thinking})
    if (req.thinking?.type === 'disabled') childEnv.MAX_THINKING_TOKENS = '0'
    if (req.thinking?.type === 'enabled') childEnv.MAX_THINKING_TOKENS = String(req.thinking.budget_tokens)
    signal?.throwIfAborted()
    const processHandle = spawn(bin,args,{cwd:workDir,env:childEnv,detached:true,stdio:['pipe','pipe','ignore']})
    child = processHandle
    childClosed = new Promise<void>(resolve => { processHandle.once('close',() => resolve()) })
    processHandle.stdin.on('error',()=>{})
    await once(child,'spawn')
    signal?.addEventListener('abort',close,{once:true})
    signal?.throwIfAborted()
    child.once('error',()=>fail(new Error('服务端 Claude 运行失败。')))
    child.once('close',()=>fail(new Error('服务端 Claude 在返回结果前退出。')))
    const frames = createInterface({input:processHandle.stdout,crlfDelay:Infinity})
    let partial = false, sentText = false
    let messageStopReason: string | undefined
    frames.on('line', line => {
      if (closed) return
      try {
        const msg: ClaudeStreamFrame = JSON.parse(line)
        if (msg.type === 'stream_event' && msg.event?.delta?.type !== 'text_delta') onActivity?.()
        // Some CLI versions put the stop reason on the last API message only.
        // Native MCP rounds start new messages; their reasons don't end this run.
        if (!msg.parent_tool_use_id) {
          if (msg.type === 'stream_event' && msg.event?.type === 'message_start') messageStopReason = undefined
          if (msg.type === 'stream_event' && msg.event?.type === 'message_delta' && msg.event.delta?.stop_reason != null)
            messageStopReason = msg.event.delta.stop_reason
          if (msg.type === 'assistant' && msg.message?.stop_reason != null) messageStopReason = msg.message.stop_reason
        }
        if (msg.type === 'stream_event' && msg.event?.type === 'message_start') partial = false
        if (msg.type === 'stream_event' && msg.event?.delta?.type === 'text_delta' && msg.event.delta.text) {
          onText(msg.event.delta.text)
          partial = sentText = true
        }
        if (msg.type === 'assistant') {
          for (const block of msg.message?.content || []) {
            if (block.type === 'thinking' || block.type === 'redacted_thinking') {
              const thought = historyBlock('assistant',block)
              if (thought.type === 'thinking' || thought.type === 'redacted_thinking') onThinking?.(thought)
            }
            if (!partial && block.type === 'text' && block.text) { onText(block.text); sentText = true }
          }
          partial = false
        }
        if (msg.type === 'result') {
          if (msg.is_error || msg.subtype !== 'success') {
            fail(new Error('服务端 Claude 未完成本轮，请检查订阅、模型及可用额度。'))
            return
          }
          if (!sentText && typeof msg.result === 'string' && msg.result) onText(msg.result)
          const usage: Usage = {}
          for (const key of usageKeys) {
            const count = msg.usage?.[key]
            if (typeof count === 'number' && Number.isSafeInteger(count) && count >= 0) usage[key] = count
          }
          close()
          onFinish({usage,stopReason:msg.stop_reason ?? messageStopReason})
        }
      } catch {
        fail(new Error('服务端 Claude 返回了无法识别的事件。'))
      }
    })
    processHandle.stdin.write(JSON.stringify({type:'user',message:{role:'user',content:req.content},parent_tool_use_id:null})+'\n')
    return {close}
  } catch (err) {
    await close()
    if (signal?.aborted) signal.throwIfAborted()
    throw new Error('无法启动服务端 Claude 运行器。',{cause:err})
  }
}
