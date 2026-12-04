import { createServer } from 'node:http'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { discoverOAuthServerInfo, exchangeAuthorization, extractWWWAuthenticateParams, refreshAuthorization, registerClient, startAuthorization } from '@modelcontextprotocol/sdk/client/auth.js'
import { checkResourceAllowed, resourceUrlFromServerUrl } from '@modelcontextprotocol/sdk/shared/auth-utils.js'
import { limitedBytes, serviceFetch, serviceUrl } from './bot-service-network.mjs'

function authFetch(target,send,signal) {
  const request=serviceFetch(target,send)
  return async (url,init={})=>{
    const response=await request(url,{...init,signal:AbortSignal.any([signal,init.signal].filter(Boolean))})
    const bytes=await limitedBytes(response.body,512*1024)
    return new Response(bytes.length ? bytes : null,{status:response.status,headers:response.headers})
  }
}
function deadline(tokens) {
  return tokens.expires_in === undefined ? null : Date.now()+tokens.expires_in*1000
}
export async function openAuthCallback(signal) {
  const server=createServer()
  server.listen(0,'127.0.0.1')
  const close=()=>{server.close();server.closeAllConnections()}
  try {await once(server,'listening',{signal})} catch(error) {close();throw error}
  const redirectUri='http://127.0.0.1:'+server.address().port+'/oauth/callback'
  const read=(state,issuer)=>{
    let spent=false
    return new Promise((resolve,reject)=>{
      const abort=()=>reject(new Error('登录已取消或超时。'))
      if (signal.aborted) return abort()
      signal.addEventListener('abort',abort,{once:true})
      server.once('close',()=>signal.removeEventListener('abort',abort))
      server.on('request',(req,res)=>{
        let hit
        try {hit=new URL(req.url,redirectUri)} catch {res.writeHead(400).end(); return}
        const query=hit.searchParams
        const valid=req.method==='GET' && req.headers.host===new URL(redirectUri).host && hit.origin+hit.pathname===redirectUri &&
          !spent && !signal.aborted && query.get('state')===state && Boolean(query.get('code'))!==Boolean(query.get('error')) &&
          [...query.keys()].every(key=>query.getAll(key).length===1) && (!query.has('iss') || query.get('iss')===issuer)
        if (!valid) {res.writeHead(400).end();return}
        spent=true
        res.writeHead(200,{'content-type':'text/plain; charset=utf-8','cache-control':'no-store'}).end('可以返回 BoTeam 查看登录结果。')
        if (query.has('error')) reject(new Error('未授予此 Bot 访问权限。'))
        else resolve(query.get('code'))
      })
    })
  }
  return {redirectUri,read,close}
}
export async function authorizeTool({url,open,send,signal}) {
  serviceUrl(url,url)
  const fetchFn=authFetch(url,send,signal)
  const probe=await serviceFetch(url,send)(url,{signal,method:'POST',headers:{accept:'application/json, text/event-stream','content-type':'application/json'},
    body:JSON.stringify({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'BoTeam',version:'1'}}})})
  await probe.body?.cancel()
  if (probe.status!==401 && probe.status!==403) throw new Error(probe.ok ? '此 MCP 可直接使用，无需 OAuth 登录。' : 'MCP 服务没有返回授权信息。')
  const challenge=extractWWWAuthenticateParams(probe)
  const info=await discoverOAuthServerInfo(url,{resourceMetadataUrl:challenge.resourceMetadataUrl,fetchFn})
  const {authorizationServerUrl:issuer,authorizationServerMetadata:metadata,resourceMetadata}=info
  if (!metadata?.registration_endpoint || new URL(metadata.issuer).href!==new URL(issuer).href)
    throw new Error('授权服务未提供可验证的发行者和动态客户端注册。')
  for (const endpoint of [issuer,metadata.registration_endpoint,metadata.authorization_endpoint,metadata.token_endpoint,metadata.revocation_endpoint].filter(Boolean))
    serviceUrl(endpoint,url)
  const requested=resourceUrlFromServerUrl(url)
  if (resourceMetadata && !checkResourceAllowed({requestedResource:requested,configuredResource:resourceMetadata.resource}))
    throw new Error('MCP 资源与授权服务声明的地址不一致。')
  const resource=resourceMetadata?.resource || requested.href
  let scope=challenge.scope || resourceMetadata?.scopes_supported?.join(' ')
  if (scope && metadata.scopes_supported?.includes('offline_access') && !scope.split(/\s+/).includes('offline_access')) scope+=' offline_access'
  const state=randomBytes(32).toString('base64url')
  const callback=await openAuthCallback(signal)
  const {redirectUri}=callback
  try {
    const method=metadata.token_endpoint_auth_methods_supported?.includes('none') ? 'none' : undefined
    const client=await registerClient(issuer,{metadata,fetchFn,scope,clientMetadata:{client_name:'BoTeam',redirect_uris:[redirectUri],
      grant_types:['authorization_code','refresh_token'],response_types:['code'],...(method && {token_endpoint_auth_method:method})}})
    const {authorizationUrl,codeVerifier}=await startAuthorization(issuer,{metadata,clientInformation:client,redirectUrl:redirectUri,scope,state,resource})
    serviceUrl(authorizationUrl,url)
    if (authorizationUrl.origin==='https://accounts.google.com') {
      authorizationUrl.searchParams.set('access_type','offline')
      if (!authorizationUrl.searchParams.has('prompt')) authorizationUrl.searchParams.set('prompt','consent')
    }
    const answer=callback.read(state,issuer)
    const [,authorizationCode]=await Promise.all([open(authorizationUrl.href),answer])
    const tokens=await exchangeAuthorization(issuer,{metadata,clientInformation:client,authorizationCode,codeVerifier,redirectUri,resource,fetchFn})
    signal.throwIfAborted()
    return {issuer,metadata,resource,client,tokens,expiresAt:deadline(tokens)}
  } finally {callback.close()}
}
export async function renewTool(url,record,send,signal) {
  if (!record.tokens.refresh_token) throw new Error('服务登录已过期，请重新登录。')
  const tokens=await refreshAuthorization(record.issuer,{metadata:record.metadata,clientInformation:record.client,refreshToken:record.tokens.refresh_token,
    resource:record.resource,fetchFn:authFetch(url,send,signal)})
  return {...record,tokens:{...tokens,refresh_token:tokens.refresh_token || record.tokens.refresh_token},expiresAt:deadline(tokens)}
}
export async function revokeTool(url,record,send) {
  const endpoint=record.metadata.revocation_endpoint
  if (!endpoint) return
  const fetchFn=authFetch(url,send,AbortSignal.timeout(6000))
  const client=record.client
  for (const [type,token] of [['refresh_token',record.tokens.refresh_token],['access_token',record.tokens.access_token]]) {
    if (!token) continue
    const form=new URLSearchParams({token,token_type_hint:type,client_id:client.client_id})
    const headers={'content-type':'application/x-www-form-urlencoded'}
    if (client.client_secret && client.token_endpoint_auth_method==='client_secret_post') form.set('client_secret',client.client_secret)
    else if (client.client_secret) headers.authorization='Basic '+Buffer.from(encodeURIComponent(client.client_id)+':'+encodeURIComponent(client.client_secret)).toString('base64')
    await fetchFn(endpoint,{method:'POST',headers,body:form})
  }
}
