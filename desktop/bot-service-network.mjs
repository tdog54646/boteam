import { lookup } from 'node:dns'
import { BlockList, isIP } from 'node:net'
import { Agent } from 'undici'

const reserved = new BlockList()
for (const [ip,bits] of [['0.0.0.0',8],['10.0.0.0',8],['100.64.0.0',10],['127.0.0.0',8],['169.254.0.0',16],['172.16.0.0',12],['192.0.0.0',24],['192.0.2.0',24],['192.168.0.0',16],['198.18.0.0',15],['198.51.100.0',24],['203.0.113.0',24],['224.0.0.0',3]])
  reserved.addSubnet(ip,bits,'ipv4')
function publicIp(address) {
  if (isIP(address) === 4) return !reserved.check(address,'ipv4')
  return isIP(address) === 6 && /^[23]/i.test(address) && !/^2001:(?:0?:|0?db8:)/i.test(address) && !address.startsWith('2002:')
}
// Check the actual address selected for the socket (including subsequent requests).
const dispatcher = new Agent({connect:{lookup(host,options,done) {
  lookup(host,{...options,all:true},(err,entries)=>{
    if (err) return done(err)
    if (!entries.length || entries.some(entry=>!publicIp(entry.address))) return done(new Error('服务解析到非公网地址。'))
    return options.all ? done(null,entries) : done(null,entries[0].address,entries[0].family)
  })
}}})

export function serviceUrl(input, resource) {
  const url = new URL(input)
  const numeric = url.hostname.replace(/^\[|\]$/g,'')
  const loopback = ['127.0.0.1','::1','localhost'].includes(numeric)
  const local = loopback && resource && url.origin === new URL(resource).origin
  if ((!local && (url.protocol !== 'https:' || loopback || isIP(numeric) && !publicIp(numeric))) ||
      !['https:','http:'].includes(url.protocol) || url.username || url.password || url.hash)
    throw new Error('服务需要安全的 HTTPS 地址，或所选本机 MCP 的回环地址。')
  return url
}
export function serviceFetch(resource,send=fetch,timeout=30000) {
  return (input,init={})=>{
    const url=serviceUrl(input,resource)
    const local=['127.0.0.1','[::1]','localhost'].includes(url.hostname)
    const signals=[timeout ? AbortSignal.timeout(timeout) : null,init.signal].filter(Boolean)
    return send(url,{...init,redirect:'error',credentials:'omit',signal:AbortSignal.any(signals),...(!local && {dispatcher})})
  }
}
export async function limitedBytes(stream,max=1024*1024) {
  const chunks=[]
  let size=0
  for await (const chunk of stream || []) {
    size+=chunk.length
    if (size>max) throw new Error('服务数据超过大小限制。')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}
