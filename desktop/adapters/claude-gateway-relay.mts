import { isRecord } from '../../shared/guards.mts'
import type { GatewayConnection } from './types.mts'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { once } from 'node:events'
import {
  createServer, request as httpRequest, type ClientRequest, type OutgoingHttpHeaders,
  type ServerResponse,
} from 'node:http'
import { request as httpsRequest } from 'node:https'
import { normalizeGatewayUrl } from '../claude-gateway-connections.mts'

const maxBodyBytes = 128 * 1024 * 1024

function equalSecret(left: unknown, right: string) {
  if (typeof left !== 'string') return false
  const a = Buffer.from(left), b = Buffer.from(right)
  return a.length === b.length && timingSafeEqual(a,b)
}

function errorReply(res: ServerResponse, status: number, message: string) {
  if (res.destroyed) return
  if (res.headersSent) { res.destroy(); return }
  res.writeHead(status,{'content-type':'application/json','cache-control':'no-store'})
  res.end(JSON.stringify({type:'error',error:{type:'api_error',message}}))
}

function gatewayFailure(status?: number) {
  if (status === 413) return '远程 Claude 的请求过大，请压缩图片、分开发送或缩短对话后重试。'
  if (status === 401 || status === 403) return '远程 Claude 网关拒绝了连接密钥，请在连接设置中检查密钥。'
  if (status === 429) return '远程 Claude 网关的额度或并发已达上限，请稍后重试。'
  if (status === 400 || status === 404) return '远程 Claude 网关不支持当前模型或请求，请检查连接设置。'
  return '远程 Claude 网关暂时无法处理请求，请检查网关连接。'
}

// Each native process gets only this listener's short-lived bearer. The configured
// gateway credential is sent solely by the Electron main process to the saved origin.
export async function openClaudeGatewayRelay(gateway: Pick<GatewayConnection, 'url' | 'key'>, model: string, signal?: AbortSignal) {
  signal?.throwIfAborted()
  const base = normalizeGatewayUrl(gateway.url)
  if (!gateway.key) throw new Error('远程 Claude 网关缺少连接密钥。')
  const url = new URL(base)
  const token = 'sk-boteam-tmp-' + randomBytes(32).toString('hex')
  const request = url.protocol === 'https:' ? httpsRequest : httpRequest
  const requests = new Set<ClientRequest>()
  const relayId = randomBytes(24).toString('hex')
  let canRelease = false
  let address: string, closing: Promise<[void, void]> | undefined, accepted = false, failure: string | undefined
  const server = createServer(async (req,res) => {
    if (req.headers.host !== address || req.headers.origin) return errorReply(res,403,'禁止跨站访问本地中继。')
    const auth = req.headers.authorization?.replace(/^Bearer /i,'') || req.headers['x-api-key']
    if (!equalSecret(auth,token)) return errorReply(res,401,'本地 Claude 中继凭据无效。')
    let endpoint: URL
    try { endpoint = new URL(req.url ?? '', 'http://'+address) } catch { return errorReply(res,400,'请求地址无效。') }
    const route = endpoint.pathname
    const messages = req.method === 'POST' && route === '/v1/messages'
    const count = req.method === 'POST' && route === '/v1/messages/count_tokens'
    const catalog = req.method === 'GET' && (route === '/v1/models' || route === '/v1/models/'+encodeURIComponent(model))
    if (endpoint.host !== address || !(messages || count || catalog)) return errorReply(res,404,'本地中继不提供此接口。')
    let body: Buffer | undefined
    try {
      if (messages || count) {
        const chunks: Buffer[] = []
        let bytes = 0
        const rejectLargeBody = () => {
          req.resume()
          const message = '本次 Claude 请求超过 128 MiB，请压缩图片、分开发送或缩短对话后重试。'
          if (messages) failure = message
          return errorReply(res,413,message)
        }
        if (Number(req.headers['content-length']) > maxBodyBytes) return rejectLargeBody()
        for await (const chunk of req.iterator({destroyOnReturn:false})) {
          bytes += chunk.length
          if (bytes > maxBodyBytes) return rejectLargeBody()
          chunks.push(chunk)
        }
        body = Buffer.concat(chunks)
        const payload: unknown = JSON.parse(body.toString())
        if (!isRecord(payload) || payload.model !== model) return errorReply(res,400,'Claude 请求的模型与本次连接不同。')
      }
    } catch { return errorReply(res,400,'Claude 网关请求无效。') }
    if (res.destroyed || closing) return
    const headers: OutgoingHttpHeaders = {'x-api-key':gateway.key,'accept':req.headers.accept || 'application/json','anthropic-version':req.headers['anthropic-version'] || '2023-06-01'}
    headers['x-boteam-relay-id'] = relayId
    if (req.headers['anthropic-beta']) headers['anthropic-beta'] = req.headers['anthropic-beta']
    if (body) Object.assign(headers,{'content-type':'application/json','content-length':body.length})
    try {
      const remote = request(base + route + endpoint.search,{method:req.method,headers}, incoming => {
        if (incoming.headers['x-boteam-relay-control'] === '1') canRelease = true
        const status = incoming.statusCode ?? 502
        if (status < 200 || status >= 300) {
          const text = gatewayFailure(status)
          if (messages) failure = text
          incoming.destroy()
          errorReply(res,status >= 400 ? status : 502,text)
          return
        }
        if (messages) { accepted = true; failure = undefined }
        res.writeHead(status,{'content-type':incoming.headers['content-type'] || 'application/json','cache-control':'no-store'})
        incoming.on('error',() => res.destroy())
        incoming.pipe(res)
      })
      requests.add(remote)
      remote.once('close',() => requests.delete(remote))
      remote.on('error',() => {
        const text = gatewayFailure()
        if (messages) failure = text
        errorReply(res,502,text)
      })
      res.once('close',() => { if (!res.writableFinished) remote.destroy() })
      remote.end(body)
    } catch { errorReply(res,502,gatewayFailure()) }
  })
  function close() {
    if (closing) return closing
    signal?.removeEventListener('abort',close)
    const localClosed = new Promise<void>(resolve => { server.close(() => resolve()) })
    // A completed tool_use HTTP response can still own a remote process waiting
    // for a Mac approval. Release this relay's processes even without a live socket.
    const remoteClosed = canRelease ? new Promise<void>(resolve => {
      const release = request(base+'/v1/relay',{method:'DELETE',headers:{'x-api-key':gateway.key,'x-boteam-relay-id':relayId}},
        response => response.resume())
      const timer = setTimeout(()=>release.destroy(),1500)
      release.once('error',()=>{})
      release.once('close',()=>{clearTimeout(timer); resolve()})
      release.end()
    }) : Promise.resolve()
    closing = Promise.all([localClosed,remoteClosed])
    server.closeAllConnections()
    for (const req of requests) req.destroy()
    return closing
  }
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  const local = server.address()
  if (!local || typeof local === 'string') throw new Error('无法启动本地 Claude 中继。')
  address = '127.0.0.1:'+local.port
  signal?.addEventListener('abort',close,{once:true})
  if (signal?.aborted) { await close(); signal.throwIfAborted() }
  return {url:'http://'+address,token,close,get accepted(){return accepted},get failure(){return failure}}
}
