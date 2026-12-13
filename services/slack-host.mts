// Only the desktop API takes an owner's bearer. Slack callbacks
// are separately bound to an installation attempt or to the destination app's signing secret.
import {createCipheriv,createDecipheriv,createHash,createHmac,randomBytes,timingSafeEqual} from 'node:crypto'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import {resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {
  appManifest, slackApi, slackBotScopes, SlackFailure, type SlackCredentials, type SlackResponses,
} from './slack-platform.mts'

export interface SlackHostOptions {
  databasePath: string
  publicOrigin: string
  accessToken: string
  additionalOwners?: Record<string, string>
  encryptionKey: Buffer
  slackFetch?: typeof fetch
  now?: () => number
}

// Public desktop/host payloads. No grant tokens, app credentials or database
// rows cross this boundary, including when a second owner helps install a Bot.
export type SlackPostingIdentity = 'computer' | 'person'
export interface SlackGrant {
  teamId: string
  teamName?: string
}
export interface SlackInstallState extends SlackGrant {
  state: 'installed' | 'created' | 'uncertain' | 'grant_expired' | 'not_created'
  appId?: string
  botUserId?: string
  installerUserId?: string
  installerName?: string
  postAs?: SlackPostingIdentity
  postAsPending?: SlackPostingIdentity
  poster?: Poster
  computerName?: string
  oauthFailure?: string
}
export interface SlackInboxEvent {
  teamId: string
  appId: string
  id: string
  channel: string
  sender: string
  ts: string
  threadTs?: string
  text: string
  name?: string
  channelName?: string
  group?: boolean
  mentioned?: boolean
  external?: boolean
}
export interface SlackPost {
  v: 1
  teamId: string
  channel: string
  threadTs?: string
  clientMessageId: string
  text: string
  author: 'host' | 'bot'
}

interface AppRow {
  bot: string
  team: string
  id: string | null
  name: string
  computer: string
  owner: string
  grantOwner: string
  creds: string | null
  ready: number
  state: SlackInstallState['state']
  token: string | null
  botUser: string | null
  installer: string | null
  poster: string | null
  teamName: string | null
  postAs: SlackPostingIdentity
  failure: string | null
  pending: string | null
  expires: number | null
  choice: SlackPostingIdentity | null
  initial: string | null
  initialExpires: number | null
}
interface GrantRow {team: string; user: string; creds: string}
interface HandoffRow {team: string; bot: string; expires: number; name: string; computer: string}
interface Grant {token: string; refresh: string; exp: number}
interface Poster {name: string; avatarUrl?: string}
interface SlackEvent {
  type?: string
  tokens?: {bot?: string[]}
  bot_id?: string
  user?: string
  user_team?: string
  channel?: string
  ts?: string
  thread_ts?: string
  subtype?: string
  text?: string
}

const ttl=30*60*1000
const slackId=(value: unknown,kind: string): value is string =>typeof value==='string' && new RegExp('^['+kind+'][A-Z0-9]{1,63}$').test(value)
const ts=(value: unknown): value is string =>typeof value==='string' && /^\d{1,18}\.\d{1,8}$/.test(value)
const hash=(value: string)=>createHash('sha256').update(value).digest()
const digest=(value: string)=>hash(value).toString('hex')
function requireValue(value: unknown,code='invalid_request',status=400): asserts value {if(!value)throw new SlackFailure(code,status)}
function safeText(value: unknown,max: number): value is string {return typeof value==='string' && !!value.trim() && value.length<=max}
async function rawBody(req: IncomingMessage) {
  let size=0
  const parts: Buffer[]=[]
  for await (const part of req) {size+=part.length;requireValue(size<=1024*1024,'body_too_large',413);parts.push(part)}
  return Buffer.concat(parts)
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
function json(bytes: Buffer): Record<string, unknown> {
  try {
    const result: unknown=JSON.parse(bytes.toString('utf8'))
    if(isRecord(result))return result
  } catch {}
  throw new SlackFailure('invalid_json')
}
function reply(res: ServerResponse,status: number,data: unknown) {
  const text=typeof data==='string'
  res.writeHead(status,{'content-type':text?'text/plain; charset=utf-8':'application/json','cache-control':'no-store','referrer-policy':'no-referrer','x-content-type-options':'nosniff'})
  res.end(text?data:JSON.stringify(data))
}
export function createSlackHost({databasePath,publicOrigin,accessToken,additionalOwners={},encryptionKey,slackFetch=fetch,now=Date.now}: SlackHostOptions) {
  const base=new URL(publicOrigin)
  requireValue(base.protocol==='https:' && base.href===base.origin+'/' && !base.username && !base.password,'HTTPS origin required')
  requireValue(typeof accessToken==='string' && accessToken.length>=32 && Buffer.isBuffer(encryptionKey) && encryptionKey.length===32,'Dedicated owner token and 32-byte encryption key required')
  const owners=Object.entries({owner:accessToken,...additionalOwners})
  requireValue(owners.every(([name,token])=>/^[a-zA-Z0-9_-]{1,64}$/.test(name) && typeof token==='string' && token.length>=32)
    && !Object.hasOwn(additionalOwners,'owner') && new Set(owners.map(([,token])=>token)).size===owners.length,'invalid_owner_tokens')
  const authorized=owners.map(([name,token])=>[name,hash('Bearer '+token)] as const)
  const db=new DatabaseSync(databasePath)
  db.exec(`PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS grants(principal TEXT NOT NULL,team TEXT NOT NULL,user TEXT NOT NULL,creds TEXT NOT NULL,PRIMARY KEY(principal,team));
    CREATE TABLE IF NOT EXISTS apps(bot TEXT NOT NULL,team TEXT NOT NULL,id TEXT UNIQUE,name TEXT NOT NULL,computer TEXT NOT NULL,
      owner TEXT NOT NULL,grantOwner TEXT NOT NULL,creds TEXT,ready INTEGER NOT NULL DEFAULT 0,state TEXT NOT NULL,token TEXT,botUser TEXT,installer TEXT,poster TEXT,teamName TEXT,
      postAs TEXT NOT NULL DEFAULT 'computer',failure TEXT,pending TEXT,expires INTEGER,choice TEXT,initial TEXT,initialExpires INTEGER,PRIMARY KEY(bot,team));
    CREATE TABLE IF NOT EXISTS handoffs(code TEXT PRIMARY KEY,bot TEXT NOT NULL,team TEXT NOT NULL,expires INTEGER NOT NULL,name TEXT NOT NULL,computer TEXT NOT NULL,UNIQUE(bot,team));
    CREATE TABLE IF NOT EXISTS events(app TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE,id TEXT NOT NULL,data TEXT NOT NULL,acked INTEGER DEFAULT 0,at INTEGER NOT NULL,PRIMARY KEY(app,id));
    CREATE TABLE IF NOT EXISTS threads(app TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE,channel TEXT NOT NULL,thread TEXT NOT NULL,PRIMARY KEY(app,channel,thread));
    CREATE TABLE IF NOT EXISTS posts(app TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE,id TEXT NOT NULL,bodyHash TEXT NOT NULL,ts TEXT,PRIMARY KEY(app,id));`)
  const run=(sql: string,...args: SQLInputValue[])=>db.prepare(sql).run(...args)
  // node:sqlite does not infer row types from a prepared statement. All query
  // text and the corresponding schema are private to this service.
  function get<T extends object = object>(sql: string,...args: SQLInputValue[]) {
    return db.prepare(sql).get(...args) as T | undefined
  }
  function all<T extends object>(sql: string,...args: SQLInputValue[]) {
    return db.prepare(sql).all(...args) as T[]
  }
  const lanes=new Map<string, Promise<unknown>>()
  async function serial<T>(key: string,fn: ()=>T | Promise<T>) {
    const prev=lanes.get(key) || Promise.resolve()
    const active=prev.catch(()=>{}).then(fn)
    lanes.set(key,active)
    try{return await active}finally{if(lanes.get(key)===active)lanes.delete(key)}
  }
  function seal(ctx: string,value: unknown) {
    const nonce=randomBytes(12),cipher=createCipheriv('aes-256-gcm',encryptionKey,nonce)
    cipher.setAAD(Buffer.from(ctx))
    const body=Buffer.concat([cipher.update(JSON.stringify(value),'utf8'),cipher.final()])
    return Buffer.concat([nonce,cipher.getAuthTag(),body]).toString('base64')
  }
  function unseal<T>(ctx: string,value: string | null): T {
    requireValue(value,'not_installed',409)
    const buf=Buffer.from(value,'base64'),cipher=createDecipheriv('aes-256-gcm',encryptionKey,buf.subarray(0,12))
    cipher.setAuthTag(buf.subarray(12,28));cipher.setAAD(Buffer.from(ctx))
    return JSON.parse(Buffer.concat([cipher.update(buf.subarray(28)),cipher.final()]).toString('utf8'))
  }
  const call=slackApi(slackFetch)
  const app=(bot: string,team: string)=>get<AppRow>('SELECT * FROM apps WHERE bot=? AND team=?',bot,team)
  const appCreds=(a: AppRow)=>unseal<SlackCredentials>('app:'+a.id,a.creds)
  const botToken=(a: AppRow)=>unseal<string>('bot:'+a.id,a.token)
  async function rotate(principal: string,refresh: string,expected?: GrantRow) {
    const grant=await call('tooling.tokens.rotate',{refresh_token:refresh})
    requireValue(slackId(grant.team_id,'T') && slackId(grant.user_id,'UW') && grant.token && grant.refresh_token && Number.isFinite(grant.exp),'invalid_workspace_grant')
    requireValue(!expected || expected.team===grant.team_id && expected.user===grant.user_id,'grant_identity_changed')
    const packed=seal('grant:'+principal+':'+grant.team_id,{token:grant.token,refresh:grant.refresh_token,exp:grant.exp})
    run('INSERT INTO grants VALUES(?,?,?,?) ON CONFLICT(principal,team) DO UPDATE SET user=excluded.user,creds=excluded.creds',principal,grant.team_id,grant.user_id,packed)
    return {teamId:grant.team_id,token:grant.token,user:grant.user_id}
  }
  async function configuration(principal: string,team: string) {
    const row=get<GrantRow>('SELECT * FROM grants WHERE principal=? AND team=?',principal,team)
    requireValue(row,'grant_expired',409)
    const g=unseal<Grant>('grant:'+principal+':'+team,row.creds)
    if(g.exp*1000>now()+30000)return {token:g.token,user:row.user}
    try{return await rotate(principal,g.refresh,row)}catch(e){
      if(e instanceof Error && ['invalid_refresh_token','token_revoked','invalid_auth'].includes(e.message)){
        run('DELETE FROM grants WHERE principal=? AND team=? AND creds=?',principal,team,row.creds)
        throw new SlackFailure('grant_expired',409)
      }
      throw e
    }
  }
  function state(a: AppRow): SlackInstallState {
    const installed=!!a.token
    const s: SlackInstallState={teamId:a.team,state:installed?'installed':(!get('SELECT 1 FROM grants WHERE principal=? AND team=?',a.grantOwner,a.team)?'grant_expired':a.state),...(a.id&&{appId:a.id})}
    if(a.failure)s.oauthFailure=a.failure
    if(installed) {
      requireValue(a.poster && a.botUser && a.installer,'not_installed',409)
      const poster: Poster = JSON.parse(a.poster)
      return {...s,botUserId:a.botUser,installerUserId:a.installer,teamName:a.teamName ?? undefined,installerName:poster.name,
        poster,computerName:a.computer,postAs:a.postAs,...(a.choice && a.expires && a.expires>now() && {postAsPending:a.choice})}
    }
    return s
  }
  function installLink(a: AppRow | undefined,choice: SlackPostingIdentity | null=null) {
    requireValue(a?.id,'unknown_installation',404)
    const nonce=randomBytes(32).toString('base64url'),expiresAt=now()+ttl
    run('UPDATE apps SET pending=?,expires=?,choice=?,initial=NULL,initialExpires=NULL,failure=NULL WHERE id=?',digest(nonce),expiresAt,choice,a.id)
    const u=new URL('https://slack.com/oauth/v2/authorize')
    u.search=new URLSearchParams({client_id:appCreds(a).client_id,scope:slackBotScopes.join(','),redirect_uri:base.origin+'/slack/oauth/callback',state:nonce,team:a.team}).toString()
    return {appId:a.id,authorizeUrl:u.href,expiresAt}
  }
  async function install(principal: string,bot: string,p: Record<string,unknown>) {
    const team=p.teamId
    requireValue(slackId(team,'T') && safeText(p.name,120),'invalid_app')
    const name=Array.from(p.name.trim()).slice(0,35).join('')
    let a=app(bot,team)
    requireValue(!(a && !a.id && a.state==='uncertain') || p.confirmRecreate===true,'confirm_recreate',409)
    const grantOwner=a?.id?a.grantOwner:principal
    const creds=await configuration(grantOwner,team)
    if(!a?.id){
      run("INSERT INTO apps(bot,team,name,computer,owner,grantOwner,state) VALUES(?,?,?,?,?,?,'uncertain') ON CONFLICT(bot,team) DO UPDATE SET owner=excluded.owner,grantOwner=excluded.grantOwner,state='uncertain'",bot,team,name,String(p.computerName||'BoTeam').slice(0,100),creds.user,grantOwner)
      let created: SlackResponses['apps.manifest.create']
      try {
        created=await call('apps.manifest.create',{manifest:appManifest(name,base.origin)},creds.token)
      } catch(error) {
        if(error instanceof SlackFailure && (error.status===400 || error.status===429)) {
          run("UPDATE apps SET state='not_created' WHERE bot=? AND team=? AND id IS NULL",bot,team)
        }
        throw error
      }
      requireValue(slackId(created.app_id,'A') && created.credentials?.client_id && created.credentials.client_secret && created.credentials.signing_secret,'manifest_incomplete',502)
      run("UPDATE apps SET id=?,creds=?,state='uncertain' WHERE bot=? AND team=?",created.app_id,seal('app:'+created.app_id,created.credentials),bot,team)
      a=app(bot,team)
    }
    requireValue(a?.id,'unknown_installation',404)
    if(!a.ready){
      await call('apps.manifest.update',{app_id:a.id,manifest:appManifest(a.name,base.origin,a.id)},creds.token)
      run("UPDATE apps SET ready=1,state='created' WHERE id=?",a.id)
    }
    return installLink(app(bot,team))
  }
  async function callback(u: URL) {
    const nonce=u.searchParams.get('state')
    requireValue(safeText(nonce,128),'invalid_state')
    const a=get<AppRow>('SELECT * FROM apps WHERE pending=?',digest(nonce))
    requireValue(a && a.expires && a.expires>now(),'expired_install_link',410)
    return serial(a.team,async()=>{
      const row=app(a.bot,a.team)
      requireValue(row && row.pending===digest(nonce) && row.expires && row.expires>now(),'expired_install_link',410)
      run('UPDATE apps SET pending=NULL,choice=NULL,expires=NULL WHERE id=?',a.id)
      requireValue(!u.searchParams.has('error') && safeText(u.searchParams.get('code'),4096),'slack_approval_cancelled')
      const cred=appCreds(row)
      const grant=await call('oauth.v2.access',{client_id:cred.client_id,client_secret:cred.client_secret,code:u.searchParams.get('code'),redirect_uri:base.origin+'/slack/oauth/callback'})
      requireValue(grant.app_id===row.id && grant.team?.id===row.team && grant.access_token && slackId(grant.bot_user_id,'UW'),'wrong_installation')
      if(grant.authed_user?.id!==(row.installer || row.owner)){
        run("UPDATE apps SET failure='other_user' WHERE id=?",row.id)
        throw new SlackFailure('other_user',403)
      }
      const scopes=new Set(String(grant.scope||'').split(','))
      requireValue(slackBotScopes.every(s=>scopes.has(s)),'missing_scopes')
      const {user}=await call('users.info',{user:grant.authed_user.id},grant.access_token)
      requireValue(user?.id===grant.authed_user.id && !user.deleted && !user.is_bot,'installer_not_found')
      const profile=user.profile||{}
      const poster: Poster={name:profile.display_name||profile.real_name||user.real_name||user.name||user.id}
      if(/^https:\/\//.test(profile.image_192||profile.image_72||''))poster.avatarUrl=profile.image_192||profile.image_72
      run(`UPDATE apps SET token=?,botUser=?,installer=?,poster=?,teamName=?,postAs=?,initial=?,initialExpires=?,failure=NULL,state='installed' WHERE id=?`,
        seal('bot:'+row.id,grant.access_token),grant.bot_user_id,user.id,JSON.stringify(poster),grant.team.name||row.team,
        row.choice || row.postAs,!row.token?digest(nonce):null,!row.token?now()+ttl:null,row.id)
      return 'Slack 授权已完成，可以回到 BoTeam。'
    })
  }
  async function incoming(id: string,req: IncomingMessage,raw: Buffer) {
    const a=get<AppRow>('SELECT * FROM apps WHERE id=?',id)
    requireValue(a?.creds,'unknown_app',404)
    const time=req.headers['x-slack-request-timestamp'],sig=req.headers['x-slack-signature']
    requireValue(typeof time==='string' && typeof sig==='string' && /^\d{10}$/.test(time) && Math.abs(now()/1000-Number(time))<=300 && /^v0=[a-f0-9]{64}$/.test(sig),'invalid_signature',401)
    const expected='v0='+createHmac('sha256',appCreds(a).signing_secret).update('v0:'+time+':').update(raw).digest('hex')
    requireValue(timingSafeEqual(Buffer.from(expected),Buffer.from(sig)),'invalid_signature',401)
    const p=json(raw)
    if(p.type==='url_verification')return {challenge:p.challenge}
    requireValue(p.api_app_id===id && p.team_id===a.team && p.type==='event_callback' && safeText(p.event_id,256),'invalid_event')
    if(!a.token)return {}
    const m: SlackEvent = isRecord(p.event) ? p.event : {}
    if(m.type==='app_uninstalled' || (m.type==='tokens_revoked' && a.botUser && m.tokens?.bot?.includes(a.botUser))){
      run("UPDATE apps SET token=NULL,state='created',pending=NULL,initial=NULL,choice=NULL WHERE id=?",id)
      run('DELETE FROM events WHERE app=?',id);run('DELETE FROM threads WHERE app=?',id)
      return {}
    }
    if(!['message','app_mention'].includes(m.type ?? '') || m.bot_id || m.user===a.botUser || !slackId(m.user,'UW') || !slackId(m.channel,'CDG') ||
      !ts(m.ts) || (m.thread_ts && !ts(m.thread_ts)) || (m.subtype && m.subtype!=='thread_broadcast') || !safeText(m.text,40000))return {}
    const group=!m.channel.startsWith('D'),thread=m.thread_ts || (group?m.ts:'')
    const mentioned=m.type==='app_mention'||m.text.includes('<@'+a.botUser+'>')
    if(group && !mentioned && !get('SELECT 1 FROM threads WHERE app=? AND channel=? AND thread=?',id,m.channel,thread))return {}
    // Slack may report both app_mention and message.channels for a single message.
    const eventId=m.channel+'/'+m.ts
    const event: SlackInboxEvent={id:eventId,teamId:a.team,appId:id,channel:m.channel,ts:m.ts,threadTs:thread||undefined,sender:m.user,
      text:m.text,group,mentioned,...(m.user_team && m.user_team!==a.team ? {external:true} :
        typeof p.is_ext_shared_channel==='boolean'?{external:p.is_ext_shared_channel}:{})}
    run('INSERT OR IGNORE INTO events(app,id,data,at) VALUES(?,?,?,?)',id,eventId,JSON.stringify(event),now())
    run('INSERT OR IGNORE INTO threads VALUES(?,?,?)',id,m.channel,thread)
    return {}
  }
  function postRequest(teamId: string, raw: Record<string, unknown>): SlackPost {
    const {author, channel, clientMessageId, text} = raw
    const thread = raw.threadTs || ''
    requireValue((author==='host' || author==='bot') && slackId(channel,'CDG') && (thread === '' || ts(thread)) &&
      safeText(clientMessageId,200) && safeText(text,40000),'invalid_post')
    // Earlier desktop clients omitted the version on the same request body.
    return {v:1,teamId,author,channel,clientMessageId,text,...(thread && {threadTs:thread})}
  }
  async function post(a: AppRow,raw: Record<string,unknown>) {
    requireValue(a.token,'not_installed',409)
    const p = postRequest(a.team,raw)
    const thread = p.threadTs || ''
    requireValue(get('SELECT 1 FROM threads WHERE app=? AND channel=? AND thread=?',a.id,p.channel,thread),'unknown_thread',403)
    const key=digest(JSON.stringify([p.author,p.channel,thread,p.text]))
    const prior=get<{bodyHash: string; ts: string | null}>('SELECT * FROM posts WHERE app=? AND id=?',a.id,p.clientMessageId)
    if(prior){requireValue(prior.bodyHash===key,'post_id_reused',409);requireValue(prior.ts,'delivery_unconfirmed',409);return {ts:prior.ts}}
    const msg: Record<string,unknown>={channel:p.channel,thread_ts:p.threadTs,text:p.text}
    if(p.author==='host'){
      requireValue(a.poster,'not_installed',409)
      const person: Poster=JSON.parse(a.poster)
      msg.username=a.postAs==='person'?person.name:a.computer
      if(a.postAs==='person' && person.avatarUrl)msg.icon_url=person.avatarUrl
      if(a.postAs==='computer')msg.icon_emoji=':computer:'
    }
    run('INSERT INTO posts VALUES(?,?,?,NULL)',a.id,p.clientMessageId,key)
    let result: SlackResponses['chat.postMessage']
    try{result=await call('chat.postMessage',msg,botToken(a))}catch(error){
      if(error instanceof SlackFailure && (error.status===400 || error.status===429))run('DELETE FROM posts WHERE app=? AND id=?',a.id,p.clientMessageId)
      throw error
    }
    requireValue(ts(result.ts),'delivery_unconfirmed',502)
    run('UPDATE posts SET ts=? WHERE app=? AND id=?',result.ts,a.id,p.clientMessageId)
    return {ts:result.ts}
  }
  async function api(principal: string,method: string | undefined,path: string,u: URL,p: Record<string,unknown>) {
    if(path==='/v1/slack/grants'){
      if(method==='GET') {const teams=all<SlackGrant>('SELECT team AS teamId FROM grants WHERE principal=? ORDER BY team',principal);return {teams,grants:teams}}
      if(method==='POST'){const {refreshToken}=p;requireValue(safeText(refreshToken,2048) && refreshToken.startsWith('xoxe-'),'invalid_refresh_token')
        return serial('grants',async()=>({teamId:(await rotate(principal,refreshToken)).teamId}))}
    }
    const grantTeam=path.match(/^\/v1\/slack\/grants\/(T[A-Z0-9]+)$/)?.[1]
    if(grantTeam && method==='DELETE')return serial(grantTeam,()=>{run('DELETE FROM grants WHERE principal=? AND team=?',principal,grantTeam);return {}})
    if(path==='/v1/slack/handoffs/redeem' && method==='POST'){
      requireValue(safeText(p.code,128),'invalid_code')
      const key=digest(p.code.trim()),h=get<HandoffRow>('SELECT * FROM handoffs WHERE code=?',key)
      requireValue(h && h.expires>now(),'expired_handoff',410)
      return serial(h.team,async()=>{
        requireValue(get('SELECT 1 FROM grants WHERE principal=? AND team=?',principal,h.team),'grant_expired',409)
        requireValue(run('DELETE FROM handoffs WHERE code=? AND expires>?',key,now()).changes,'expired_handoff',410)
        const link=await install(principal,h.bot,{teamId:h.team,name:h.name,computerName:h.computer})
        return {teamId:h.team,...link}
      })
    }
    const match=path.match(/^\/v1\/bots\/([\w.-]{1,128})\/slack(?:\/(apps|post-as|handoffs|inbox|ack|posts|members))?$/)
    requireValue(match?.[1],'not_found',404)
    const bot=principal+':'+match[1],action=match[2],team=typeof p.teamId==='string' && p.teamId || u.searchParams.get('team')
    if(!action && method==='GET'){const teams=all<AppRow>('SELECT * FROM apps WHERE bot=? ORDER BY rowid',bot).map(state)
      return {...(teams.find(t=>t.teamId===team)||teams[0]||{state:'not_created'}),teams}}
    if(action==='inbox' && method==='GET')return {events:all<{data:string}>('SELECT e.data FROM events e JOIN apps a ON e.app=a.id WHERE a.bot=? AND a.token IS NOT NULL AND e.acked=0 AND (? IS NULL OR a.team=?) ORDER BY e.at,e.rowid LIMIT 100',bot,team || null,team || null).map((r): SlackInboxEvent=>JSON.parse(r.data))}
    requireValue(slackId(team,'T'),'invalid_team')
    return serial(team,async()=>{
      if(action==='handoffs' && method==='DELETE'){
        run('DELETE FROM handoffs WHERE bot=? AND team=?',bot,team)
        return {}
      }
      if(action==='handoffs' && method==='POST'){
        requireValue(safeText(p.name,120),'invalid_app')
        const code=randomBytes(18).toString('base64url'),expiresAt=now()+5*60000
        run('DELETE FROM handoffs WHERE expires<=?',now())
        run('INSERT OR REPLACE INTO handoffs VALUES(?,?,?,?,?,?)',digest(code),bot,team,expiresAt,p.name,String(p.computerName||'BoTeam').slice(0,100))
        return {code,expiresAt}
      }
      if(action==='apps' && method==='POST')return install(principal,bot,p)
      const a=app(bot,team)
      requireValue(a,'unknown_installation',404)
      if(!action && method==='DELETE'){
        if(a.token){const c=appCreds(a)
          try{await call('apps.uninstall',{client_id:c.client_id,client_secret:c.client_secret},botToken(a))}catch(e){if(!(e instanceof Error) || !['invalid_auth','token_revoked','not_authed'].includes(e.message))throw e}}
        run('DELETE FROM apps WHERE bot=? AND team=?',bot,team)
        return {}
      }
      if(action==='post-as' && method==='POST'){
        requireValue(a.token,'not_installed',409)
        if(p.cancel || p.postAs===a.postAs){run('UPDATE apps SET pending=NULL,choice=NULL,initial=NULL WHERE id=?',a.id);return {applied:true}}
        requireValue(p.postAs==='computer' || p.postAs==='person','invalid_post_as')
        if(typeof p.setupState==='string' && digest(p.setupState)===a.initial && a.initialExpires && a.initialExpires>now()){
          run('UPDATE apps SET postAs=?,initial=NULL,initialExpires=NULL,pending=NULL,choice=NULL WHERE id=?',p.postAs,a.id)
          return {applied:true}
        }
        return installLink(a,p.postAs)
      }
      if(action==='ack' && method==='POST'){requireValue(safeText(p.id,256),'invalid_event');run("UPDATE events SET acked=1,data='{}' WHERE app=? AND id=?",a.id,p.id);return {}}
      if(action==='posts' && method==='POST')return post(a,p)
      if(action==='members' && method==='GET'){
        requireValue(a.token,'not_installed',409)
        const cursor=u.searchParams.get('cursor')
        requireValue(!cursor || safeText(cursor,2048),'invalid_cursor')
        const r=await call('users.list',{limit:200,cursor:cursor||undefined},botToken(a))
        const nextCursor=r.response_metadata?.next_cursor
        return {members:(r.members||[]).filter(m=>!m.deleted && !m.is_bot && m.id!=='USLACKBOT').map(m=>({id:m.id,name:m.profile?.display_name||m.real_name||m.name})),...(nextCursor && {nextCursor}),complete:!nextCursor}
      }
      throw new SlackFailure('not_found',404)
    })
  }
  async function handler(req: IncomingMessage,res: ServerResponse) {
    try {
      const u=new URL(req.url || '/',base),path=u.pathname
      if(req.method==='GET' && path==='/slack/oauth/callback')return reply(res,200,await callback(u))
      const appId=path.match(/^\/slack\/events\/(A[A-Z0-9]+)$/)?.[1]
      if(req.method==='POST' && appId)return reply(res,200,await incoming(appId,req,await rawBody(req)))
      const presented=hash(req.headers.authorization||'')
      const account=authorized.find(([,key])=>timingSafeEqual(key,presented))
      requireValue(account,'unauthorized',401)
      const p=req.method==='POST'?json(await rawBody(req)):{}
      reply(res,200,await api(account[0],req.method,path,u,p))
    } catch(error) {
      reply(res,error instanceof SlackFailure?error.status:502,{error:error instanceof SlackFailure?error.message:'service_unavailable'})
    }
  }
  return {handler,close:()=>db.close()}
}

if(process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
  process.umask(0o077)
  const env=process.env
  const host=createSlackHost({databasePath:env.BOTEAM_SLACK_DATABASE||'slack-host.sqlite3',publicOrigin:env.BOTEAM_SLACK_ORIGIN || '',
    accessToken:env.BOTEAM_SLACK_HOST_TOKEN || '',additionalOwners:JSON.parse(env.BOTEAM_SLACK_ADDITIONAL_OWNERS||'{}'),encryptionKey:Buffer.from(env.BOTEAM_SLACK_KEY||'','base64')})
  const server=createServer(host.handler)
  server.listen(Number(env.PORT||8789),'127.0.0.1')
  process.on('SIGTERM',()=>server.close(()=>host.close()))
}
