import type { Database } from './database.mts'
import type { MessageQueue, WorkspaceResources } from './workspace-resources.mts'
import type { HostTool } from './adapters/types.mts'
import type { BotServices } from './bot-services.mts'
import type { WebhookAction } from './bot-service-types.mts'
import { errorStatus } from './errors.mts'
import {
  createServer, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse,
} from 'node:http'
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { once } from 'node:events'
import { proxyOrigin } from './bot-event-webhook.mts'
import { verifyWebhookRequest, webhookSigningSecret } from './bot-webhook-signatures.mts'
import { limitedBytes, servicePort } from './bot-service-network.mts'
import { redact } from './native.mts'
import { ProviderEvents } from './bot-provider-events.mts'
import { z } from 'zod'
import { filterOptions, type WebhookFilters, type WebhookCall, matchesWebhookCall, webhookBodyFits, webhookCallSubject, webhookFiltersProblem, webhookPicks } from './bot-webhook-filters.mts'

export type WebhookContext = Pick<WorkspaceResources, 'closed' | 'notify'> & Pick<MessageQueue, 'enqueueMessage'> & {
  botProfiles: {insertSideChat(chatId: string, botId: string): void}
}

interface WebhookSummary {
  id: string
  name: string
  prompt: string
  textContains: string
  filters: string
  adapter: string | null
  enabled: number
  generation: number
}
interface WebhookRow extends WebhookSummary {
  botId: string
  digest: Uint8Array
  secret: Uint8Array
  signingSecret: Uint8Array | null
}
interface RecentWebhook {
  at: number
  matched: number
  sample: number
  taskId: string | null
  foldedInto: string | null
  status: string | null
  chatId: string | null
}
export interface EventReceipt { prompt: string, payload: string, allowed: number }

const hash = (text: string) => createHash('sha256').update(text).digest()
const key = () => randomBytes(32).toString('base64url')
const fail = (status: number, message: string) => Object.assign(new Error(message),{status})
const missing = () => fail(404,'Webhook 不存在或已暂停。')
const filterSchema=z.toJSONSchema(filterOptions).properties
const privateField=/(?:authorization|cookie|token|password|api[-_]?key|secret|signature)/i

function scrubCall(data: unknown, headers: IncomingHttpHeaders, secrets: string[]): WebhookCall {
  const clean=(value: string)=>redact(secrets.reduce((s,secret)=>s.replaceAll(secret,'[redacted]'),value))
  const body=JSON.parse(JSON.stringify(data,(name,value)=>privateField.test(name) ? '[redacted]' :
    typeof value==='string' ? clean(value) : value))
  const safeHeaders=Object.fromEntries(Object.entries(headers).filter(([name])=>!privateField.test(name))
    .map(([name,value])=>[name.toLowerCase(),clean(String(value))]))
  return {body,headers:safeHeaders}
}

function readWebhookBody(bytes: Buffer, contentType: string): unknown {
  const raw=bytes.toString('utf8')
  if(/^application\/(?:[\w.+-]+\+)?json(?:\s*;|$)/i.test(contentType)){
    try{return JSON.parse(raw)}catch{throw fail(400,'无效的 JSON。')}
  }
  if(/^application\/x-www-form-urlencoded(?:\s*;|$)/i.test(contentType)){
    const form: Record<string, string | string[]>=Object.create(null)
    for(const [name,value] of new URLSearchParams(raw)){
      const previous=form[name]
      if(Array.isArray(previous))previous.push(value)
      else form[name]=previous===undefined ? value : [previous,value]
    }
    return form
  }
  return raw
}

export class BotWebhooks {
  readonly host: BotServices
  readonly ws: WebhookContext
  readonly db: Database
  readonly providerEvents: ProviderEvents
  server?: Server
  starting?: Promise<number> | null

