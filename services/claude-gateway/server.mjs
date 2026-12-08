import http from 'node:http'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { isInlinePdf, prepareClaudeRequest, startClaudeRun } from './runner.mjs'
import { createUsageReader } from './usage.mjs'

const newId = prefix => prefix + randomBytes(24).toString('base64url')
const hash = text => createHash('sha256').update(text).digest()
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const terminalReasons = new Set(['end_turn','max_tokens','refusal','model_context_window_exceeded'])

class RequestError extends Error {
  constructor(status, type, message) {
    super(message)
    this.status = status
    this.type = type
  }
}
const invalid = message => new RequestError(400, 'invalid_request_error', message)
const busy = () => new RequestError(529, 'overloaded_error', 'The gateway is at capacity.')
const runnerError = error => error instanceof RequestError ? error
  : error?.code === 'INVALID_REQUEST' ? invalid(error.publicMessage || 'The Claude runner does not support this request.')
  : new RequestError(502, 'api_error', 'The Claude runner could not complete this request.')

function json(res, status, value) {
  res.writeHead(status, {'Content-Type':'application/json','Cache-Control':'no-store'})
  res.end(JSON.stringify(value))
}

const errorBody = e => ({type:'error',error:{type:e.type,message:e.message}})

function authorized(headers, expected) {
  const bearer = /^Bearer ([^\s]+)$/i.exec(headers.authorization || '')?.[1]
  const apiKey = headers['x-api-key']
  // Some clients set both. At least one must present this gateway's own key.
  return [bearer,apiKey].some(v=>typeof v === 'string' && timingSafeEqual(hash(v),expected))
}

async function readBody(req, limit) {
  const large = () => new RequestError(413,'request_too_large','Request body is too large.')
  if (Number(req.headers['content-length']) > limit) {
    req.resume()
    throw large()
  }
  const chunks = []
  let size = 0
  for await (const chunk of req.iterator({destroyOnReturn:false})) {
    size += chunk.length
    if (size > limit) { req.resume(); throw large() }
    chunks.push(chunk)
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) }
  catch { throw invalid('Expected a JSON object.') }
}

function inspectBody(body, catalog) {
  if (!object(body)) throw invalid('Expected a Messages request.')
  if (typeof body.model !== 'string') throw invalid('A model is required.')
  if (!catalog.has(body.model)) throw new RequestError(404,'not_found_error','Model is unavailable.')
  if (!Number.isSafeInteger(body.max_tokens) || body.max_tokens <= 0) throw invalid('Expected a positive max_tokens.')
  if (body.stream !== undefined && typeof body.stream !== 'boolean') throw invalid('Expected a boolean stream setting.')
  if (!Array.isArray(body.messages) || !body.messages.length || body.messages.at(-1)?.role !== 'user')
    throw invalid('A user message is required.')
  const {content} = body.messages.at(-1)
  if (typeof content === 'string') return null
  if (!Array.isArray(content) || !content.length) throw invalid('Expected message content.')
  const results = content.filter(block=>block?.type === 'tool_result')
  if (!results.length) return null
  const accompanying = content.slice(results.length)
  if (content.slice(0,results.length).some(block=>block?.type !== 'tool_result') || !accompanying.every(supportedResultBlock))
    throw invalid('Expected tool results followed by user text, inline images or PDFs.')
  const ids = new Set()
  for (const result of results) {
    if (typeof result.tool_use_id !== 'string' || ids.has(result.tool_use_id) ||
        (result.is_error !== undefined && typeof result.is_error !== 'boolean') ||
        (result.content !== undefined && typeof result.content !== 'string' && !Array.isArray(result.content)))
      throw invalid('Invalid or duplicate tool result.')
    if (Array.isArray(result.content) && !result.content.every(supportedResultBlock))
      throw invalid('Expected text, an inline image or a PDF in the tool result.')
    ids.add(result.tool_use_id)
  }
  return {results,accompanying}
}

function supportedResultBlock(block) {
  if (isInlinePdf(block)) return true
  if (block?.type === 'text') return typeof block.text === 'string'
  const source = block?.source
  return block?.type === 'image' && source?.type === 'base64' &&
    /^image\/(png|jpeg|webp|gif)$/.test(source.media_type) && typeof source.data === 'string'
}

