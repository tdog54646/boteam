import type { IncomingMessage } from 'node:http'
import type { Database } from './database.mts'
import type { Workspace } from './workspace.mts'
import type { BotServices } from './bot-services.mts'
import type { BotWebhooks, EventReceipt } from './bot-webhooks.mts'
import type { NativeAction, NativeProvider } from './bot-service-types.mts'
import type { ProviderHook, ProviderGrant, ProviderReceipt, ProviderPayload, ProviderEvent, DeliveryContext } from './bot-provider-types.mts'
import { gitHubInstalls, type NativeGrant } from './bot-native-connectors.mts'
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto'
import { proxyOrigin } from './bot-event-webhook.mts'
import { limitedBytes } from './bot-service-network.mts'
import { redact } from './native.mts'
import { ProviderReplies, replyTarget } from './bot-provider-replies.mts'
import { linearBotLabel } from './bot-linear-user.mts'

const error = (status: number, message: string) => Object.assign(new Error(message),{status})
const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i
const digits = (value: unknown) => /^[1-9]\d{0,19}$/.test(String(value))
const text = (value: unknown) => typeof value==='string' ? value : ''
const literal = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')
const mention = (body: string, address: string) => new RegExp('(?:^|[^\\p{L}\\p{N}_@-])'+literal(address)+'(?![\\p{L}\\p{N}_-])','iu').test(text(body))
const changed = (event: ProviderPayload, key: string) => event.action==='create' || Object.hasOwn(event.updatedFrom || {},key)
const source = (provider: NativeProvider) => provider==='github' ? 'GitHub' : 'Linear'
const githubAlias = (handle: string) => '@boteam-bots '+handle
const linearAlias = (handle: string) => '@BoTeam '+handle

function gitHubEvent(kind: string | undefined, p: ProviderPayload, account: string, handle: string, slug?: string): ProviderEvent | undefined {
  const issue=p.issue || p.pull_request
  if (!p.repository || !issue || !digits(p.repository.id) || !digits(issue.number)) return
  const isComment=kind==='issue_comment' || kind==='pull_request_review_comment'
  const isIssue=kind==='issues' || kind==='pull_request'
  if (!isIssue && !isComment) return
  const body=text(isComment ? p.comment?.body : issue.body)
  const address=mention(body,githubAlias(handle)) || (slug && (mention(body,'@'+slug) || mention(body,'@'+slug+'[bot]')))
  const newComment=isComment && p.action==='created' && String(p.comment?.user?.id)===String(p.sender?.id)
  const newBody=isIssue && (p.action==='opened' || (p.action==='edited' && p.changes?.body))
  const assigned=isIssue && p.action==='assigned' && String(p.assignee?.id)===account
  if (!assigned && !(address && (newComment || newBody))) return
  return {thread:p.repository.id+'/'+issue.number, title:text(issue.title),body,url:text(p.comment?.html_url || issue.html_url),reason:assigned ? 'assigned' : 'mention'}
}

function linearEvent(p: ProviderPayload, account: string, handle: string, labelId: string): ProviderEvent | undefined {
  const d=p.data
  if (!d || !p.action || !['create','update'].includes(p.action)) return
  const comment=p.type==='Comment'
  if (!comment && p.type!=='Issue') return
  const issueId=comment ? d.issueId : d.id
  if (!issueId || !uuid.test(issueId))return
  const field=comment ? 'body' : 'description'
  const body=text(d[field])
  const mentioned=changed(p,field) && mention(body,linearAlias(handle))
  const assigned=!comment && changed(p,'assigneeId') && d.assigneeId===account
  const oldIds=p.updatedFrom?.labelIds || []
  const label='bot:'+handle
  const labeled=!comment && changed(p,'labelIds') && Array.isArray(d.labelIds) && Array.isArray(oldIds) &&
    d.labelIds.some(id=>!oldIds.includes(id) && (id===labelId || (Array.isArray(d.labels) && d.labels.some(item=>item?.id===id && item.name===label))))
  if (!mentioned && !assigned && !labeled) return
  return {thread:issueId,title:text(d.title || d.issue?.title || d.identifier),body,url:text(p.url),reason:mentioned?'mention':assigned?'assigned':'label'}
}

