import { hasKey } from '../shared/guards.mts'
import type { Database } from './database.mts'
import type { SecretStorage } from './workspace-resources.mts'
import type { HostTool } from './adapters/types.mts'
import type { ServiceAccess } from './bot-service-access.mts'
import type { GoogleChoice, GoogleSetupStep, GoogleFileApi, RunGoogleFileTool, ServiceRequest } from './bot-service-types.mts'
// A computer owns its desktop OAuth client and signed-in accounts. Each Bot has a separate grant to use those accounts.
import {createHash,randomBytes,randomUUID} from 'node:crypto'
import {limitedBytes,serviceFetch} from './bot-service-network.mts'
import {openAuthCallback} from './bot-service-oauth.mts'

interface GoogleSelection { choices: string, grantedScopes: string | null }
interface GoogleAccount extends GoogleSelection {
  email: string
  subject: string
  revision: string
  state: string
  secret: Uint8Array
}
interface GoogleClient { project_id: string, client_id: string, client_secret: string }
interface GoogleCredential { client: GoogleClient, refresh: string, access: string, expiresAt: number }
interface GoogleToken { access_token?: string, refresh_token?: string, expires_in?: number, scope?: string }
interface GoogleUser { email: string, email_verified: boolean, sub: string }
interface GoogleLogin { choices: GoogleChoice[], controller: AbortController, signal: AbortSignal, url: string | null }

function choicesOf(row: GoogleSelection): GoogleChoice[] {
  return JSON.parse(row.choices)
}
function httpStatus(error: unknown) {
  return error && typeof error === 'object' && 'httpStatus' in error ? error.httpStatus : undefined
}
const queryText = (value: unknown): value is string | null | undefined => value == null || typeof value === 'string' && value.length<=1000

import {googleFileTools,hasGoogleScope} from './google/google-file-tools.mts'

const scopes={gmail:['gmail.readonly'],calendar:['calendar.readonly'],files:['drive','documents','spreadsheets']}
const apis={gmail:['gmail.googleapis.com'],calendar:['calendar-json.googleapis.com'],files:['drive.googleapis.com','docs.googleapis.com','sheets.googleapis.com']}
const baseScope='https://www.googleapis.com/auth/'
function accountScopes(row: GoogleSelection): string[] {
  return row.grantedScopes ? JSON.parse(row.grantedScopes) : choicesOf(row).flatMap(c=>c==='files' ? ['drive.readonly'] : scopes[c] || [])
}

const ended=new Set(['invalid_grant','invalid_client','deleted_client','unauthorized_client','admin_policy_enforced','org_internal'])
const actions={gmail_list:'gmail',gmail_read:'gmail',calendar_list:'calendar',calendar_events:'calendar',drive_search:'files',drive_get:'files'} satisfies Record<string, GoogleChoice>
function googleRequest(action: string, key?: string | null, text?: string | null) {
  const query=new URLSearchParams()
  const id=encodeURIComponent(key || '')
  let path
  if (['gmail_read','drive_get'].includes(action) && !id) throw new Error('请提供 Google 返回的资源 ID。')
  switch(action) {
    case 'gmail_list': path='https://gmail.googleapis.com/gmail/v1/users/me/messages';query.set('q',text || '');query.set('maxResults','20');break
    case 'gmail_read': path='https://gmail.googleapis.com/gmail/v1/users/me/messages/'+id;query.set('format','metadata');query.set('fields','id,threadId,labelIds,snippet,payload/headers');break
    case 'calendar_list': path='https://www.googleapis.com/calendar/v3/users/me/calendarList';query.set('maxResults','50');break
    case 'calendar_events': path='https://www.googleapis.com/calendar/v3/calendars/'+(id || 'primary')+'/events';query.set('q',text || '');query.set('timeMin',new Date().toISOString());query.set('singleEvents','true');query.set('orderBy','startTime');query.set('maxResults','20');break
    case 'drive_search': path='https://www.googleapis.com/drive/v3/files';query.set('q',"trashed = false"+(text ? " and name contains '"+text.replaceAll('\\','\\\\').replaceAll("'","\\'")+"'" : ''));query.set('pageSize','20');query.set('fields','nextPageToken,files(id,name,mimeType,modifiedTime,webViewLink)');break
    case 'drive_get': path='https://www.googleapis.com/drive/v3/files/'+id;query.set('fields','id,name,description,mimeType,modifiedTime,webViewLink,parents');break
    default: throw new Error('未知的 Google 服务。')
  }
  return path+'?'+query
}
export class BotGoogle {
  readonly host: ServiceAccess
  readonly db: Database
  readonly secrets: SecretStorage
  readonly send: ServiceRequest
  readonly pending: Map<string, GoogleLogin>
  readonly refreshes: Map<string, Promise<string>>

