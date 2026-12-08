// A Bot owns its GitHub App registration. GitHub collects consent and repository selection.
import { createHash, randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { openAuthCallback } from './bot-service-oauth.mjs'
import { serviceFetch, limitedBytes } from './bot-service-network.mjs'

const github = 'https://github.com'
const githubOAuthIssuer = github+'/login/oauth'
const api = 'https://api.github.com'
const random = () => randomBytes(32).toString('base64url')

async function request(send, url, init) {
  const result = await serviceFetch(url, send)(url, {
    ...init, headers:{accept:'application/json','user-agent':'BoTeam',...init.headers},
  })
  if (!result.ok) {
    await result.body?.cancel()
    throw Object.assign(new Error('GitHub 请求失败（HTTP '+result.status+'）。'),{status:result.status})
  }
  const body = await limitedBytes(result.body)
  return body.length ? JSON.parse(body) : {}
}

export async function registerGitHubApp(host, signal, {organization='',eventUrl}={}) {
  if (typeof organization!=='string' || (organization && !/^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/i.test(organization)))
    throw new Error('GitHub 组织名称无效。')
  const owner=organization ? '/organizations/'+organization : ''
  const callback = await openAuthCallback(signal)
  const state = random(), path = '/register/'+random()
  const manifest = {
    name:'BoTeam-'+randomBytes(5).toString('hex'), url:'https://github.com/tdog54646/boteam',
    description:'Connect issues and pull requests from selected repositories to your bot in BoTeam.',
    public:false, redirect_url:callback.redirectUri, callback_urls:[callback.redirectUri],
    // GitHub requires a URL whenever hook_attributes is provided, even for inactive hooks.
    ...(eventUrl ? {hook_attributes:{active:true,url:eventUrl},default_events:['issues','issue_comment','pull_request','pull_request_review_comment']} : {}),
    default_permissions:{issues:'write',pull_requests:'write',metadata:'read'},
  }
  // The GitHub manifest endpoint accepts a browser POST. Only this short-lived local page serves the form.
  const bridge = createServer((req,res)=>{
    if (req.method!=='GET' || req.headers.host!=='127.0.0.1:'+bridge.address()?.port || req.url!==path) {
      res.writeHead(404).end();return
    }
    const nonce=random()
    const encoded=JSON.stringify(manifest).replaceAll('&','&amp;').replaceAll('"','&quot;').replaceAll('<','&lt;')
    res.writeHead(200,{'content-type':'text/html; charset=utf-8','cache-control':'no-store',
      'content-security-policy':"default-src 'none'; frame-ancestors 'none'; form-action https://github.com; script-src 'nonce-"+nonce+"'",
      'referrer-policy':'no-referrer'}).end('<!doctype html><meta charset=utf-8><title>BoTeam · GitHub</title>'+
      '<form method="post" action="https://github.com'+owner+'/settings/apps/new?state='+state+'"><input type="hidden" name="manifest" value="'+encoded+'">'+
      '<button>继续前往 GitHub</button></form><script nonce="'+nonce+'">document.forms[0].submit()</script>')
  })
  try {
    bridge.listen(0,'127.0.0.1')
    await once(bridge,'listening',{signal})
    const [code]=await Promise.all([callback.read(state,github,host.onAnswered),host.open('http://127.0.0.1:'+bridge.address().port+path)])
    const result=await request(host.send,api+'/app-manifests/'+encodeURIComponent(code)+'/conversions',{method:'POST',signal})
    if (!result.client_id || !result.client_secret || !/^[a-z0-9-]+$/i.test(result.slug || ''))
      throw new Error('GitHub 未返回可用的应用注册信息。')
    if(eventUrl && (typeof result.webhook_secret!=='string' || !result.webhook_secret))throw new Error('GitHub 未返回 Webhook 签名密钥。')
    return {client_id:result.client_id,client_secret:result.client_secret,slug:result.slug,organization,
      ...(eventUrl ? {webhookSecret:result.webhook_secret} : {}),callbackPort:Number(new URL(callback.redirectUri).port)}
  } finally {callback.close();bridge.close();bridge.closeAllConnections()}
}

async function exchange(send,client,params,signal) {
  const result = await request(send,githubOAuthIssuer+'/access_token',{method:'POST',signal,
    body:new URLSearchParams({client_id:client.client_id,client_secret:client.client_secret,...params})})
  if (typeof result.access_token!=='string' || !result.access_token || result.token_type?.toLowerCase()!=='bearer')
    throw Object.assign(new Error('GitHub 授权已失效，请重新登录。'),{refused:true})
  return {tokens:result,expiresAt:result.expires_in ? Date.now()+1000*result.expires_in : null}
}

export async function githubInstallations(send,record,signal) {
  const rows=new Map()
  for(let page=1;;page++){
    const url=api+'/user/installations?per_page=100'+(page===1 ? '' : '&page='+page)
    const response=await request(send,url,{signal,headers:{authorization:'Bearer '+record.tokens.access_token}})
    if (!Array.isArray(response.installations)) throw new Error('GitHub 未返回安装列表。')
    const previous=rows.size
    for(const row of response.installations)rows.set(row.id,row)
    if(response.installations.length<100 || rows.size>=response.total_count || rows.size===previous)break
  }
  return [...rows.values()].filter(row=>row.account?.login && !row.suspended_at).map(row=>({
    id:String(row.id),login:row.account.login,org:row.account.type==='Organization',all:row.repository_selection==='all',
  }))
}

export async function signInGitHub(host,client,signal) {
  const callback=await openAuthCallback(signal,client.callbackPort).catch(error=>{
    if(error.code==='EADDRINUSE')throw new Error('GitHub 登记的本机回调端口正在使用，请稍后重试。')
    throw error
  })
  try {
    const state=random(), verifier=random()
    const url=new URL(githubOAuthIssuer+'/authorize')
    url.search=new URLSearchParams({client_id:client.client_id,redirect_uri:callback.redirectUri,state,scope:'offline_access',
      code_challenge_method:'S256',code_challenge:createHash('sha256').update(verifier).digest('base64url')})
    const [code]=await Promise.all([callback.read(state,githubOAuthIssuer,host.onAnswered),host.open(url.href)])
    const record=await exchange(host.send,client,{code,code_verifier:verifier,redirect_uri:callback.redirectUri},signal)
    const who=await request(host.send,api+'/user',{headers:{authorization:'Bearer '+record.tokens.access_token},signal})
    if (!who.id || !who.login) throw new Error('GitHub 未确认此次授权的账号。')
    return {record,label:who.login,account:String(who.id),installs:await githubInstallations(host.send,record,signal)}
  } finally {callback.close()}
}

export function refreshGitHub(send,client,record,signal) {
  if (!record.tokens.refresh_token) throw Object.assign(new Error('请重新登录 GitHub。'),{refused:true})
  return exchange(send,client,{grant_type:'refresh_token',refresh_token:record.tokens.refresh_token},signal)
}

export async function revokeGitHub(send,client,record) {
  await request(send,api+'/applications/'+encodeURIComponent(client.client_id)+'/token',{method:'DELETE',signal:AbortSignal.timeout(6000),
    headers:{authorization:'Basic '+Buffer.from(client.client_id+':'+client.client_secret).toString('base64'),'content-type':'application/json'},
    body:JSON.stringify({access_token:record.tokens.access_token})})
}