// One downstream Messages response. A tool block closes this turn while the
// upstream Claude process waits for the next authenticated HTTP request.
class Reply {
  constructor(res, model, stream) {
    this.res = res
    this.stream = stream
    this.message = {id:newId('msg_'),type:'message',role:'assistant',model,content:[],
      stop_reason:null,stop_sequence:null,usage:{input_tokens:0,output_tokens:0}}
    this.textOpen = false
  }

  event(type, fields) {
    const {res} = this
    if (!res.headersSent) {
      res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-cache, no-store','X-Accel-Buffering':'no'})
      res.write('event: message_start\ndata: '+JSON.stringify({type:'message_start',message:this.message})+'\n\n')
    }
    res.write('event: '+type+'\ndata: '+JSON.stringify({type,...fields})+'\n\n')
  }

  text(value) {
    if (!value) return
    const content = this.message.content
    if (!this.textOpen) {
      if (this.stream) this.event('content_block_start',{index:content.length,content_block:{type:'text',text:''}})
      content.push({type:'text',text:''})
      this.textOpen = true
    }
    if (this.stream) this.event('content_block_delta',{index:content.length-1,delta:{type:'text_delta',text:value}})
    else content.at(-1).text += value
  }

  content(block) {
    if (block.type === 'text') return this.text(block.text)
    const index = this.message.content.length
    if (this.stream) {
      if (this.textOpen) this.event('content_block_stop',{index:index-1})
      if (block.type === 'thinking') {
        this.event('content_block_start',{index,content_block:{type:'thinking',thinking:'',signature:''}})
        this.event('content_block_delta',{index,delta:{type:'thinking_delta',thinking:block.thinking}})
        this.event('content_block_delta',{index,delta:{type:'signature_delta',signature:block.signature}})
      } else this.event('content_block_start',{index,content_block:block})
      this.event('content_block_stop',{index})
    }
    this.textOpen = false
    this.message.content.push(block)
  }

  finish(reason, usage, tools = []) {
    const msg = this.message
    if (this.stream && this.textOpen) this.event('content_block_stop',{index:msg.content.length-1})
    for (const tool of tools) {
      const index = msg.content.length
      if (this.stream) {
        this.event('content_block_start',{index,content_block:{...tool,input:{}}})
        this.event('content_block_delta',{index,delta:{type:'input_json_delta',partial_json:JSON.stringify(tool.input)}})
        this.event('content_block_stop',{index})
      }
      msg.content.push(tool)
    }
    if (usage) for (const key of ['input_tokens','output_tokens','cache_creation_input_tokens','cache_read_input_tokens']) {
      if (Number.isSafeInteger(usage[key]) && usage[key]>=0) msg.usage[key]=usage[key]
    }
    if (this.stream) {
      this.event('message_delta',{delta:{stop_reason:reason,stop_sequence:null},usage:{...msg.usage}})
      this.event('message_stop',{})
      this.res.end()
    } else {
      msg.stop_reason=reason
      json(this.res,200,msg)
    }
  }

  fail(e) {
    if (this.res.destroyed || this.res.writableEnded) return
    if (this.res.headersSent) {
      this.event('error',{error:errorBody(e).error})
      this.res.end()
    } else json(this.res,e.status,errorBody(e))
  }
}

class Run {
  constructor(gateway,model,relayId) {
    this.relayId = relayId
    this.gateway = gateway
    this.model = model
    this.controller = new AbortController()
    this.queue = []
    this.waiting = new Map()
    this.buffer = []
    this.size = 0
  }

  touch() {
    const delay = this.waiting.size ? this.gateway.toolTimeoutMs : this.gateway.idleTimeoutMs
    clearTimeout(this.timer)
    this.timer = setTimeout(()=>this.stop(new RequestError(504,'api_error','Claude run timed out.')),delay)
    this.timer.unref()
  }

  attach(reply) {
    this.reply = reply
    reply.res.once('close',()=>{
      if (!reply.res.writableFinished) this.stop()
    })
    this.touch()
    for (const block of this.buffer) reply.content(block)
    this.buffer.length=0
  }

