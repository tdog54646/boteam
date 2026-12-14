import type { Database } from './database.mts'
import type { AccountOperations, ActorDirectory, WorkspaceResources } from './workspace-resources.mts'
import type { BotProfiles } from './bot-profiles.mts'
import type { NamedEntity, SlackMirror } from '../shared/renderer-models.mts'
import type { ChannelContext, SlackApp } from './channels/types.mts'
import type { SlackInboxEvent, SlackInstallState, SlackGrant, SlackPost } from '../services/slack-host.mts'
import type { ServiceAccess } from './bot-service-access.mts'
import type { ManagedSlackAction, ManagedSlackStatus, ManagedSlackTeam } from './bot-service-types.mts'
import { randomUUID } from 'node:crypto'
import { hostname } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { limitedBytes, serviceFetch } from './bot-service-network.mts'
import { delegatedAnswer } from '../shared/turn-final-answer.mts'

type SlackHostAccess = ServiceAccess & {workspace: ManagedSlackContext}

export type ManagedSlackContext = AccountOperations & Pick<ActorDirectory, 'bot'> &
  Pick<WorkspaceResources, 'lanes' | 'notify'> & {
    botProfiles: Pick<BotProfiles, 'config' | 'row' | 'configure'>
    channels: {
      action(method: 'channelRemove', input: {id:string}, owner: undefined, managed: true): void
      grantConnector(botId: string, channel: string): void
      start(id: string): void
    }
  }

interface SlackHost { origin: string, revision: string, secret: Uint8Array }
interface SlackGrants { teams?: SlackGrant[], grants?: SlackGrant[] }
interface ManagedApp extends SlackApp { botId: string }
interface ManagedRow { botId: string, teamId: string, channel: string | null }
type MirrorBinding = Omit<SlackMirror, 'chatId' | 'posted'>
type InstalledTeam = ManagedSlackTeam & Required<Pick<ManagedSlackTeam, 'appId' | 'botUserId' | 'installerUserId'>>
function installed(team: ManagedSlackTeam): team is InstalledTeam {
  return team.state==='installed' && !!team.appId && !!team.botUserId && !!team.installerUserId
}

const teamKey = (value: unknown): value is string => typeof value === 'string' && /^T[A-Z0-9]{1,63}$/.test(value)
const appKey = (value: unknown): value is string => typeof value === 'string' && /^A[A-Z0-9]{1,63}$/.test(value)
const userKey = (value: unknown): value is string => typeof value === 'string' && /^[UW][A-Z0-9]{1,63}$/.test(value)
const channelKey = (value: unknown): value is string => typeof value === 'string' && /^[CDG][A-Z0-9]{1,63}$/.test(value)
const tsKey = (value: unknown): value is string => typeof value === 'string' && /^\d{1,18}\.\d{1,8}$/.test(value)
const states = ['installed','created','uncertain','grant_expired','not_created']
const scope = (id: string) => '/v1/bots/'+encodeURIComponent(id)+'/slack'
const asString = (value: unknown) => typeof value==='string' ? value.slice(0,200) : ''

function installState(row: SlackInstallState): ManagedSlackTeam | null {
  if (!row || !states.includes(row.state) || !teamKey(row.teamId)) return null
  if (['installed','created'].includes(row.state) && !appKey(row.appId)) return null
  if (row.state==='installed' && (!userKey(row.installerUserId) || !userKey(row.botUserId))) return null
  return {state:row.state,teamId:row.teamId,teamName:asString(row.teamName),appId:row.appId,
    botUserId:row.botUserId,installerUserId:row.installerUserId,installerName:asString(row.installerName),
    postAs:['person','computer'].includes(row.postAs || '') ? row.postAs : undefined,
    postAsPending:['person','computer'].includes(row.postAsPending || '') ? row.postAsPending : undefined,
    posterName:asString(row.poster?.name),computerName:asString(row.computerName),oauthFailure:asString(row.oauthFailure)}
}

function installLink(raw: string) {
  const url=new URL(raw)
  if(url.protocol!=='https:' || url.hostname!=='slack.com' || url.port || !['/oauth/v2/authorize','/oauth/authorize'].includes(url.pathname) ||
      url.username || url.password || url.hash || !url.searchParams.get('state')) throw Error('托管服务没有返回有效的 Slack 安装链接。')
  return url
}

