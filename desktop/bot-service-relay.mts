import type { RelayRequest, ServiceRelay } from './bot-service-types.mts'
import { createServer } from 'node:http'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { pipeline } from 'node:stream/promises'
import { limitedBytes, servicePort } from './bot-service-network.mts'

// Native processes receive only a turn-scoped loopback capability. The host obtains
// current credentials for the exact saved destination on every request.
export async function openServiceRelay(entries: ServiceRelay[], forward: (entry: ServiceRelay, init: RelayRequest) => Promise<Response>, signal: AbortSignal) {
  const routes=new Map(entries.map(entry=>['/'+randomBytes(32).toString('base64url'),entry]))
  const server=createServer(async(req,res)=>{
    const entry=routes.get(req.url || '')
    const disconnect=new AbortController()
    res.once('close',()=>disconnect.abort())
    try {
      if (!entry || req.headers.host!=='127.0.0.1:'+servicePort(server) || req.headers.origin) {res.writeHead(403).end();return}
      if (!['GET','POST','DELETE'].includes(req.method || '')) {res.writeHead(405).end();return}
      const headers: Record<string, string>={}
      for (const key of ['accept','content-type','mcp-session-id','mcp-protocol-version','last-event-id','mcp-method','mcp-name'])
        if (typeof req.headers[key]==='string') headers[key]=req.headers[key]
      const init={method:req.method,headers,signal:AbortSignal.any([signal,disconnect.signal]),...(req.method==='POST' && {body:await limitedBytes(req,4*1024*1024)})}
      const result=await forward(entry,init)
      const output: Record<string, string>={'cache-control':'no-store'}
      for (const key of ['content-type','mcp-session-id','mcp-protocol-version','retry-after'])
        if (result.headers.has(key)) output[key]=result.headers.get(key)!
      res.writeHead(result.status,output)
      if (result.body) await pipeline(result.body,res)
      else res.end()
    } catch { if (!res.headersSent && !res.destroyed) res.writeHead(502);res.end() }
  })
  const close=()=>{for (const route of routes.keys()) routes.delete(route);server.close();server.closeAllConnections();signal.removeEventListener('abort',close)}
  server.listen(0,'127.0.0.1')
  try {
    await once(server,'listening',{signal})
    signal.throwIfAborted()
    signal.addEventListener('abort',close,{once:true})
    return {servers:[...routes].map(([route,entry])=>({name:entry.name,url:'http://127.0.0.1:'+servicePort(server)+route})),close}
  } catch(error) {close();throw error}
}