  content(block) {
    if (this.closed) return
    this.size += Buffer.byteLength(block.text ?? block.data ?? block.thinking ?? '') + Buffer.byteLength(block.signature ?? '')
    if (this.size > this.gateway.maxOutputBytes) {
      this.stop(new RequestError(502,'api_error','Claude output exceeded the gateway limit.'))
      return
    }
    this.touch()
    if (this.reply) this.reply.content(block)
    else this.buffer.push(block)
  }

  tool({name,input}) {
    if (this.closed) return Promise.reject(new Error('Run is closed.'))
    if (this.queue.length + this.waiting.size >= 32) {
      this.stop(busy())
      return Promise.reject(busy())
    }
    return new Promise((resolve,reject)=>{
      this.queue.push({block:{type:'tool_use',id:newId('toolu_'),name,input},resolve,reject})
      // Independent MCP calls can arrive in successive Unix socket reads.
      if (!this.scheduledOffer) this.scheduledOffer = setTimeout(() => {
        this.scheduledOffer = null
        this.offer()
      }, 15)
    })
  }

  offer() {
    if (!this.reply || !this.queue.length || this.waiting.size || this.closed) return
    const batch = this.queue.splice(0)
    for (const tool of batch) {
      this.waiting.set(tool.block.id,tool)
      this.gateway.pending.set(tool.block.id,this)
    }
    const reply = this.reply
    this.reply = null
    reply.finish('tool_use',null,batch.map(tool => tool.block))
    this.touch()
  }

  checkResults(results) {
    if (results.length !== this.waiting.size || results.some(result => !this.waiting.has(result.tool_use_id)))
      throw invalid('Return every pending tool result exactly once in this turn.')
  }

  resume(reply,results) {
    for (const result of results) {
      const tool = this.waiting.get(result.tool_use_id)
      this.gateway.pending.delete(result.tool_use_id)
      this.waiting.delete(result.tool_use_id)
      tool.resolve({content:result.content ?? '', ...(result.is_error !== undefined && {is_error:result.is_error})})
    }
    this.attach(reply)
    this.offer()
  }

  finish(data) {
    if (this.closed) return
    if (this.waiting.size || this.queue.length) { this.stop(runnerError()); return }
    const reason = data?.stopReason ?? 'end_turn'
    if (!terminalReasons.has(reason)) {
      this.stop(new RequestError(502,'api_error','Claude returned an unsupported final stop reason.'))
      return
    }
    this.reply?.finish(reason,data?.usage)
    this.reply = null
    this.stop()
  }

  stop(error) {
    if (this.closed) return
    this.closed = true
    clearTimeout(this.timer)
    this.gateway.active.delete(this)
    clearTimeout(this.scheduledOffer)
    const failure = error || new RequestError(503,'api_error','Claude run stopped.')
    this.reply?.fail(failure)
    this.controller.abort()
    for (const [id,tool] of this.waiting) {
      this.gateway.pending.delete(id)
      tool.reject(failure)
    }
    this.waiting.clear()
    for (const tool of this.queue) tool.reject(failure)
    this.queue.length = 0
    this.handle?.close()
  }
}