export class ProviderEvents {
  readonly hooks: BotWebhooks
  readonly host: BotServices
  readonly db: Database
  readonly ws: Workspace
  readonly replies: ProviderReplies

  constructor(hooks: BotWebhooks) {
    this.hooks=hooks
    this.host=hooks.host
    this.db=hooks.db
    this.ws=hooks.ws
    this.db.db.exec(`
      CREATE TABLE IF NOT EXISTS bot_provider_hooks(id TEXT PRIMARY KEY,botId TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
        provider TEXT NOT NULL,account TEXT NOT NULL,secret BLOB,enabled INTEGER NOT NULL DEFAULT 0,generation INTEGER NOT NULL DEFAULT 1,
        organization TEXT NOT NULL DEFAULT '',labelId TEXT NOT NULL DEFAULT '',UNIQUE(botId,provider,account));
      CREATE TABLE IF NOT EXISTS bot_provider_deliveries(hook TEXT NOT NULL,delivery TEXT NOT NULL,digest TEXT NOT NULL,at INTEGER NOT NULL,
        generation INTEGER NOT NULL,revision TEXT NOT NULL,account TEXT NOT NULL,actor TEXT NOT NULL,installation TEXT NOT NULL,
        thread TEXT NOT NULL,chatId TEXT NOT NULL,taskId TEXT PRIMARY KEY,payload TEXT NOT NULL,UNIQUE(hook,delivery),UNIQUE(hook,digest));
      CREATE INDEX IF NOT EXISTS bot_provider_threads ON bot_provider_deliveries(hook,revision,thread,at);
    `)
    this.replies=new ProviderReplies(this)
  }
  config(botId: string, provider: NativeProvider, account: string) {
    const target=provider==='github' ? '' : account
    this.db.run('INSERT OR IGNORE INTO bot_provider_hooks(id,botId,provider,account) VALUES(?,?,?,?)',randomUUID(),botId,provider,target)
    return this.db.get<ProviderHook>('SELECT * FROM bot_provider_hooks WHERE botId=? AND provider=? AND account=?',botId,provider,target)!
  }
  async endpoint(botId: string, provider: NativeProvider, account: string) {
    if(!process.env.BOTEAM_WEBHOOK_ORIGIN)return null
    const origin=proxyOrigin(process.env.BOTEAM_WEBHOOK_ORIGIN)
    const row=this.config(botId,provider,account)
    const port=await this.hooks.listen()
    return {url:origin+'/hooks/'+provider+'/'+row.id,port}
  }
  setGitHubSecret(botId: string, secret: string) {
    const row=this.config(botId,'github','')
    this.db.run('UPDATE bot_provider_hooks SET secret=?,enabled=1,generation=generation+1 WHERE id=?',this.host.secrets.seal(secret),row.id)
  }
  forget(botId: string, provider: NativeProvider, account: string) {
    if(provider==='linear')this.db.run('DELETE FROM bot_provider_hooks WHERE botId=? AND provider=? AND account=?',botId,provider,account)
  }
  async action({id,provider,accountId,operation,secret,labelId,enabled}: NativeAction) {
    if (!accountId) throw Error('请先连接此账号。')
    const grant=()=>this.db.get<NativeGrant>("SELECT * FROM bot_native_grants WHERE botId=? AND provider=? AND account=? AND state='connected'",id,provider,accountId)
    const original=grant()
    if(!original)throw Error('请先连接此账号。')
    const row=this.config(id,provider,accountId)
    const endpoint=await this.endpoint(id,provider,accountId)
    if(grant()?.revision!==original.revision)throw Error('此账号已断开。')
    const registration=provider==='github' ? this.host.nativeConnectors.registration(id) : undefined
    const handle=this.db.get<{ homeFolder: string | null }>('SELECT homeFolder FROM bot_profiles WHERE botId=?',id)?.homeFolder
    if(operation==='toggleEventReplies') {
      if(enabled)this.host.checkBot(id)
      this.replies.toggle(row.id,accountId,enabled)
    } else if(operation==='syncEventLabel') {
      this.host.checkBot(id)
      if(provider!=='linear')throw Error('此服务没有 Linear 标签。')
      const signal=AbortSignal.any([this.host.controller.signal,AbortSignal.timeout(10000)])
      const token=await this.host.nativeConnectors.token(original,signal)
      const found=await linearBotLabel(this.host.send,token,signal,'bot:'+handle)
      if(!uuid.test(found))throw Error('工作区中未找到 bot:'+handle+' 标签。')
      if(grant()?.revision!==original.revision)throw Error('此账号已断开。')
      this.db.run('UPDATE bot_provider_hooks SET labelId=? WHERE id=? AND generation=?',found,row.id,row.generation)
    } else if(operation==='eventSettingsPage') {
      if (provider==='github' && !registration) throw Error('请先在 GitHub 创建此 Bot 的应用。')
      const owner=registration?.organization ? '/organizations/'+encodeURIComponent(registration.organization) : ''
      await this.host.open(provider==='github' ? 'https://github.com'+owner+'/settings/apps/'+encodeURIComponent(registration!.slug) : 'https://linear.app/settings/api')
    } else if(operation==='configureEvents') {
      this.host.checkBot(id)
      if(!endpoint)throw Error('请先设置公网 HTTPS 反向代理 BOTEAM_WEBHOOK_ORIGIN。')
      if(typeof secret!=='string' || secret.trim().length<16 || secret.trim().length>1024)throw Error('请输入服务提供的 Webhook 签名密钥。')
      if(labelId && !uuid.test(labelId))throw Error('Linear 标签 ID 应为 UUID。')
      this.db.run("UPDATE bot_provider_hooks SET secret=?,enabled=1,organization='',labelId=?,generation=generation+1 WHERE id=?",
        this.host.secrets.seal(secret.trim()),labelId || row.labelId,row.id)
    } else if(operation==='disableEvents') {
      this.db.run('UPDATE bot_provider_hooks SET enabled=0,generation=generation+1 WHERE id=? AND enabled=1',row.id)
    } else if(operation==='enableEvents') {
      this.host.checkBot(id)
      if(!row.secret || !endpoint)throw Error('请先配置反向代理和签名密钥。')
      this.db.run('UPDATE bot_provider_hooks SET enabled=1,generation=generation+1 WHERE id=? AND enabled=0',row.id)
    } else if(operation!=='eventStatus')throw Error('未知的事件设置。')
    const latest=this.db.get<{ enabled: number, configured: number, labelId: string }>('SELECT enabled,secret IS NOT NULL AS configured,labelId FROM bot_provider_hooks WHERE id=?',row.id)
    const address=provider==='github' ? (registration?.slug ? '@'+registration.slug : githubAlias(String(handle))) : linearAlias(String(handle))
    return {...endpoint,replyEnabled:this.replies.enabled(row.id,accountId),enabled:!!latest?.enabled,configured:!!latest?.configured,labelId:latest?.labelId,handle,slug:registration?.slug,mention:address}
  }
  allows(row: Pick<ProviderHook, 'botId' | 'provider'>, account: string, actor: string, installation: string) {
    return this.host.nativePeople.allows(row.botId,row.provider,account,actor,installation)
  }
  receipt(taskId: string, botId: string): EventReceipt | undefined {
    const call=this.db.get<ProviderReceipt>(`SELECT d.*,h.botId,h.provider,h.enabled,h.generation AS currentGeneration,
      g.state,g.installations,b.archived,bot_paused(p.config) AS paused
      FROM bot_provider_deliveries d LEFT JOIN bot_provider_hooks h ON h.id=d.hook
      LEFT JOIN bot_native_grants g ON g.revision=d.revision AND g.botId=h.botId AND g.account=d.account AND g.provider=h.provider
      LEFT JOIN bots b ON b.id=h.botId LEFT JOIN bot_profiles p ON p.botId=b.id WHERE d.taskId=?`,taskId)
    if(!call)return
    const allowed=!!process.env.BOTEAM_WEBHOOK_ORIGIN && call.botId===botId && call.enabled===1 && !call.paused && !call.archived && call.state==='connected' &&
      call.generation===call.currentGeneration && (!call.installation || (call.installations && gitHubInstalls({installations:call.installations}).some(i=>i.id===call.installation))) &&
      call.provider && this.allows({botId,provider:call.provider},call.account,call.actor,call.installation)
    return {allowed:Number(!!allowed),prompt:'阅读服务事件和其中的问题，在此 Bot 工作会话中回复。',payload:call.payload}
  }
  async receive(req: IncomingMessage, provider: NativeProvider, id: string) {
    const load=()=>this.db.get<ProviderHook>('SELECT * FROM bot_provider_hooks WHERE enabled=1 AND provider=? AND id=?',provider,id)
    if(!process.env.BOTEAM_WEBHOOK_ORIGIN || this.ws.closed || !load())throw error(404,'Webhook 未启用。')
    if(!/^application\/json\b/i.test(req.headers['content-type'] || ''))throw error(415,'请发送 JSON。')
    const bytes=await limitedBytes(req,1024*1024).catch(()=>{throw error(413,'事件过大。')})
    const row=load()
    if(!row || this.ws.closed)throw error(404,'Webhook 未启用。')
    const github=provider==='github'
    const signature=req.headers[github?'x-hub-signature-256':'linear-signature']
    const signed=typeof signature==='string' && (github ? /^sha256=([\da-f]{64})$/i : /^([\da-f]{64})$/i).exec(signature || '')
    if(!signed || !signed[1] || !row.secret || !timingSafeEqual(createHmac('sha256',this.host.secrets.unseal(row.secret)).update(bytes).digest(),Buffer.from(signed[1],'hex')))
      throw error(401,'签名无效。')
    let p: ProviderPayload
    try {p=JSON.parse(bytes.toString('utf8'))} catch {throw error(400,'无效的 JSON。')}
    if(!p || typeof p!=='object')throw error(400,'无效的 JSON。')
    if(!github && (typeof p.webhookTimestamp!=='number' || !Number.isSafeInteger(p.webhookTimestamp) || Math.abs(Date.now()-p.webhookTimestamp)>60000))throw error(401,'事件已过期。')
    const delivery=req.headers[github?'x-github-delivery':'linear-delivery']
    if(typeof delivery!=='string' || !uuid.test(delivery))throw error(400,'无效的投递标识。')
    const digest=createHash('sha256').update(github ? bytes : JSON.stringify({...p,webhookTimestamp:undefined})).digest('hex')
    if(this.db.get(`SELECT 1 FROM bot_provider_deliveries WHERE hook=? AND (digest=? OR delivery=?)
      UNION ALL SELECT 1 FROM bot_provider_rejections WHERE hook=? AND (digest=? OR delivery=?) LIMIT 1`,id,digest,delivery,id,digest,delivery))return
    // Installation lifecycle events are sent by GitHub even when no subscribed user initiated them.
    if(github && req.headers['x-github-event']==='installation' && ['deleted','suspend'].includes(p.action || '') && p.installation && digits(p.installation.id) && digits(p.installation?.app_id) &&
        digits(p.installation?.account?.id) && !p.comment && !p.issue && !p.pull_request && !p.repository) {
      const removed=String(p.installation.id)
      for(const grant of this.db.all<Pick<ProviderGrant, 'revision' | 'installations'>>("SELECT revision,installations FROM bot_native_grants WHERE botId=? AND provider='github'",row.botId)) {
        const prior=gitHubInstalls(grant), active=prior.filter(i=>i.id!==removed)
        if(active.length!==prior.length)this.db.run("UPDATE bot_native_grants SET installations=?,state=CASE WHEN ?=0 THEN 'install' ELSE state END WHERE revision=?",
          JSON.stringify(active),active.length,grant.revision)
      }
      this.ws.notify()
      return
    }
    const bot=this.db.get<{ archived: number, homeFolder: string | null, paused: number }>("SELECT b.archived,p.homeFolder,bot_paused(p.config) AS paused FROM bots b JOIN bot_profiles p ON b.id=p.botId WHERE b.id=?",row.botId)
    if(!bot?.homeFolder || bot.paused || bot.archived)return
    const installation=github ? String(p.installation?.id || '') : ''
    const actor=String((github ? p.sender?.id : p.actor?.id) || '')
    if(github ? p.sender?.type!=='User' || !digits(actor) || !digits(installation) : p.actor?.type!=='user' || !uuid.test(actor) || !p.organizationId || !uuid.test(p.organizationId))return
    if(!github && row.organization && row.organization!==p.organizationId)return
    const grants=this.db.all<ProviderGrant>("SELECT account,revision,installations FROM bot_native_grants WHERE botId=? AND provider=? AND state='connected' ORDER BY (account=?) DESC,account",row.botId,provider,actor)
    let rejected: { grant: ProviderGrant, thread: string, target: ProviderEvent['target'] } | undefined
    const kind=req.headers['x-github-event']
    const githubKind=typeof kind==='string' ? kind : undefined
    for(const grant of grants) {
      if(github ? !gitHubInstalls(grant).some(i=>i.id===installation) : grant.account!==row.account)continue
      const allowed=this.allows(row,grant.account,actor,installation)
      if(!github && p.organizationId && allowed && !row.organization){
        this.db.run("UPDATE bot_provider_hooks SET organization=? WHERE id=? AND organization=''",p.organizationId,id)
        row.organization=p.organizationId
      }
      const slug=github ? this.host.nativeConnectors.registration(row.botId)?.slug : undefined
      const event=github ? gitHubEvent(githubKind,p,grant.account,bot.homeFolder,slug)
        : linearEvent(p,grant.account,bot.homeFolder,row.labelId)
      if(!event || this.replies.echo(row.id,actor,event.body))continue
      event.target=replyTarget(provider,githubKind,p)
      if(!allowed) {
        if(!rejected && event.reason==='mention' && (github || row.organization===p.organizationId))
          rejected={grant,thread:event.thread,target:event.target}
        continue
      }
      this.enqueue(row,grant,{delivery,digest,installation,actor,event,org:p.organizationId || ''})
      return
    }
    if(rejected)this.replies.reject(row,rejected.grant,{...rejected,actor,installation,digest,delivery,org:p.organizationId})
  }
  enqueue(row: ProviderHook, grant: ProviderGrant, {delivery,digest,installation,actor,event,org}: DeliveryContext & { event: ProviderEvent, org: string }) {
    const now=Date.now()
    if(this.db.get<{ n: number }>('SELECT count(*) AS n FROM bot_provider_deliveries WHERE hook=? AND at>?',row.id,now-60000)!.n>=30)throw error(429,'事件过于频繁。')
    const thread=org+'/'+installation+'/'+event.thread
    const prior=this.db.get<{ chatId: string }>(`SELECT d.chatId FROM bot_provider_deliveries d JOIN chats c ON c.id=d.chatId
      WHERE d.hook=? AND d.revision=? AND d.thread=? ORDER BY d.at DESC LIMIT 1`,row.id,grant.revision,thread)
    const chatId=prior?.chatId || randomUUID()
    const title=source(row.provider)+' · '+redact(event.title || event.thread).slice(0,100)
    const payload=redact(JSON.stringify({service:source(row.provider),actor,reason:event.reason,issue:event.thread,title:event.title.slice(0,1000),body:event.body.slice(0,24000),url:event.url.slice(0,1500)}))
    this.ws.enqueueMessage({chatId,recipients:[row.botId],text:title},{before:()=>{
      if(!prior) {
        this.ws.botProfiles.insertSideChat(chatId,row.botId)
        this.db.run('UPDATE chats SET name=? WHERE id=?',title,chatId)
        this.db.run('DELETE FROM chat_title_requests WHERE chatId=?',chatId)
      }
      if(row.provider==='linear' && !row.organization)this.db.run('UPDATE bot_provider_hooks SET organization=? WHERE id=?',org,row.id)
    },delivery:{systemSender:source(row.provider),bind:({id}: { id: string })=>{
      this.db.run('INSERT INTO bot_provider_deliveries VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',
        row.id,delivery,digest,now,row.generation,grant.revision,grant.account,actor,installation,thread,chatId,id,payload)
      this.replies.stage(row,grant.account,id,event.target)
    }}})
  }
}
