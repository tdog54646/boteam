import type { ServiceRequest } from './bot-service-types.mts'
import { lookup } from 'node:dns'
import { BlockList, isIP, type Server } from 'node:net'
import { Agent } from 'undici'
import { connectorApps, mcpAppUrl } from '../shared/bot-connector-catalog.mts'

const reserved = new BlockList()
for (const [ip,bits] of [['0.0.0.0',8],['10.0.0.0',8],['100.64.0.0',10],['127.0.0.0',8],['169.254.0.0',16],['172.16.0.0',12],['192.0.0.0',24],['192.0.2.0',24],['192.168.0.0',16],['198.18.0.0',15],['198.51.100.0',24],['203.0.113.0',24],['224.0.0.0',3]] as const)
  reserved.addSubnet(ip,bits,'ipv4')
function publicIp(address: string) {
  if (isIP(address) === 4) return !reserved.check(address,'ipv4')
  return isIP(address) === 6 && /^[23]/i.test(address) && !/^2001:(?:0?:|0?db8:)/i.test(address) && !address.startsWith('2002:')
}
// A desktop VPN can resolve every domain to a synthetic 198.18/15 address. Only the
// bundled services and their own OAuth hosts may use that route, on standard HTTPS.
const providerHosts=new Set([
  'vercel.com','api.vercel.com','oauth.posthog.com','api.supabase.com','clerk.context7.com',
  'auth.atlassian.com','access.stripe.com','airtable.com','mcp-auth.granola.ai','todoist.com',
  'backend.composio.dev','oauth2.googleapis.com','openidconnect.googleapis.com','gmail.googleapis.com',
  'www.googleapis.com','docs.googleapis.com','sheets.googleapis.com','api.github.com','api.githubcopilot.com','github.com',
  'api.linear.app','mcp.linear.app','slack.com'
])
for (const app of connectorApps) {
  if (app.route !== 'mcp' || !app.url) continue
  providerHosts.add(new URL(mcpAppUrl(app)).hostname)
  for (const {value} of app.variable?.choices ?? []) {
    providerHosts.add(new URL(mcpAppUrl(app,value)).hostname)
    if (app.key==='datadog') providerHosts.add(value==='datadoghq.com' || value==='datadoghq.eu' ? 'app.'+value : value)
  }
}
export function allowedServiceAddress(host: string, address: string) {
  return publicIp(address) || providerHosts.has(host) && isIP(address)===4 && /^198\.(18|19)\./.test(address)
}
function pinnedDispatcher(check: typeof allowedServiceAddress) {
  return new Agent({connect:{lookup(host,options,done) {
    lookup(host,{...options,all:true},(err,entries)=>{
      if (err) return done(err, '', 0)
      const [first]=entries
      if (!first || entries.some(entry=>!check(host,entry.address))) return done(new Error('服务解析到非公网地址。'), '', 0)
      return options.all ? done(null,entries) : done(null,first.address,first.family)
    })
  }}})
}
const dispatcher=pinnedDispatcher(allowedServiceAddress)
const customPortDispatcher=pinnedDispatcher((_host,address)=>publicIp(address))

export function serviceUrl(input: string | URL, resource?: string | URL | null) {
  const url = new URL(input)
  const numeric = url.hostname.replace(/^\[|\]$/g,'')
  const loopback = ['127.0.0.1','::1','localhost'].includes(numeric)
  const local = loopback && resource && url.origin === new URL(resource).origin
  if ((!local && (url.protocol !== 'https:' || loopback || isIP(numeric) && !publicIp(numeric))) ||
      !['https:','http:'].includes(url.protocol) || url.username || url.password || url.hash)
    throw new Error('服务需要安全的 HTTPS 地址，或所选本机 MCP 的回环地址。')
  return url
}
export function serviceFetch(resource: string | URL | null, send: ServiceRequest = fetch, timeout=30000, {manualRedirects=false}={}): ServiceRequest {
  return (input,init={})=>{
    const url=serviceUrl(input,resource)
    const local=['127.0.0.1','[::1]','localhost'].includes(url.hostname)
    const signals=[timeout ? AbortSignal.timeout(timeout) : null,init.signal].filter((value): value is AbortSignal => !!value)
    return send(url,{...init,redirect:manualRedirects ? 'manual' : 'error',credentials:'omit',signal:AbortSignal.any(signals),
      ...(!local && {dispatcher:url.port ? customPortDispatcher : dispatcher})})
  }
}
export async function limitedBytes(stream: AsyncIterable<Uint8Array> | null, max=1024*1024) {
  const chunks=[]
  let size=0
  for await (const chunk of stream || []) {
    size+=chunk.length
    if (size>max) throw new Error('服务数据超过大小限制。')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

export function servicePort(server: Server) {
  const address = server.address()
  return address && typeof address !== 'string' ? address.port : undefined
}
