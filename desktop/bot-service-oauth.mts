import type { AuthorizationServerMetadata, OAuthClientInformationFull, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js'
import type { LoginHost, ServiceRequest } from './bot-service-types.mts'
import { createServer } from 'node:http'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { exchangeAuthorization, refreshAuthorization, registerClient, startAuthorization } from '@modelcontextprotocol/sdk/client/auth.js'
import { authFetch, discoverToolAuth } from './bot-service-discovery.mts'
import { serviceUrl, servicePort } from './bot-service-network.mts'

export interface OAuthRecord {
  issuer: string
  metadata: AuthorizationServerMetadata
  resource: string
  client: OAuthClientInformationFull
  tokens: OAuthTokens
  expiresAt: number | null
}

function deadline(tokens: OAuthTokens) {
  return tokens.expires_in === undefined ? null : Date.now()+tokens.expires_in*1000
}
export async function openAuthCallback(signal: AbortSignal, port=0) {
  signal.throwIfAborted()
  const server=createServer()
  server.listen(port,'127.0.0.1')
  let accept: ((query: URLSearchParams) => boolean) | null = null
  let cancel: (() => void) | null = null
  let used=false
  const close=()=>{cancel?.();server.close();server.closeAllConnections()}
  try {await once(server,'listening',{signal})} catch(error) {close();throw error}
  const host='127.0.0.1:'+servicePort(server)
  const redirectUri='http://'+host+'/oauth/callback'
  function finish(raw: unknown) {
    if (!accept || signal.aborted) throw new Error('此次登录已结束，请重新登录。')
    const address=typeof raw==='string' ? raw.trim() : ''
    if (address.length>16384 || !address.startsWith(redirectUri+'?') || /[#\s\x00-\x1f\x7f]/u.test(address))
      throw new Error('回调地址与本次登录不匹配，请复制浏览器地址栏中的完整地址。')
    const query=new URL(address).searchParams
    if (!accept(query)) throw new Error('回调地址与本次登录不匹配，请检查地址后重试。')
  }
  function read(state: string, issuer: string, onAnswered?: () => void, requireIssuer=false): Promise<string> {
    if (used || !server.listening) return Promise.reject(new Error('此次登录正在等待回调或已结束。'))
    used=true
    const {promise,resolve,reject}=Promise.withResolvers<string>()
    // Opening the browser can throw before the caller begins awaiting us.
    promise.catch(()=>{})
    function clear() {
      if (cancel) signal.removeEventListener('abort',cancel)
      accept=cancel=null
    }
    cancel=()=>{clear();reject(new Error('登录已取消或超时。'))}
    if (signal.aborted) {cancel();return promise}
    signal.addEventListener('abort',cancel,{once:true})
    accept=query=>{
      if (query.get('state')!==state || query.has('code')===query.has('error') ||
          !(query.get('code') || query.get('error')) || new Set(query.keys()).size!==query.size ||
          (requireIssuer && query.has('code') && !query.has('iss')) ||
          (query.has('iss') && query.get('iss')!==issuer)) return false
      clear()
      try {onAnswered?.()} catch(error) {reject(error);return true}
      if (query.has('error')) reject(new Error('未授予此 Bot 访问权限。'))
      else resolve(query.get('code')!)
      return true
    }
    server.on('request',(req,res)=>{
      try {
        if (req.method!=='GET' || req.headers.host!==host || !req.url?.startsWith('/')) throw new Error()
        finish('http://'+host+req.url)
      } catch {res.writeHead(400).end();return}
      res.writeHead(200,{'content-type':'text/plain; charset=utf-8','cache-control':'no-store'}).end('可以返回 BoTeam 查看登录结果。')
    })
    return promise
  }
  return {redirectUri,read,finish,close}
}
export async function authorizeTool({url,open,send,signal,onAnswered,onAwaiting}: LoginHost & { url: string, signal: AbortSignal }): Promise<OAuthRecord> {
  const {auth,issuer,metadata,resource,scope}=await discoverToolAuth(url,send,signal)
  if (auth!=='browser') throw new Error(auth==='none' ? '此 MCP 可直接使用，无需 OAuth 登录。' : '该服务器需要应用密钥，请填写认证信息。')
  const fetchFn=authFetch(url,send,signal)
  const state=randomBytes(32).toString('base64url')
  const callback=await openAuthCallback(signal)
  const {redirectUri}=callback
  try {
    const methods=metadata.token_endpoint_auth_methods_supported || []
    const method=methods.includes('none') ? 'none' : methods.includes('client_secret_post') && !methods.includes('client_secret_basic') ? 'client_secret_post' : undefined
    const client=await registerClient(issuer,{metadata,fetchFn,clientMetadata:{client_name:'BoTeam',redirect_uris:[redirectUri],
      grant_types:['authorization_code','refresh_token'],response_types:['code'],...(method && {token_endpoint_auth_method:method})}})
    const {authorizationUrl,codeVerifier}=await startAuthorization(issuer,{metadata,clientInformation:client,redirectUrl:redirectUri,scope,state,resource})
    serviceUrl(authorizationUrl,url)
    if (authorizationUrl.origin==='https://accounts.google.com') {
      authorizationUrl.searchParams.set('access_type','offline')
      if (!authorizationUrl.searchParams.has('prompt')) authorizationUrl.searchParams.set('prompt','consent')
    }
    const answer=callback.read(state,issuer,onAnswered,'authorization_response_iss_parameter_supported' in metadata && metadata.authorization_response_iss_parameter_supported===true)
    onAwaiting?.({page:authorizationUrl.href,finish:callback.finish})
    const [,authorizationCode]=await Promise.all([open(authorizationUrl.href),answer])
    const tokens=await exchangeAuthorization(issuer,{metadata,clientInformation:client,authorizationCode,codeVerifier,redirectUri,resource,fetchFn})
    signal.throwIfAborted()
    return {issuer,metadata,resource,client,tokens,expiresAt:deadline(tokens)}
  } finally {callback.close()}
}
export async function renewTool(url: string, record: OAuthRecord, send: ServiceRequest | undefined, signal: AbortSignal): Promise<OAuthRecord> {
  if (!record.tokens.refresh_token) throw new Error('服务登录已过期，请重新登录。')
  const tokens=await refreshAuthorization(record.issuer,{metadata:record.metadata,clientInformation:record.client,refreshToken:record.tokens.refresh_token,
    resource:record.resource,fetchFn:authFetch(url,send,signal)})
  return {...record,tokens:{...tokens,refresh_token:tokens.refresh_token || record.tokens.refresh_token},expiresAt:deadline(tokens)}
}
export async function revokeTool(url: string, record: OAuthRecord, send?: ServiceRequest) {
  const endpoint='revocation_endpoint' in record.metadata && record.metadata.revocation_endpoint
  if (!endpoint) return
  const fetchFn=authFetch(url,send,AbortSignal.timeout(6000))
  const client=record.client
  for (const [type,token] of [['refresh_token',record.tokens.refresh_token],['access_token',record.tokens.access_token]] as const) {
    if (!token) continue
    const form=new URLSearchParams({token,token_type_hint:type,client_id:client.client_id})
    const headers: Record<string, string>={'content-type':'application/x-www-form-urlencoded'}
    if (client.client_secret && client.token_endpoint_auth_method==='client_secret_post') form.set('client_secret',client.client_secret)
    else if (client.client_secret) headers.authorization='Basic '+Buffer.from(encodeURIComponent(client.client_id)+':'+encodeURIComponent(client.client_secret)).toString('base64')
    await fetchFn(endpoint,{method:'POST',headers,body:form})
  }
}