  constructor(services: ServiceAccess) {
    this.host=services
    this.db=services.db
    this.secrets=services.secrets
    this.send=serviceFetch(null,services.send)
    this.pending=new Map()
    this.refreshes=new Map()
    this.db.db.exec(`
      CREATE TABLE IF NOT EXISTS bot_google_client(slot INTEGER PRIMARY KEY CHECK(slot=1), revision TEXT NOT NULL,secret BLOB NOT NULL);
      CREATE TABLE IF NOT EXISTS bot_google_accounts(email TEXT PRIMARY KEY,subject TEXT NOT NULL,revision TEXT NOT NULL,choices TEXT NOT NULL,secret BLOB NOT NULL,state TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS bot_google_bindings(botId TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,email TEXT NOT NULL REFERENCES bot_google_accounts(email) ON DELETE CASCADE,PRIMARY KEY(botId,email));
    `)
    if (!this.db.all('PRAGMA table_info(bot_google_accounts)').some(c=>c.name==='grantedScopes'))
      this.db.db.exec('ALTER TABLE bot_google_accounts ADD COLUMN grantedScopes TEXT')
  }
  seal(value: object) {return this.secrets.seal(JSON.stringify(value))}
  open<T extends object>(row: { secret: Uint8Array }): T {return JSON.parse(this.secrets.unseal(row.secret))}
  async json<T = unknown>(url: string | URL, init: RequestInit): Promise<T> {
    const response=await this.send(url,init)
    const body=await limitedBytes(response.body,1024*1024)
    let data: T & { error?: string | { status?: string } }
    try {data=body.length ? JSON.parse(body.toString('utf8')) : {}} catch {throw new Error('Google 返回了无效的响应。')}
    if (!response.ok) {
      const code=typeof data.error==='string' ? data.error : data.error?.status
      const error=new Error(ended.has(code || '') ? 'Google 授权已失效，请重新登录。' : 'Google 服务请求失败（HTTP '+response.status+'）。')
      throw Object.assign(error,{refusal:code,httpStatus:response.status})
    }
    return data
  }
  form(path: string, params: Record<string, string>, signal: AbortSignal) {return this.json<GoogleToken>('https://oauth2.googleapis.com/'+path,{method:'POST',body:new URLSearchParams(params),signal})}
  status(id: string) {
    const c=this.db.get<{ secret: Uint8Array }>('SELECT secret FROM bot_google_client')
    const accounts=this.db.all<Pick<GoogleAccount, 'email' | 'choices' | 'grantedScopes' | 'state'> & { selected: number }>('SELECT a.email,a.choices,a.grantedScopes,a.state,b.botId IS NOT NULL AS selected FROM bot_google_accounts a LEFT JOIN bot_google_bindings b ON b.email=a.email AND b.botId=? ORDER BY a.email',id)
    const trip=this.pending.get(id)
    return {pending:!!trip,...(trip && {pendingChoices:trip.choices}),canReopen:!!trip?.url && !trip.signal.aborted,project:c ? this.open<GoogleClient>(c).project_id : '',accounts:accounts.map(r=>{
      const choices=choicesOf(r), granted=accountScopes(r)
      const filesAccess=scopes.files.every(s=>granted.includes(s)) ? 'write' : scopes.files.some(s=>granted.includes(s)) ? 'partial' : 'read'
      return {email:r.email,state:r.state,choices,selected:!!r.selected,...(choices.includes('files') && {filesAccess})}
    })}
  }
  clientPage(step: GoogleSetupStep='client', choices: GoogleChoice[]=[]) {
    const paths={project:'/projectcreate',apis:'/apis/enableflow',branding:'/auth/overview',audience:'/auth/audience',client:'/auth/clients/create'}
    if(step==='signIn') {
      const login=new URL('https://accounts.google.com/AccountChooser')
      login.searchParams.set('continue','https://console.cloud.google.com'+paths.client)
      return this.host.open(login.href)
    }
    if(!Object.hasOwn(paths,step))throw new Error('未知的 Google Cloud 设置步骤。')
    const url=new URL(paths[step],'https://console.cloud.google.com')
    if(step==='apis') {
      if(!Array.isArray(choices) || !choices.length || choices.some(c=>!Object.hasOwn(apis,c)))throw new Error('请选择需要启用的 Google 服务。')
      url.searchParams.set('apiid',[...new Set(choices.flatMap(c=>apis[c]))].join(','))
    }
    const client=this.db.get<{ secret: Uint8Array }>('SELECT secret FROM bot_google_client')
    if(client && step!=='project')url.searchParams.set('project',this.open<GoogleClient>(client).project_id)
    return this.host.open(url.href)
  }
  reopen(id: string) {
    this.host.checkBot(id)
    const trip=this.pending.get(id)
    if(!trip?.url || trip.signal.aborted)throw new Error('没有可重新打开的 Google 授权页。')
    return this.host.open(trip.url)
  }
  setClient(json: string) {
    if (typeof json!=='string' || json.length>32768) throw new Error('请选择 Google Cloud 的桌面应用 OAuth 客户端 JSON。')
    const c: GoogleClient | undefined=JSON.parse(json)?.installed
    if (!c || !/^[\w.-]+\.apps\.googleusercontent\.com$/.test(c.client_id) || typeof c.client_secret!=='string' || !c.client_secret.trim() ||
      typeof c.project_id!=='string' || !c.project_id.trim()) throw new Error('请选择 Google Cloud 的桌面应用 OAuth 客户端 JSON。')
    this.db.run('INSERT OR REPLACE INTO bot_google_client VALUES(1,?,?)',randomUUID(),this.seal({project_id:c.project_id,client_id:c.client_id,client_secret:c.client_secret}))
  }
  async signIn(id: string, choices: GoogleChoice[], hint='') {
    this.host.checkBot(id)
    if (!Array.isArray(choices) || !choices.length || choices.some(k=>!Object.hasOwn(scopes,k))) throw new Error('请选择允许使用的 Google 服务。')
    const stored=this.db.get<{ revision: string, secret: Uint8Array }>('SELECT * FROM bot_google_client')
    const previous=hint && this.db.get<GoogleAccount>('SELECT * FROM bot_google_accounts WHERE email=?',hint)
    if (!stored || (hint && !previous)) throw new Error('请先设置 Google Desktop OAuth 客户端并确认要连接的账号。')
    const client=previous ? this.open<Pick<GoogleCredential, 'client'>>(previous).client : this.open<GoogleClient>(stored)
    const requested=[...new Set([...choices.flatMap(k=>scopes[k]),...(previous ? accountScopes(previous) : [])])]
    choices=[...new Set([...choices,...(previous ? choicesOf(previous) : [])])]
    this.secrets.requireStorage()
    this.pending.get(id)?.controller.abort()
    const ctl=new AbortController()
    const signal=AbortSignal.any([this.host.controller.signal,ctl.signal,AbortSignal.timeout(5*60_000)])
    const trip: GoogleLogin={controller:ctl,signal,choices,url:null}
    this.pending.set(id,trip)
    let callback
    try {
      callback=await openAuthCallback(signal)
      const state=randomBytes(32).toString('base64url'),verifier=randomBytes(48).toString('base64url')
      const url=new URL('https://accounts.google.com/o/oauth2/v2/auth')
      url.search=new URLSearchParams({client_id:client.client_id,redirect_uri:callback.redirectUri,response_type:'code',
        scope:['openid','email',...requested.map(s=>baseScope+s)].join(' '),include_granted_scopes:'true',state,
        code_challenge:createHash('sha256').update(verifier).digest('base64url'),code_challenge_method:'S256',
        access_type:'offline',prompt:'select_account consent',...(hint && {login_hint:hint})}).toString()
      signal.throwIfAborted()
      trip.url=url.href
      const [code]=await Promise.all([callback.read(state,'https://accounts.google.com',()=>{trip.url=null}),this.host.open(url.href)])
      const grant=await this.form('token',{client_id:client.client_id,client_secret:client.client_secret,code,code_verifier:verifier,redirect_uri:callback.redirectUri,grant_type:'authorization_code'},signal)
      if (!grant.refresh_token || !grant.access_token) throw new Error('Google 未返回可持续使用的授权。')
      const who=await this.json<GoogleUser>('https://openidconnect.googleapis.com/v1/userinfo',{headers:{authorization:'Bearer '+grant.access_token},signal})
      const email=who.email?.trim().toLowerCase()
      if (!email || who.email_verified!==true || typeof who.sub!=='string' || !who.sub || (hint && email!==hint)) throw new Error('Google 返回的账号与此次选择不符。')
      const granted=new Set(String(grant.scope || '').split(' '))
      const grantedScopes=requested.filter(s=>granted.has(baseScope+s))
      if(choices.includes('files') && granted.has(baseScope+'drive.readonly') && !grantedScopes.includes('drive.readonly'))grantedScopes.push('drive.readonly')
      choices=choices.filter(c=>[...scopes[c],...(c==='files' ? ['drive.readonly'] : [])].some(s=>grantedScopes.includes(s)))
      if (!choices.length) throw new Error('Google 未授权所选服务。')
      signal.throwIfAborted()
      const exists=this.db.get<Pick<GoogleAccount, 'subject' | 'revision'>>('SELECT subject,revision FROM bot_google_accounts WHERE email=?',email)
      if ((exists && exists.subject!==who.sub) || (previous && exists?.revision!==previous.revision) ||
          this.db.get<{ revision: string }>('SELECT revision FROM bot_google_client')?.revision!==stored.revision) throw new Error('登录期间 Google 账号或客户端发生变化，请重试。')
      const secret=this.seal({client,refresh:grant.refresh_token,access:grant.access_token,expiresAt:Date.now()+Number(grant.expires_in || 3600)*1000})
      this.db.transaction(()=>{
        this.db.run(`INSERT INTO bot_google_accounts(email,subject,revision,choices,secret,state,grantedScopes) VALUES(?,?,?,?,?,'connected',?) ON CONFLICT(email) DO UPDATE SET
          revision=excluded.revision,choices=excluded.choices,secret=excluded.secret,state='connected',grantedScopes=excluded.grantedScopes`,email,who.sub,randomUUID(),JSON.stringify(choices),secret,JSON.stringify(grantedScopes))
        this.bind(id,email,true)
      })
    } finally {callback?.close();if(this.pending.get(id)===trip)this.pending.delete(id)}
  }
  bind(id: string, email: string, enabled: boolean) {
    if (enabled) {
      this.host.checkBot(id)
      if (!this.db.get("SELECT 1 FROM bot_google_accounts WHERE email=? AND state='connected'",email)) throw new Error('请选择已登录的 Google 账号。')
      this.db.run('INSERT OR IGNORE INTO bot_google_bindings VALUES(?,?)',id,email)
    } else this.db.run('DELETE FROM bot_google_bindings WHERE botId=? AND email=?',id,email)
  }
  async signOut(email: string) {
    const account=this.db.get<GoogleAccount>('SELECT * FROM bot_google_accounts WHERE email=?',email)
    if (!account || account.state!=='connected') return
    const value=this.open<GoogleCredential>(account)
    await this.form('revoke',{token:value.refresh},this.host.controller.signal).catch(error=>{if(error.refusal!=='invalid_token')throw error})
    this.expire(account,value)
  }
  expire(account: GoogleAccount, value: GoogleCredential) {
    this.db.run("UPDATE bot_google_accounts SET revision=?,state='reconnect',secret=? WHERE revision=?",randomUUID(),this.seal({client:value.client}),account.revision)
  }
  async token(account: GoogleAccount, force: boolean, signal: AbortSignal): Promise<string> {
    const old=this.open<GoogleCredential>(account)
    if (!force && old.access && old.expiresAt>Date.now()+30000) return old.access
    if (this.refreshes.has(account.revision)) return this.refreshes.get(account.revision)!
    const promise=(async()=>{
      let result
      try {result=await this.form('token',{grant_type:'refresh_token',refresh_token:old.refresh,client_id:old.client.client_id,client_secret:old.client.client_secret},signal)}
      catch(error){if (error && typeof error === 'object' && 'refusal' in error && typeof error.refusal==='string' && ended.has(error.refusal))this.expire(account,old);throw error}
      if (!result.access_token) throw new Error('Google 未返回访问令牌。')
      const secret=this.seal({...old,access:result.access_token,refresh:result.refresh_token || old.refresh,expiresAt:Date.now()+Number(result.expires_in || 3600)*1000})
      if (!this.db.run('UPDATE bot_google_accounts SET secret=? WHERE revision=?',secret,account.revision).changes) throw new Error('Google 账号授权已更改。')
      return result.access_token
    })()
    this.refreshes.set(account.revision,promise)
    try{return await promise}finally{this.refreshes.delete(account.revision)}
  }
  bound(id: string, email: string) {
    return this.db.get<GoogleAccount>("SELECT a.* FROM bot_google_accounts a JOIN bot_google_bindings b ON b.email=a.email WHERE b.botId=? AND a.email=? AND state='connected'",id,email)
  }
  async request(id: string, account: GoogleAccount, verify: () => void, signal: AbortSignal, url: string | URL, init: RequestInit={}) {
    const check=()=>{
      verify()
      if(this.bound(id,account.email)?.revision!==account.revision)throw new Error('Google 授权已更改。')
    }
    const fetchWith=async (force: boolean)=>{
      check()
      const token=await this.token(account,force,signal)
      check()
      return this.json(url,{...init,headers:{...init.headers,authorization:'Bearer '+token},signal})
    }
    try{return await fetchWith(false)}catch(error){if(httpStatus(error)!==401)throw error;return fetchWith(true)}
  }
  async query(id: string, {account:email, action, id:key, query}: Record<string, unknown>, verify: () => void, signal: AbortSignal) {
    if (typeof action!=='string' || !hasKey(actions,action) || typeof email!=='string' || !queryText(email) || !queryText(key) || !queryText(query)) throw new Error('无效的 Google 查询。')
    const account=this.bound(id,email)
    if (!account || !choicesOf(account).includes(actions[action]) ||
        (actions[action]==='files' && !hasGoogleScope(accountScopes(account),'driveRead'))) throw new Error('此 Bot 未获准使用该 Google 账号或服务。')
    return this.request(id,account,verify,signal,googleRequest(action,key,query))
  }
  fileOperation(id: string, email: string, scopes: string[], operation: (api: GoogleFileApi) => Promise<unknown>, verify: () => void, signal: AbortSignal) {
    const account=this.bound(id,email)
    if(!account || !scopes.every(s=>hasGoogleScope(accountScopes(account),s)))throw new Error('此 Bot 未获准使用该 Google 账号或服务。')
    const request=(url: string | URL, init?: RequestInit)=>this.request(id,account,verify,signal,url,init)
    return operation({email,
      get:async(_,url,read)=>read(await request(url)),
      find:async(_,url,read)=>{try{return read(await request(url))}catch(error){if(httpStatus(error)===404)return null;throw error}},
      send:async(_,{method,url,json,raw},read)=>read(await request(url,{method,
        headers:{'content-type':raw?.contentType || 'application/json'},body:raw?.body ?? JSON.stringify(json)}))
    })
  }
  tool(id: string, verify: () => void, signal: AbortSignal, {readOnly=false}={}): HostTool[] {
    const accounts=this.db.all<GoogleSelection & { email: string }>("SELECT a.email,a.choices,a.grantedScopes FROM bot_google_accounts a JOIN bot_google_bindings b ON b.email=a.email WHERE b.botId=? AND state='connected' ORDER BY b.rowid",id)
      .map(row=>({...row,scopes:accountScopes(row)}))
    if (!accounts.length) return []
    const available=[...new Set(accounts.flatMap(r=>choicesOf(r).filter(c=>c!=='files' || hasGoogleScope(r.scopes,'driveRead'))))]
    const reads: HostTool[]=available.length ? [{definition:{name:'bot_google_read',description:'Read the signed-in owner’s selected Gmail messages, calendars, upcoming events or Drive files. Pass the address of an account assigned to this bot.',
      inputSchema:{type:'object',additionalProperties:false,required:['account','action'],properties:{account:{type:'string',enum:accounts.map(r=>r.email)},action:{type:'string',enum:Object.entries(actions).flatMap(([key,choice])=>available.includes(choice)?[key]:[])},id:{type:'string'},query:{type:'string'}}}},
      call:args=>{verify();return this.query(id,args,verify,signal)}}] : []
    const run: RunGoogleFileTool = (email,scopes,operation)=>this.fileOperation(id,email,scopes,operation,verify,signal)
    return [...reads,...googleFileTools(accounts,run,readOnly)]
  }
}
