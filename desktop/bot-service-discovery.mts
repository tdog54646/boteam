import type { AuthorizationServerMetadata } from '@modelcontextprotocol/sdk/shared/auth.js'
import type { ServiceRequest } from './bot-service-types.mts'
import { discoverAuthorizationServerMetadata, discoverOAuthProtectedResourceMetadata, extractWWWAuthenticateParams } from '@modelcontextprotocol/sdk/client/auth.js'
import { checkResourceAllowed, resourceUrlFromServerUrl } from '@modelcontextprotocol/sdk/shared/auth-utils.js'
import { InitializeResultSchema } from '@modelcontextprotocol/sdk/types.js'
import { limitedBytes, serviceFetch, serviceUrl } from './bot-service-network.mts'

export type ToolAuth =
  | { auth: 'none' | 'key', issuer?: never, metadata?: never, resource?: never, scope?: never }
  | { auth: 'browser', issuer: string, metadata: AuthorizationServerMetadata, resource: string, scope?: string }

const protocolVersion='2025-06-18'
const initializeBody=JSON.stringify({jsonrpc:'2.0',id:1,method:'initialize',
  params:{protocolVersion,capabilities:{},clientInfo:{name:'BoTeam',version:'1'}}})
const maxInitialize=64*1024
const unavailable=()=>new Error('无法确认 MCP 服务器，请检查地址和网络后重试。')
const redirects=new Set([301,302,303,307,308])

export function authFetch(target: string, send: ServiceRequest | undefined, signal: AbortSignal): ServiceRequest {
  const request=serviceFetch(target,send,0,{manualRedirects:true})
  return async (address,init={})=>{
    const deadline=AbortSignal.any([signal,init.signal,AbortSignal.timeout(20_000)].filter((value): value is AbortSignal => !!value))
    const headers=new Headers(init.headers)
    // Only public metadata reads can change origins. Pin a credentialed request for
    // its entire redirect chain, including redirects that turn a POST into a GET.
    const publicRead=(init.method || 'GET').toUpperCase()==='GET' && init.body==null &&
      [...headers.keys()].every(name=>['accept','mcp-protocol-version'].includes(name))
    let url=new URL(address)
    let options={...init,signal:deadline}
    for(let hop=0;;hop++){
      deadline.throwIfAborted()
      // serviceFetch validates every address and checks DNS at connection time.
      const response=await request(url,options)
      if(!redirects.has(response.status)){
        const bytes=await limitedBytes(response.body)
        const decoded=new Headers(response.headers)
        decoded.delete('content-encoding')
        decoded.delete('content-length')
        return new Response(bytes.length ? bytes : null,{status:response.status,headers:decoded})
      }
      await response.body?.cancel().catch(()=>{})
      const location=response.headers.get('location')
      if(!location || hop>=5)throw new Error('授权服务的重定向无效或次数过多。')
      const next=new URL(location,url)
      if(next.origin!==url.origin && !publicRead)throw new Error('授权请求不能将凭据转发到其他站点。')
      if(response.status!==307 && response.status!==308){
        headers.delete('content-type')
        headers.delete('content-length')
        options={...options,method:'GET',headers,body:undefined}
      }
      url=next
    }
  }
}

function initialized(text: string) {
  try {
    const reply: { jsonrpc?: string, id?: unknown, result?: unknown } = JSON.parse(text)
    return reply?.jsonrpc==='2.0' && reply.id===1 && InitializeResultSchema.safeParse(reply.result).success
  } catch { return false }
}

// An SSE initialize stream can stay open after the result. Stop at its first matching event.
async function answersInitialize(response: Response) {
  const type=response.headers.get('content-type') || ''
  if (/^application\/json\b/i.test(type)) return initialized((await limitedBytes(response.body,maxInitialize)).toString())
  if (!/^text\/event-stream\b/i.test(type)) return false
  const decoder=new TextDecoder()
  let bytes=0, text=''
  for await (const chunk of response.body || []) {
    bytes+=chunk.length
    if (bytes>maxInitialize) return false
    text+=decoder.decode(chunk,{stream:true})
    const events=text.split(/\r?\n\r?\n/)
    text=events.pop()!
    for (const event of events) {
      const data=event.split(/\r?\n/).filter(line=>line.startsWith('data:')).map(line=>line.slice(5).trimStart())
      if (initialized(data.join('\n'))) return true
    }
  }
  return false
}

export async function probeTool(url: string, send: ServiceRequest | undefined, signal: AbortSignal, headers: Record<string, string>={}) {
  const response=await serviceFetch(url,send,15_000)(url,{signal,method:'POST',body:initializeBody,headers:{
    ...headers,accept:'application/json, text/event-stream','content-type':'application/json','mcp-protocol-version':protocolVersion
  }})
  try {
    return {status:response.status,open:response.ok && await answersInitialize(response),challenge:extractWWWAuthenticateParams(response)}
  } finally {await response.body?.cancel().catch(()=>{})}
}

export async function discoverToolAuth(url: string, send: ServiceRequest | undefined, signal: AbortSignal): Promise<ToolAuth> {
  serviceUrl(url,url)
  const answer=await probeTool(url,send,signal)
  if (!answer.open && ![401,403].includes(answer.status)) throw unavailable()
  const fetchFn=authFetch(url,send,signal)
  let resourceMetadata,lastStatus
  try {
    resourceMetadata=await discoverOAuthProtectedResourceMetadata(url,{resourceMetadataUrl:answer.challenge.resourceMetadataUrl,protocolVersion},
      async (address,init)=>{
        lastStatus=undefined
        const reply=await fetchFn(address,init)
        lastStatus=reply.status
        return reply
      })
  } catch {
    // Legacy servers may return an HTML landing page for an unknown well-known path.
    // An unreachable or temporarily failing endpoint tells us nothing about the issuer.
    if (!lastStatus || lastStatus>=500 || [408,429].includes(lastStatus)) throw unavailable()
  }
  const requested=resourceUrlFromServerUrl(url)
  if (resourceMetadata && !checkResourceAllowed({requestedResource:requested,configuredResource:resourceMetadata.resource}))
    throw new Error('MCP 资源与授权服务声明的地址不一致。')
  const named=resourceMetadata?.authorization_servers?.[0]
  if (answer.open && !named) return {auth:'none'}
  const issuer=named || new URL(url).origin
  serviceUrl(issuer,url)
  const metadata=await discoverAuthorizationServerMetadata(issuer,{protocolVersion,fetchFn})
  if (!metadata) return {auth:'key'}
  if (new URL(metadata.issuer).href!==new URL(issuer).href) throw new Error('授权服务的发行者与 MCP 声明不一致。')
  if (!metadata.registration_endpoint) return {auth:'key'}
  for (const endpoint of [metadata.registration_endpoint,metadata.authorization_endpoint,metadata.token_endpoint,'revocation_endpoint' in metadata ? metadata.revocation_endpoint : undefined].filter((value): value is string => !!value))
    serviceUrl(endpoint,url)
  let scope=(answer.challenge.scope || resourceMetadata?.scopes_supported?.join(' '))?.trim() || undefined
  if (scope && metadata.scopes_supported?.includes('offline_access') && !scope.split(/\s+/).includes('offline_access')) scope+=' offline_access'
  return {auth:'browser',issuer,metadata,resource:resourceMetadata?.resource || requested.href,scope}
}