export function createGateway({key,model,models=[model],bin,cwd,env,startRun=startClaudeRun,
  toolTimeoutMs=60*60_000,idleTimeoutMs=180_000,maxBodyBytes=128*1024*1024,maxOutputBytes=8*1024*1024,maxRuns=16}={}) {
  if (typeof key !== 'string' || !key || !Array.isArray(models) || !models.length ||
      models.some(id => typeof id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(id)))
    throw new Error('Configure a gateway key and model.')
  const expected = hash(key)
  const lifetime = new AbortController()
  const usage = createUsageReader({bin,cwd,env,models,signal:lifetime.signal})
  const gateway = {active:new Set(),pending:new Map(),idleTimeoutMs,toolTimeoutMs,maxOutputBytes}
  const catalog = new Map(models.map(id => [id,{id,type:'model',display_name:id,created_at:'1970-01-01T00:00:00Z'}]))
  const server = http.createServer(async (req,res)=>{
    try {
      if (!authorized(req.headers,expected)) throw new RequestError(401,'authentication_error','Invalid gateway key.')
      const path = req.url.split('?')[0]
      const relayId = req.headers['x-boteam-relay-id']
      if (relayId !== undefined && !/^[a-f0-9]{48}$/.test(relayId)) throw invalid('Invalid gateway relay ID.')
      if (req.method === 'DELETE' && path === '/v1/relay') {
        if (!relayId) throw invalid('A gateway relay ID is required.')
        for (const run of gateway.active) if (run.relayId === relayId) run.stop()
        res.writeHead(204).end()
        return
      }
      if (relayId) res.setHeader('x-boteam-relay-control','1')
      if (req.method === 'GET' && path === '/boteam/usage') {
        const requested = new URL(req.url,'http://localhost').searchParams.get('model') ?? models[0]
        if (!catalog.has(requested)) throw new RequestError(404,'not_found_error','Model is unavailable.')
        return json(res,200,{quota:await usage(requested)})
      }
      if (req.method === 'GET' && path === '/v1/models')
        return json(res,200,{data:[...catalog.values()],first_id:models[0],last_id:models.at(-1),has_more:false})
      if (req.method === 'GET' && path.startsWith('/v1/models/')) {
        const entry = catalog.get(path.slice('/v1/models/'.length))
        if (entry) return json(res,200,entry)
      }
      if (req.method === 'POST' && path === '/v1/messages/count_tokens')
        throw new RequestError(501,'api_error','Exact token counting is unavailable for this Claude subscription.')
      if (req.method !== 'POST' || path !== '/v1/messages') throw new RequestError(404,'not_found_error','Endpoint not found.')
      const body = await readBody(req,maxBodyBytes)
      const turn = inspectBody(body,catalog)
      if (res.destroyed) return
      const reply = new Reply(res,body.model,body.stream === true)
      if (turn) {
        const {results,accompanying} = turn
        const run = gateway.pending.get(results[0].tool_use_id)
        if (!run || run.relayId !== relayId) throw invalid('Unknown, expired or already submitted tool result.')
        if (run.model !== body.model) throw invalid('Tool result model differs from its request.')
        run.checkResults(results)
        const hasPdf = results.some(result => Array.isArray(result.content) && result.content.some(isInlinePdf))
        if (!accompanying.length && !hasPdf) {
          run.resume(reply,results)
          return
        }
        // Claude's MCP client turns PDF resources into text references. Restore
        // the original document blocks and any additional user input via its
        // native transcript instead, after verifying the full pending tool batch.
        const previous = body.messages.at(-2)
        const uses = previous?.role === 'assistant' && Array.isArray(previous.content)
          ? previous.content.filter(block => block?.type === 'tool_use') : []
        if (uses.length !== results.length || !results.every(result=>uses.some(use=>use.id===result.tool_use_id)))
          throw invalid('Tool results must follow the matching assistant calls.')
        if (!accompanying.length) accompanying.push({type:'text',text:'Continue with the returned tool results.'})
        body.messages = [...body.messages.slice(0,-1),{role:'user',content:results},{role:'user',content:accompanying}]
        prepareClaudeRequest(body)
        run.stop()
      }
      if (gateway.active.size >= maxRuns) throw busy()
      const run = new Run(gateway,body.model,relayId)
      gateway.active.add(run)
      run.attach(reply)
      try {
        const handle = await startRun({body,bin,cwd,env,toolTimeoutMs,signal:run.controller.signal,
          onActivity:()=>{if (!run.closed && !run.waiting.size) run.touch()},
          onTool:tool=>run.tool(tool),onText:value=>run.content({type:'text',text:value}),onThinking:block=>run.content(block),
          onFinish:data=>run.finish(data),onError:error=>run.stop(runnerError(error))})
        if (run.closed) handle?.close()
        else run.handle=handle
      } catch (e) { run.stop(runnerError(e)) }
    } catch (e) {
      if (!res.destroyed && !res.headersSent) {
        const error=runnerError(e)
        json(res,error.status,errorBody(error))
      }
    }
  })
  const close = server.close.bind(server)
  server.close = callback=>{
    lifetime.abort()
    for (const run of gateway.active) run.stop()
    return close(callback)
  }
  return server
}