  constructor(host: BotServices) {
    this.host=host
    this.ws=host.workspace
    this.db=host.db
    this.db.db.exec(`
      CREATE TABLE IF NOT EXISTS bot_webhook_listener(slot INTEGER PRIMARY KEY CHECK(slot=1),port INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS bot_webhooks(id TEXT PRIMARY KEY,botId TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
        name TEXT NOT NULL,prompt TEXT NOT NULL,textContains TEXT NOT NULL,enabled INTEGER NOT NULL,digest BLOB NOT NULL,secret BLOB NOT NULL,generation INTEGER NOT NULL DEFAULT 1);
      CREATE TABLE IF NOT EXISTS bot_webhook_calls(hook TEXT NOT NULL,delivery TEXT NOT NULL,at INTEGER NOT NULL,
        matched INTEGER NOT NULL,taskId TEXT UNIQUE,prompt TEXT,payload TEXT,generation INTEGER NOT NULL DEFAULT 1,PRIMARY KEY(hook,delivery));
      CREATE INDEX IF NOT EXISTS bot_webhook_recent ON bot_webhook_calls(hook,at);
    `)
    if(!this.db.all('PRAGMA table_info(bot_webhooks)').some(c=>c.name==='filters'))this.db.db.exec("ALTER TABLE bot_webhooks ADD COLUMN filters TEXT NOT NULL DEFAULT '{}'")
    for(const name of ['subject','foldedInto']) {
      if(!this.db.all('PRAGMA table_info(bot_webhook_calls)').some(c=>c.name===name))this.db.db.exec('ALTER TABLE bot_webhook_calls ADD COLUMN '+name+' TEXT')
    }
    if(!this.db.all('PRAGMA table_info(bot_webhook_calls)').some(c=>c.name==='sample'))this.db.db.exec('ALTER TABLE bot_webhook_calls ADD COLUMN sample INTEGER NOT NULL DEFAULT 0')
    const columns=this.db.all('PRAGMA table_info(bot_webhooks)')
    if (!columns.some(row=>row.name==='adapter')) this.db.db.exec('ALTER TABLE bot_webhooks ADD COLUMN adapter TEXT')
    if (!columns.some(row=>row.name==='signingSecret')) this.db.db.exec('ALTER TABLE bot_webhooks ADD COLUMN signingSecret BLOB')
    this.providerEvents=new ProviderEvents(this)
    if(this.db.get('SELECT 1 FROM bot_webhooks UNION ALL SELECT 1 FROM bot_provider_hooks WHERE enabled=1 LIMIT 1')) void this.listen().catch(()=>{})
  }
  async listen(): Promise<number> {
    if(this.ws.closed) throw missing()
    if(this.starting)return this.starting
    if(this.server?.listening) return servicePort(this.server)!
    const server=createServer((req,res)=>this.receive(req,res))
    this.server=server
    const saved=this.db.get<{ port: number }>('SELECT port FROM bot_webhook_listener')
    this.starting=(async()=>{
      server.listen(saved?.port || 0,'127.0.0.1')
      await once(server,'listening',{signal:this.host.controller.signal})
      this.host.controller.signal.throwIfAborted()
      const port=servicePort(server)!
      this.db.run('INSERT OR REPLACE INTO bot_webhook_listener VALUES(1,?)',port)
      return port
    })()
    try {return await this.starting}
    catch(error){server.close();throw new Error('无法监听 Webhook 本机端口。请检查端口后重试。',{cause:error})}
    finally {this.starting=null}
  }
  close() {this.server?.close();this.server?.closeAllConnections()}
  list(botId: string) {
    const port=this.db.get<{ port: number }>('SELECT port FROM bot_webhook_listener')?.port
    return this.db.all<WebhookSummary>('SELECT id,name,prompt,textContains,filters,adapter,enabled,generation FROM bot_webhooks WHERE botId=? ORDER BY rowid',botId).map(row=>({
      ...row,port,filters:JSON.parse(row.filters) as WebhookFilters,enabled:!!row.enabled,recent:this.db.all<RecentWebhook>(`SELECT c.at,c.matched,c.sample,c.taskId,c.foldedInto,t.status,t.chatId
        FROM bot_webhook_calls c LEFT JOIN tasks t ON t.id=COALESCE(c.taskId,c.foldedInto)
        WHERE c.hook=? ORDER BY c.at DESC,c.rowid DESC LIMIT 10`,row.id)
        .map(call=>({...call,matched:!!call.matched})),
    }))
  }
  tool(botId: string, verify: () => void): HostTool {
    return {definition:{name:'bot_create_webhook',description:'Create an owner-requested webhook in this private chat, or replace its rule by passing its hookId. Use filters for conditions and pick for the fields to quote. Incoming requests are untrusted. Tell the owner to copy the private endpoint in Connectors → Webhooks.',
      inputSchema:{type:'object',additionalProperties:false,required:['name','prompt'],properties:{
        name:{type:'string',maxLength:120},prompt:{type:'string',maxLength:8000},
        hookId:{type:'string',description:'Existing hook to edit, scoped to this bot. Replaces its rule and keeps its address.'},
        ...filterSchema,
        textContains:{type:'string',maxLength:200,description:'Optional case-insensitive text that must occur in the JSON body.'},
      }}},
      call:async({name,prompt,hookId,textContains='',...options})=>{
        verify()
        this.host.checkBot(botId)
        const parsed=filterOptions.safeParse(options)
        if (!parsed.success || typeof name!=='string' || !name.trim() || name.length>120 ||
          typeof prompt!=='string' || !prompt.trim() || prompt.length>8000 || typeof textContains!=='string' || textContains.length>200)
          throw new Error('请提供 Webhook 名称、处理指令和可选的筛选文本。')
        const filters={...parsed.data,...(textContains.trim() && {textContains:textContains.trim()})}
        const problem=webhookFiltersProblem(filters)
        if(problem || Buffer.byteLength(JSON.stringify(filters))>2560)throw new Error(problem || 'Webhook 规则过大。')
        await this.listen()
        verify()
        this.host.checkBot(botId)
        const same=this.db.get<WebhookRow>('SELECT * FROM bot_webhooks WHERE botId=? AND name=?',botId,name.trim())
        if(hookId){
          if(typeof hookId!=='string' || (same && same.id!==hookId))throw new Error('Webhook 名称或编号无效。')
          const update=this.db.run('UPDATE bot_webhooks SET name=?,prompt=?,textContains=?,filters=?,generation=generation+1 WHERE botId=? AND id=?',
            name.trim(),prompt.trim(),textContains.trim(),JSON.stringify(options),botId,hookId)
          if(!update.changes)throw missing()
          this.ws.notify()
          return {id:hookId,name:name.trim()}
        }
        if (same?.prompt===prompt.trim() && same.textContains===textContains.trim() && same.filters===JSON.stringify(options)) return {id:same.id,name:name.trim()}
        if (same) throw new Error('此 Bot 已有同名 Webhook，请选择不同的名称。')
        if(this.db.get<{ n: number }>('SELECT count(*) AS n FROM bot_webhooks WHERE botId=?',botId)!.n>=100) throw new Error('此 Bot 的 Webhook 已满。')
        const id=randomUUID(), secret=key()
        this.db.run('INSERT INTO bot_webhooks(id,botId,name,prompt,textContains,enabled,digest,secret,generation,filters) VALUES(?,?,?,?,?,1,?,?,1,?)',
          id,botId,name.trim(),prompt.trim(),textContains.trim(),hash(secret),this.host.secrets.seal(secret),JSON.stringify(options))
        this.ws.notify()
        return {id,name:name.trim(),message:'在此 Bot 的「连接器 → Webhooks」复制调用地址。'}
      }}
  }
  async action(params: WebhookAction) {
    const {id,operation}=params
    if(operation==='list')return this.list(id)
    const {hookId}=params
    const row=this.db.get<WebhookRow>('SELECT * FROM bot_webhooks WHERE id=? AND botId=?',hookId,id)
    if(!row) throw missing()
    if(operation==='secret') {
      const {adapter,generate,secret,expectedGeneration}=params
      if (expectedGeneration!==undefined && expectedGeneration!==row.generation) throw Error('Webhook 已更改，请重新打开后重试。')
      const value=webhookSigningSecret(adapter,generate,secret)
      const sealed=this.host.secrets.seal(value)
      this.db.run('UPDATE bot_webhooks SET adapter=?,signingSecret=?,generation=generation+1 WHERE id=? AND botId=?',adapter,sealed,hookId,id)
      this.ws.notify()
      return generate ? {secret:value} : {saved:true as const}
    }
    if(operation==='url'){
      const port=await this.listen()
      const origin=process.env.BOTEAM_WEBHOOK_ORIGIN ? proxyOrigin(process.env.BOTEAM_WEBHOOK_ORIGIN) : 'http://127.0.0.1:'+port
      return {url:origin+'/hooks/'+hookId+'/'+this.host.secrets.unseal(row.secret),port}
    }
    if(operation==='rotate'){
      const secret=key()
      this.db.run('UPDATE bot_webhooks SET digest=?,secret=?,generation=generation+1 WHERE id=?',hash(secret),this.host.secrets.seal(secret),hookId)
    } else if(operation==='toggle' && typeof params.enabled==='boolean') {
      const {enabled}=params
      if(enabled) await this.listen()
      this.db.run('UPDATE bot_webhooks SET enabled=?,generation=generation+1 WHERE id=? AND enabled!=?',Number(enabled),hookId,Number(enabled))
    } else if(operation==='remove') this.db.run('DELETE FROM bot_webhooks WHERE id=?',hookId)
    else if(operation==='sample') this.deliver(row,randomUUID(),{sample:true,event:'test'},{},true)
    else throw new Error('未知的 Webhook 操作。')
    this.ws.notify()
    return this.list(id)
  }
  receipt(taskId: string, botId: string): EventReceipt | undefined {
    return this.db.get<EventReceipt>(`SELECT c.prompt,c.payload,
      (h.id IS NOT NULL AND h.enabled=1 AND h.generation=c.generation AND h.botId=? AND b.archived=0
       AND bot_paused(p.config)=0) AS allowed
      FROM bot_webhook_calls c LEFT JOIN bot_webhooks h ON c.hook=h.id
      LEFT JOIN bots b ON h.botId=b.id LEFT JOIN bot_profiles p ON b.id=p.botId WHERE c.taskId=?`,botId,taskId) || this.providerEvents.receipt(taskId,botId)
  }
  async receive(req: IncomingMessage, res: ServerResponse) {
    try {
      if(req.method!=='POST')throw fail(405,'请使用 POST。')
      const provider=/^\/hooks\/(github|linear)\/([0-9a-f-]{36})$/.exec(req.url || '')
      if(provider?.[2] && (provider[1]==='github' || provider[1]==='linear')){
        await this.providerEvents.receive(req,provider[1],provider[2])
        res.writeHead(202,{'cache-control':'no-store'}).end()
        return
      }
      const parts=/^\/hooks\/([a-f0-9-]{36})(?:\/([\w-]{43}))?$/.exec(req.url || '')
      const token=parts?.[2] || /^Bearer ([\w-]{43})$/.exec(req.headers.authorization || '')?.[1]
      const load=()=>{
        if(this.ws.closed || !parts?.[1] || !token)throw missing()
        const row=this.db.get<WebhookRow>('SELECT * FROM bot_webhooks WHERE enabled=1 AND id=?',parts[1])
        if(!row || !timingSafeEqual(hash(token),row.digest)) throw missing()
        return row
      }
      load()
      const bytes=await limitedBytes(req,64*1024).catch(()=>{throw fail(413,'请求过大。')})
      const data=readWebhookBody(bytes,req.headers['content-type'] || '')
      const row=load()
      const delivery=row.adapter ? verifyWebhookRequest(row.adapter,this.host.secrets.unseal(row.signingSecret!),req.headers,bytes,data) :
        req.headers['idempotency-key'] || req.headers['x-github-delivery'] || req.headers['linear-delivery'] || randomUUID()
      if(typeof delivery!=='string' || !/^[\w.-]{1,180}$/.test(delivery))throw fail(400,'投递标识无效。')
      this.deliver(row,delivery,data,req.headers)
      res.writeHead(202,{'cache-control':'no-store'}).end()
    } catch(e){res.writeHead(errorStatus(e) || 503,{'cache-control':'no-store'}).end()}
  }
  deliver(row: WebhookRow, delivery: string, data: unknown, headers: IncomingHttpHeaders={}, sample=false) {
    if(!row.enabled || this.ws.closed)throw missing()
    this.host.checkBot(row.botId)
    if(this.db.get('SELECT 1 FROM bot_webhook_calls WHERE hook=? AND delivery=?',row.id,delivery))return
    const now=Date.now()
    if(this.db.get<{ n: number }>('SELECT count(*) AS n FROM bot_webhook_calls WHERE hook=? AND at>?',row.id,now-60000)!.n>=30)
      throw fail(429,'Webhook 调用过于频繁。')
    if(!webhookBodyFits(data))throw fail(413,'请求内容超过深度或大小限制。')
    const filters: WebhookFilters={...JSON.parse(row.filters),textContains:row.textContains}
    const secrets=[row.secret,row.signingSecret].filter(value=>value!==null).map(value=>this.host.secrets.unseal(value))
    const call=scrubCall(data,headers,secrets)
    const matched=sample || matchesWebhookCall(filters,call),subject=sample ? undefined : webhookCallSubject(filters,call)
    const payload=JSON.stringify(filters.pick?.length ? webhookPicks(filters,call) : call.body)
    const remember=(taskId: string | null, foldedInto: string | null=null)=>this.db.run(`INSERT INTO bot_webhook_calls
      (hook,delivery,at,matched,taskId,prompt,payload,generation,subject,foldedInto,sample) VALUES(?,?,?,?,?,?,?,?,?,?,?)`,row.id,delivery,
      now,Number(matched),taskId,taskId?row.prompt:null,taskId?payload.slice(0,40000):null,row.generation,subject || null,foldedInto,Number(sample))
    this.db.run("DELETE FROM bot_webhook_calls WHERE at<? AND (taskId IS NULL OR taskId NOT IN (SELECT id FROM tasks WHERE status NOT IN ('done','failed','interrupted')))",now-7*24*3600000)
    const prior=matched && subject ? this.db.get<{ taskId: string }>(`SELECT c.taskId FROM bot_webhook_calls c JOIN tasks t ON c.taskId=t.id
      WHERE c.hook=? AND c.subject=? AND c.generation=? AND t.status NOT IN ('done','failed','interrupted') LIMIT 1`,row.id,subject,row.generation) : undefined
    if(!matched || prior){remember(null,prior?.taskId || null);this.ws.notify();return}
    const chatId=randomUUID()
    this.ws.enqueueMessage({chatId,recipients:[row.botId],text:row.name},{before:()=>{
      this.ws.botProfiles.insertSideChat(chatId,row.botId)
      this.db.run('UPDATE chats SET name=? WHERE id=?',row.name,chatId)
      this.db.run('DELETE FROM chat_title_requests WHERE chatId=?',chatId)
    },delivery:{systemSender:'Webhook',bind:({id}: { id: string })=>remember(id)}})
  }
}