export class ManagedSlack {
  readonly host: SlackHostAccess
  readonly ws: ManagedSlackContext
  readonly db: Database
  readonly credentials: Map<string, string>
  readonly reads: Map<string, Promise<ManagedSlackStatus>>
  readonly members: Map<string, Map<string, string>>
  timer?: NodeJS.Timeout
  closed: boolean
  nextReconcile: number

  constructor(host: SlackHostAccess) {
    this.host=host
    this.ws=host.workspace
    this.db=host.db
    this.credentials=new Map()
    this.reads=new Map()
    this.members=new Map()
    this.db.db.exec(`
      CREATE TABLE IF NOT EXISTS bot_slack_host(slot INTEGER PRIMARY KEY CHECK(slot=1),origin TEXT NOT NULL,revision TEXT NOT NULL,secret BLOB NOT NULL);
      CREATE TABLE IF NOT EXISTS bot_slack_managed(botId TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,teamId TEXT NOT NULL,channel TEXT UNIQUE REFERENCES channels(id) ON DELETE CASCADE,PRIMARY KEY(botId,teamId));
      CREATE TABLE IF NOT EXISTS bot_slack_handoffs(botId TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,teamId TEXT NOT NULL,expires INTEGER NOT NULL,PRIMARY KEY(botId,teamId));
      CREATE TABLE IF NOT EXISTS bot_slack_mirrors(chatId TEXT PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,enabled INTEGER NOT NULL,chosen INTEGER NOT NULL,external INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS bot_slack_mirror_posts(messageId TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,chatId TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,state TEXT NOT NULL,ts TEXT);
    `)
    this.nextReconcile=0
    this.closed=false
    this.db.run("UPDATE bot_slack_mirror_posts SET state='unconfirmed' WHERE state='posting'")
  }
  start() {
    this.timer=setInterval(()=>this.checkPending(),5000)
    this.timer.unref()
  }
  close(){this.closed=true;clearInterval(this.timer);this.credentials.clear();this.members.clear()}
  current(){return this.db.get<SlackHost>('SELECT * FROM bot_slack_host WHERE slot=1')}
  async request<T extends object = Record<string, unknown>>(conf: SlackHost | undefined, path: string, method='GET', body?: object, signal?: AbortSignal): Promise<T> {
    if(!conf)throw Error('请先连接 Slack 托管服务。')
    this.host.controller.signal.throwIfAborted()
    let token=this.credentials.get(conf.revision)
    if(!token){
      token=this.host.secrets.unseal(conf.secret)
      if(this.current()?.revision===conf.revision)this.credentials.set(conf.revision,token)
    }
    const response=await serviceFetch(conf.origin,this.host.send)(new URL(path,conf.origin),{method,
      headers:{authorization:'Bearer '+token,...(body!==undefined && {'content-type':'application/json'})},
      body:body===undefined ? undefined : JSON.stringify(body),
      signal:signal ? AbortSignal.any([signal,this.host.controller.signal]) : this.host.controller.signal})
    const buffer=await limitedBytes(response.body,2*1024*1024)
    let result: T & { error?: string }
    try{result=JSON.parse(buffer.toString('utf8') || '{}')}catch{throw Error('Slack 托管服务返回了无效的数据。')}
    if(!response.ok){
      const code=/^[a-z0-9_]{1,80}$/.test(result.error||'') ? result.error : 'service_error'
      const error=Error('Slack · '+code+' ('+response.status+')');throw Object.assign(error,{code})
    }
    if(this.closed)throw Error('工作区已关闭。')
    return result
  }
  assertCurrent(conf: SlackHost | undefined): asserts conf is SlackHost {
    if(!conf || this.closed || this.current()?.revision!==conf.revision)throw Error('Slack 托管账号已更改，请重新打开连接器。')
  }
  async configure(origin: string, token: string) {
    const url=new URL(origin)
    if(url.protocol!=='https:' || url.username || url.password || url.pathname!=='/' || url.search || url.hash ||
        typeof token!=='string' || !token.trim() || token.trim().length>8192 || /\s/.test(token.trim()))throw Error('请填写 HTTPS 服务地址及该服务签发的访问令牌。')
    const before=this.current(), revision=randomUUID(), secret=this.host.secrets.seal(token.trim())
    if(before && before.origin===url.origin && this.host.secrets.unseal(before.secret)===token.trim())return
    const conf={origin:url.origin,revision,secret}
    const res=await this.request<SlackGrants>(conf,'/v1/slack/grants')
    if(!Array.isArray(res.teams || res.grants))throw Error('此服务未提供 Slack 托管安装。')
    if(this.current()?.revision!==before?.revision)throw Error('Slack 托管账号已更改。')
    await this.revokeHandoffs(before)
    if(this.current()?.revision!==before?.revision)throw Error('Slack 托管账号已更改。')
    this.forgetSettings()
    this.db.run('INSERT INTO bot_slack_host VALUES(1,?,?,?)',conf.origin,revision,secret)
    this.credentials.set(revision,token.trim())
  }
  removeLocal(channel: string | null) {
    if(!channel)return
    this.ws.channels.action('channelRemove',{id:channel},undefined,true)
  }
  async revokeHandoffs(conf?: SlackHost){
    if(!conf)return
    for(const r of this.db.all<Pick<ManagedRow, 'botId' | 'teamId'>>('SELECT botId,teamId FROM bot_slack_handoffs WHERE expires>?',Date.now())){
      await this.request(conf,scope(r.botId)+'/handoffs?team='+r.teamId,'DELETE')
      this.assertCurrent(conf)
      this.db.run('DELETE FROM bot_slack_handoffs WHERE botId=? AND teamId=?',r.botId,r.teamId)
    }
  }
  forgetSettings(){
    for(const row of this.db.all<{ channel: string }>('SELECT channel FROM bot_slack_managed WHERE channel IS NOT NULL'))this.removeLocal(row.channel)
    this.db.run('DELETE FROM bot_slack_managed')
    this.db.run('DELETE FROM bot_slack_handoffs')
    this.db.run('DELETE FROM bot_slack_host')
    this.credentials.clear()
    this.members.clear()
  }
  async sync(id: string, conf=this.current()): Promise<ManagedSlackStatus> {
    if(!conf)return {configured:false,teams:[],grants:[]}
    const key=conf.revision+'/'+id
    if(this.reads.has(key))return this.reads.get(key)!
    const work=(async()=>{
      const [result,grant]=await Promise.all([this.request<SlackInstallState & { teams?: SlackInstallState[] }>(conf,scope(id)),this.request<SlackGrants>(conf,'/v1/slack/grants')])
      this.assertCurrent(conf)
      const source=result.teams || (result.teamId?[result]:result.state==='not_created'?[]:null)
      const licenses=grant.teams || grant.grants
      if(!Array.isArray(source)||!Array.isArray(licenses))throw Error('托管服务返回的 Slack 工作区列表无效。')
      const teams=source.map(installState).filter(team=>team!==null)
      if(teams.length!==source.length||new Set(teams.map(t=>t.teamId)).size!==teams.length)throw Error('Slack 安装信息不完整，请刷新。')
      const grants=licenses.filter(g=>teamKey(g.teamId)).map(g=>({teamId:g.teamId,teamName:asString(g.teamName)}))
      for(const row of this.db.all<ManagedRow>('SELECT * FROM bot_slack_managed WHERE botId=?',id)){
        const team=teams.find(t=>t.teamId===row.teamId)
        if(row.channel && (!team || team.state!=='installed')) this.removeLocal(row.channel)
        if(!row.channel && (!team || team.state==='not_created')){
          const offer=this.db.get<{ expires: number }>('SELECT expires FROM bot_slack_handoffs WHERE botId=? AND teamId=?',id,row.teamId)
          if(!offer || offer.expires<=Date.now())this.db.run('DELETE FROM bot_slack_managed WHERE botId=? AND teamId=?',id,row.teamId)
        }
      }
      for(const team of teams)if(installed(team)){
        this.bind(id,team)
        const channel=this.db.get<{ channel: string }>('SELECT channel FROM bot_slack_managed WHERE botId=? AND teamId=?',id,team.teamId)!.channel
        const profile=this.ws.botProfiles.config(this.ws.botProfiles.row(id))
        team.people=(profile.access.mode==='owner'?[]:profile.access.members.filter(m=>m.channel===channel)).map(m=>({
          id:m.sender,name:this.members.get(channel)?.get(m.sender)||m.sender,
        }))
      }
      return {configured:true,origin:conf.origin,teams,grants}
    })()
    this.reads.set(key,work)
    try{return await work}finally{this.reads.delete(key)}
  }
  bind(id: string, team: InstalledTeam) {
    const old=this.db.get<{ channel: string | null, appId: string | null, botUserId: string | null, owner: string | null }>('SELECT m.channel,a.appId,a.botUserId,a.owner FROM bot_slack_managed m LEFT JOIN channel_slack_apps a ON a.channel=m.channel WHERE m.botId=? AND m.teamId=?',id,team.teamId)
    if(old?.appId===team.appId && old.botUserId===team.botUserId && old.owner===team.installerUserId){
      this.db.run('UPDATE channel_slack_apps SET teamName=? WHERE channel=? AND teamName<>?',team.teamName||team.teamId,old.channel,team.teamName||team.teamId)
      return
    }
    if(this.db.get('SELECT channel FROM channel_slack_apps WHERE appId=? AND channel<>?',team.appId,old?.channel || ''))throw Error('此 Slack 应用已绑定其他连接。')
    const channel='slack:'+randomUUID(), generation=randomUUID(), secret=this.host.secrets.seal('{}')
    if(old?.channel)this.removeLocal(old.channel)
    this.db.transaction(()=>{
      this.db.run('INSERT INTO channels VALUES(?,?,1,?,?)',channel,id,secret,generation)
      this.db.run('INSERT INTO channel_slack_apps VALUES(?,?,?,?,?,?)',channel,team.appId,team.teamId,team.teamName||team.teamId,team.botUserId,team.installerUserId)
      this.db.run('INSERT OR REPLACE INTO bot_slack_managed VALUES(?,?,?)',id,team.teamId,channel)
      this.db.run('INSERT INTO channel_public VALUES(?,?)',channel,JSON.stringify({managed:true,slackRevision:generation,owner:team.installerUserId}))
      this.ws.channels.grantConnector(id,channel)
    })
    this.ws.channels.start(channel)
    this.ws.notify()
  }
  checkPending() {
    if(this.closed)return
    const all=Date.now()>=this.nextReconcile
    if(all)this.nextReconcile=Date.now()+60000
    for(const {botId} of this.db.all<{ botId: string }>('SELECT DISTINCT botId FROM bot_slack_managed'+(all?'':' WHERE channel IS NULL')))
      void this.ws.accountOperation(this.sync(botId)).catch(()=>{})
  }
  async action(p: ManagedSlackAction) {
    const {id,operation}=p
    if(operation==='configure'){await this.configure(p.origin,p.token);return this.sync(id)}
    if(operation==='disconnect'){
      const conf=this.current()
      await this.revokeHandoffs(conf)
      if(conf)this.assertCurrent(conf)
      this.forgetSettings();return this.sync(id)
    }
    if(operation==='status')return this.sync(id)
    if(operation==='socketAppPage'){
      this.host.checkBot(id)
      const name=Array.from(this.ws.bot(id).name.trim()).slice(0,35).join('') || 'BoTeam'
      const manifest={
        display_information:{name},
        features:{bot_user:{display_name:name,always_online:true},app_home:{messages_tab_enabled:true,messages_tab_read_only_enabled:false}},
        oauth_config:{scopes:{bot:['app_mentions:read','chat:write','users:read','im:history','mpim:history','channels:history','groups:history']}},
        settings:{socket_mode_enabled:true,event_subscriptions:{bot_events:['app_mention','message.im','message.mpim','message.channels','message.groups','app_uninstalled']}}
      }
      const url=new URL('https://api.slack.com/apps')
      url.searchParams.set('new_app','1')
      url.searchParams.set('manifest_json',JSON.stringify(manifest))
      await this.host.open(url.href)
      return
    }
    if(operation==='mirror' || operation==='openThread'){
      const row=this.binding(p.chatId)
      if(!row || row.botId!==id)throw Error('该聊天没有关联此 Bot 的 Slack 线程。')
      if(operation==='openThread'){
        const [channel,thread]=row.room.split('/')
        if(!teamKey(row.teamId)||!channelKey(channel)||(thread&&!tsKey(thread)))throw Error('Slack 线程链接无效。')
        return this.host.open('https://app.slack.com/client/'+row.teamId+'/'+channel+(thread?'/thread/'+channel+'-'+thread:''))
      }
      if(typeof p.enabled!=='boolean')throw Error('请选择是否同步。')
      this.db.run('UPDATE bot_slack_mirrors SET enabled=?,chosen=1 WHERE chatId=?',Number(p.enabled),p.chatId)
      this.ws.notify();return
    }
    const conf=this.current()
    if(!conf)throw Error('请先连接 Slack 托管服务。')
    if(operation==='grant'){
      if(!/^xoxe-[\w.-]{1,2043}$/.test(p.refreshToken || ''))throw Error('请粘贴 Slack 的配置刷新令牌（xoxe-）。')
      const r=await this.request<{ teamId: string }>(conf,'/v1/slack/grants','POST',{v:1,refreshToken:p.refreshToken})
      this.assertCurrent(conf)
      if(!teamKey(r.teamId))throw Error('Slack 无法识别该工作区。')
      return {teamId:r.teamId}
    }
    if(operation==='tokenPage'){await this.host.open('https://api.slack.com/apps');return}
    if(operation==='redeem'){
      const res=await this.request<{ teamId: string, authorizeUrl: string, expiresAt: number }>(conf,'/v1/slack/handoffs/redeem','POST',{code:String(p.code||'').trim()})
      this.assertCurrent(conf)
      const url=installLink(res.authorizeUrl)
      if(p.open!==false)await this.host.open(url.href)
      return {teamId:res.teamId,authorizeUrl:url.href,expiresAt:res.expiresAt}
    }
    if(!('teamId' in p) || !teamKey(p.teamId))throw Error('请选择 Slack 工作区。')
    const {teamId}=p
    const path=scope(id)
    if(operation==='members' || operation==='setMember'){
      const row=this.db.get<{ channel: string, owner: string }>('SELECT m.channel,a.owner FROM bot_slack_managed m JOIN channel_slack_apps a ON a.channel=m.channel WHERE m.botId=? AND m.teamId=?',id,teamId)
      if(!row)throw Error('请先安装此工作区的 Slack 应用。')
      if(operation==='members'){
        const query=new URLSearchParams({team:teamId})
        if(typeof p.cursor==='string' && p.cursor.length<=1024)query.set('cursor',p.cursor)
        const result=await this.request<{ members: NamedEntity[], nextCursor?: string }>(conf,path+'/members?'+query)
        this.assertCurrent(conf)
        if(!Array.isArray(result.members) || this.channel(row.channel)?.botId!==id)throw Error('Slack 工作区已更改。')
        const people=result.members.filter(m=>userKey(m.id) && m.id!==row.owner).map(m=>({id:m.id,name:asString(m.name)||m.id}))
        const cache=this.members.get(row.channel)||new Map<string, string>()
        for(const m of people)cache.set(m.id,m.name)
        this.members.set(row.channel,cache)
        return {people,next:typeof result.nextCursor==='string'?result.nextCursor:''}
      }
      if(!userKey(p.userId) || p.userId===row.owner || typeof p.enabled!=='boolean' || (p.enabled && !this.members.get(row.channel)?.has(p.userId)))throw Error('请从工作区成员中选择。')
      const profiles=this.ws.botProfiles,{access}=profiles.config(profiles.row(id))
      const members=(access.mode==='owner'?[]:access.members).filter(m=>m.channel!==row.channel || m.sender!==p.userId)
      if(p.enabled)members.push({channel:row.channel,sender:p.userId})
      profiles.configure({id,access:{mode:access.mode==='owner' && p.enabled?'allowlist':access.mode,members}})
      if(!p.enabled)this.db.run('DELETE FROM channel_access WHERE channel=? AND sender=?',row.channel,p.userId)
      this.ws.notify()
      return this.sync(id,conf)
    }
    if(operation==='handoff'){
      this.host.checkBot(id)
      const res=await this.request<{ code: string, expiresAt: number }>(conf,path+'/handoffs','POST',{teamId,name:this.ws.bot(id).name,computerName:hostname().split('.')[0]})
      this.assertCurrent(conf)
      if(typeof res.code!=='string' || res.code.length>180 || !Number.isSafeInteger(res.expiresAt))throw Error('未收到安装协助码。')
      this.db.run('INSERT OR IGNORE INTO bot_slack_managed(botId,teamId) VALUES(?,?)',id,teamId)
      this.db.run('INSERT OR REPLACE INTO bot_slack_handoffs VALUES(?,?,?)',id,teamId,res.expiresAt)
      return {code:res.code,expiresAt:res.expiresAt}
    }
    if(operation==='cancelHandoff'){
      await this.request(conf,path+'/handoffs?team='+teamId,'DELETE')
      this.assertCurrent(conf)
      this.db.run('DELETE FROM bot_slack_handoffs WHERE botId=? AND teamId=?',id,teamId)
    }else if(operation==='forget') await this.request(conf,'/v1/slack/grants/'+teamId,'DELETE')
    else if(operation==='remove')await this.request(conf,path+'?team='+teamId,'DELETE')
    else if(operation==='openApp'){
      const status=await this.sync(id,conf), team=status.teams.find(t=>t.teamId===teamId && t.state==='installed')
      if(!team || !installed(team))throw Error('Slack 应用尚未安装。')
      await this.host.open('https://slack.com/app_redirect?'+new URLSearchParams({app:team.appId,team:teamId}));return
    }else if(operation==='install' || operation==='postAs'){
      this.host.checkBot(id)
      const install=operation==='install'
      if(!install && p.cancel!==true && !['person','computer'].includes(p.postAs || ''))throw Error('请选择发帖身份。')
      const res=await this.request<{ authorizeUrl?: string, expiresAt: number }>(conf,path+(install?'/apps':'/post-as'),'POST',install?
        {v:1,teamId,name:this.ws.bot(id).name,computerName:hostname().split('.')[0],...(p.confirmRecreate===true && {confirmRecreate:true})}:
        {v:1,teamId,...(p.cancel ? {cancel:true} : {postAs:p.postAs,...(typeof p.setupState==='string' && {setupState:p.setupState})})})
      this.assertCurrent(conf)
      if(res.authorizeUrl){
        const url=installLink(res.authorizeUrl)
        if(install)this.db.run('INSERT OR IGNORE INTO bot_slack_managed(botId,teamId) VALUES(?,?)',id,teamId)
        if(p.open!==false)await this.host.open(url.href)
        return {authorizeUrl:url.href,expiresAt:res.expiresAt,setupState:url.searchParams.get('state')}
      }
      if(install)throw Error('Slack 安装链接不可用。')
    }else throw Error('未知的 Slack 设置。')
    this.assertCurrent(conf)
    await this.reads.get(conf.revision+'/'+id)?.catch(()=>{})
    return this.sync(id,conf)
  }
  channel(id: string) {
    return this.db.get<ManagedApp>('SELECT m.botId,m.teamId,a.appId,a.botUserId,a.teamName,a.owner FROM bot_slack_managed m JOIN channel_slack_apps a ON a.channel=m.channel WHERE m.channel=?',id)
  }
  async run(ctx: ChannelContext, app: ManagedApp) {
    const conf=this.current(), path=scope(app.botId)
    const identity=JSON.stringify([app.teamId,app.appId,app.botUserId])
    ctx.recordSlackApp({...app})
    ctx.ready(app.teamName,identity)
    while(!ctx.signal.aborted){
      const res=await this.request<{ events: SlackInboxEvent[] }>(conf,path+'/inbox?team='+app.teamId,'GET',undefined,ctx.signal)
      this.assertCurrent(conf)
      if(!Array.isArray(res.events))throw Error('无效的 Slack 投递。')
      for(const e of res.events.slice(0,100)){
        if(e.teamId!==app.teamId)continue
        if(e.appId!==app.appId || typeof e.id!=='string' || !e.id || e.id.length>256 || !channelKey(e.channel) || !userKey(e.sender) ||
           !tsKey(e.ts) || (e.threadTs && !tsKey(e.threadTs)) || typeof e.text!=='string')continue
        const group=!e.channel.startsWith('D'),threadTs=e.threadTs||(group?e.ts:'')
        const room=threadTs ? e.channel+'/'+threadTs : e.channel
        let sequence=0
        const receive=ctx.receive({id:e.id,sender:e.sender,name:e.name || e.sender,room:e.channel,conversation:room,group,managedSlack:true,
          text:e.text,roomName:e.channelName,mentioned:e.mentioned || !!(e.threadTs && ctx.hasSlackThread(room)),
          onAccepted:chatId=>{
            const external=group ? e.external : false
            this.db.run('INSERT OR IGNORE INTO bot_slack_mirrors VALUES(?,?,0,?)',chatId,Number(e.sender===app.owner && external===false),Number(external!==false))
            if(external===true)this.db.run('UPDATE bot_slack_mirrors SET external=1, enabled=CASE WHEN chosen=1 THEN enabled ELSE 0 END WHERE chatId=?',chatId)
          },
          reply:async(text,options)=>{
            options?.beforeSend?.()
            await this.post(conf,app.botId,app.teamId,e.channel,threadTs,'reply:'+e.id+':'+sequence++,text,'bot',ctx.deliverySignal)
          }})
        // receive records the event durably before awaiting the native reply. A lost ack
        // is redelivered; channel_events prevents a second run on this desktop.
        if(receive)void receive.catch(()=>{})
        if(ctx.recordedSlackEvent(e.channel,e.id))await this.request(conf,path+'/ack','POST',{id:e.id,teamId:app.teamId},ctx.signal)
      }
      await delay(1500,undefined,{signal:ctx.signal,ref:false})
    }
  }
  binding(chatId: string){
    return this.db.get<MirrorBinding>(`SELECT cc.botId,cc.room,m.teamId,s.enabled,s.external,s.chosen FROM channel_chats cc JOIN channels c ON c.id=cc.channel AND c.enabled=1 AND c.botId=cc.botId
      JOIN bot_slack_managed m ON m.channel=c.id JOIN bot_slack_mirrors s ON s.chatId=cc.chatId WHERE cc.chatId=?`,chatId)
  }
  attach(chats: {id: string, slackMirror?: SlackMirror}[]) {
    const rows=new Map(this.db.all<SlackMirror>(`SELECT s.*,cc.botId,m.teamId,cc.room,
      (SELECT p.state FROM bot_slack_mirror_posts p WHERE p.chatId=s.chatId ORDER BY rowid DESC LIMIT 1) AS posted
      FROM bot_slack_mirrors s JOIN channel_chats cc ON cc.chatId=s.chatId JOIN channels c ON c.id=cc.channel AND c.enabled=1 AND c.botId=cc.botId
      JOIN bot_slack_managed m ON m.channel=cc.channel`).map(row=>[row.chatId,row]))
    for(const chat of chats)if(rows.has(chat.id))chat.slackMirror=rows.get(chat.id)
  }
  async post(conf: SlackHost | undefined, botId: string, teamId: string, channel: string, threadTs: string | undefined, clientMessageId: string, text: string, author: SlackPost['author'], signal?: AbortSignal) {
    this.assertCurrent(conf)
    const r=await this.request<{ ts: string }>(conf,scope(botId)+'/posts','POST',{v:1,teamId,channel,...(threadTs && {threadTs}),clientMessageId,text,author} satisfies SlackPost,signal)
    if(!tsKey(r.ts))throw Error('Slack 未确认投递。')
    return r.ts
  }
  mirrorOwner(chatId: string, messageId: string) {
    const row=this.binding(chatId)
    if(!row?.enabled)return
    const conf=this.current(), lane=this.ws.lanes.get(chatId+'/'+row.botId)
    const work=async()=>{
      const [channel,threadTs]=row.room.split('/')
      if (!channel)return
      const publish=async(id: string, text: string, author: SlackPost['author'])=>{
        if(!text || !this.binding(chatId)?.enabled || !this.db.run("INSERT OR IGNORE INTO bot_slack_mirror_posts VALUES(?,?,'posting',NULL)",id,chatId).changes)return false
        try{
          const ts=await this.post(conf,row.botId,row.teamId,channel,threadTs,id,text,author)
          this.db.run("UPDATE bot_slack_mirror_posts SET state='posted',ts=? WHERE messageId=?",ts,id)
        }catch{
          if(!this.closed)this.db.run("UPDATE bot_slack_mirror_posts SET state='unconfirmed' WHERE messageId=?",id)
          return false
        }finally{if(!this.closed)this.ws.notify()}
        return true
      }
      const message=this.db.get<{ text: string }>("SELECT text FROM messages WHERE id=? AND chatId=? AND author='user'",messageId,chatId)
      if(!message || !await publish(messageId,message.text,'host'))return
      await lane
      if(this.closed)return
      const answer=this.db.get<{ id: string, text: string, segments: string | null, events: string }>("SELECT m.id,m.text,m.segments,t.events FROM tasks t JOIN messages m ON m.taskId=t.id WHERE t.messageId=? AND t.botId=? AND t.status='done'",messageId,row.botId)
      if(answer)await publish(answer.id,delegatedAnswer(answer,answer.events),'bot')
    }
    void this.ws.accountOperation(work()).catch(()=>{})
  }
}
