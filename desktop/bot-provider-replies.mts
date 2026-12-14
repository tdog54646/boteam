import type { Database } from './database.mts'
import type { NativeGrant } from './bot-native-connectors.mts'
import type { NativeProvider, ServiceRequest } from './bot-service-types.mts'
import type { ProviderHost, EventReceipt, ProviderHook, ProviderGrant, ProviderPayload, ReplyTarget, DeliveryContext } from './bot-provider-types.mts'
import { randomBytes } from 'node:crypto'
import { limitedBytes, serviceFetch } from './bot-service-network.mts'
import { postLinearComment } from './bot-linear-user.mts'

interface ReplyRow {
  hook: string
  account: string
  provider: NativeProvider
  revision: string
  state: string
  target: string
  marker: string
}
interface CommentResponse {
  id?: number
  data?: { addComment?: { commentEdge?: { node?: { id?: string } } } }
}

const nodeId = (value: unknown): value is string => typeof value==='string' && /^[a-z0-9_+=/-]{4,250}$/i.test(value)
const digits = (value: unknown) => /^[1-9]\d{0,19}$/.test(String(value))
const uuid = (value: unknown): value is string => typeof value==='string' && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(value)

export function replyTarget(provider: NativeProvider, kind: string | undefined, p: ProviderPayload): ReplyTarget | undefined {
  if(provider==='linear') {
    if (!p.data) return
    const comment=p.type==='Comment', issueId=comment ? p.data.issueId : p.data.id
    const parentId=comment && (p.data.parentId || p.data.id)
    if (uuid(issueId)) {
      if (!comment) return {issueId}
      if (uuid(parentId)) return {issueId,parentId}
    }
  } else if(kind==='pull_request_review_comment') {
    const name=p.repository?.full_name, number=p.pull_request?.number, comment=p.comment?.in_reply_to_id || p.comment?.id
    if(typeof name==='string' && /^[\w-]+\/[\w.-]+$/.test(name) && !name.endsWith('/.') && !name.endsWith('/..') && digits(number) && digits(comment))
      return {reviewPath:'/repos/'+name+'/pulls/'+number+'/comments/'+comment+'/replies'}
  } else {
    const subjectId=(p.issue || p.pull_request)?.node_id
    if(nodeId(subjectId))return {subjectId}
  }
  return undefined
}

async function publish(send: ServiceRequest | undefined, provider: NativeProvider, target: ReplyTarget, body: string, token: string, signal: AbortSignal, claim: () => void) {
  if(provider==='linear') {
    if (!('issueId' in target)) throw Error('服务未确认回帖。')
    await postLinearComment(send,token,signal,{...target,body},claim)
  } else {
    if ('issueId' in target) throw Error('服务未确认回帖。')
    const review='reviewPath' in target
    const url='https://api.github.com'+(review?target.reviewPath:'/graphql')
    const payload=review ? {body} : {query:'mutation Reply($input:AddCommentInput!){addComment(input:$input){commentEdge{node{id}}}}',variables:{input:{body,subjectId:target.subjectId}}}
    claim()
    const result=await serviceFetch(url,send)(url,{signal,method:'POST',
      headers:{'content-type':'application/json',accept:'application/json',authorization:'Bearer '+token,'user-agent':'BoTeam'},body:JSON.stringify(payload)})
    const response: CommentResponse=JSON.parse((await limitedBytes(result.body)).toString('utf8'))
    if(!result.ok || !(review ? response.id : response.data?.addComment?.commentEdge?.node?.id))throw Error('服务未确认回帖。')
  }
}

interface ReplyEvents {
  host: ProviderHost
  db: Database
  allows(row: Pick<ProviderHook,'botId'|'provider'>, account: string, actor: string, installation: string): boolean
  receipt(taskId: string, botId: string): EventReceipt | undefined
}

export class ProviderReplies {
  readonly events: ReplyEvents
  readonly db: Database
  readonly host: ProviderHost

  constructor(events: ReplyEvents) {
    this.events=events
    this.db=events.db
    this.host=events.host
    this.db.db.exec(`
      CREATE TABLE IF NOT EXISTS bot_provider_reply_prefs(hook TEXT NOT NULL REFERENCES bot_provider_hooks(id) ON DELETE CASCADE,
        account TEXT NOT NULL,enabled INTEGER NOT NULL,PRIMARY KEY(hook,account));
      CREATE TABLE IF NOT EXISTS bot_provider_replies(taskId TEXT PRIMARY KEY REFERENCES bot_provider_deliveries(taskId) ON DELETE CASCADE,
        target TEXT NOT NULL,marker TEXT NOT NULL UNIQUE,state TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS bot_provider_rejections(hook TEXT NOT NULL REFERENCES bot_provider_hooks(id) ON DELETE CASCADE,
        digest TEXT NOT NULL,delivery TEXT NOT NULL,actor TEXT NOT NULL,thread TEXT NOT NULL,at INTEGER NOT NULL,
        PRIMARY KEY(hook,digest),UNIQUE(hook,delivery));
      CREATE INDEX IF NOT EXISTS bot_provider_rejection_limit ON bot_provider_rejections(hook,at);
    `)
  }
  enabled(hook: string, account: string) {
    return this.db.get<{ enabled: number }>('SELECT enabled FROM bot_provider_reply_prefs WHERE hook=? AND account=?',hook,account)?.enabled!==0
  }
  toggle(hook: string, account: string, enabled?: boolean) {
    if(typeof enabled!=='boolean')throw Error('请选择是否回帖。')
    this.db.transaction(()=>{
      this.db.run('INSERT OR REPLACE INTO bot_provider_reply_prefs VALUES(?,?,?)',hook,account,Number(enabled))
      if(!enabled)this.db.run(`UPDATE bot_provider_replies SET state='off' WHERE state='pending' AND taskId IN
        (SELECT taskId FROM bot_provider_deliveries WHERE hook=? AND account=?)`,hook,account)
    })
  }
  stage(row: ProviderHook, account: string, taskId: string, target?: ReplyTarget) {
    if(target && this.enabled(row.id,account))this.db.run("INSERT INTO bot_provider_replies VALUES(?,?,?,'pending')",taskId,JSON.stringify(target),randomBytes(12).toString('hex'))
  }
  echo(hook: string, account: string, body: string) {
    const tag=/— BoTeam · ([\da-f]{24})\s*$/.exec(body || '')?.[1]
    return !!tag && !!this.db.get(`SELECT 1 FROM bot_provider_replies r JOIN bot_provider_deliveries d ON d.taskId=r.taskId
      WHERE d.hook=? AND d.account=? AND r.marker=?`,hook,account,tag)
  }
  reject(row: ProviderHook, grant: ProviderGrant, {actor,thread,target,digest,delivery,installation,org}: DeliveryContext & { thread: string, target?: ReplyTarget }) {
    if(!target || !this.enabled(row.id,grant.account))return
    const now=Date.now(), day=86400000
    this.db.run('DELETE FROM bot_provider_rejections WHERE at<?',now-7*day)
    const prior=this.db.get<{ daily: number, recent: number | null, sameThread: number | null }>(`SELECT count(*) AS daily,sum(at>?) AS recent,max(actor=? AND thread=?) AS sameThread
      FROM bot_provider_rejections WHERE hook=? AND at>?`,now-60000,actor,thread,row.id,now-day)!
    if(prior.daily>=30 || (prior.recent ?? 0)>=3 || prior.sameThread)return
    const reserve=this.db.run('INSERT OR IGNORE INTO bot_provider_rejections VALUES(?,?,?,?,?,?)',row.id,digest,delivery,actor,thread,now)
    if(!reserve.changes)return
    const signal=AbortSignal.any([this.host.controller.signal,AbortSignal.timeout(10000)])
    const verify=()=>{
      signal.throwIfAborted()
      this.host.checkBot(row.botId)
      const hook=this.db.get<ProviderHook>('SELECT * FROM bot_provider_hooks WHERE id=? AND enabled=1 AND generation=?',row.id,row.generation)
      if(!process.env.BOTEAM_WEBHOOK_ORIGIN || !hook || !this.enabled(row.id,grant.account) || (row.provider==='linear' && hook.organization!==org))
        throw Error('事件接收已停止。')
      const valid=this.host.nativePeople.grant(row.botId,row.provider,grant.account,installation)
      if(valid?.revision!==grant.revision)throw Error('账号权限已更新。')
      const grants=this.db.all<{ account: string }>("SELECT account FROM bot_native_grants WHERE botId=? AND provider=? AND state='connected'",row.botId,row.provider)
      if(grants.some(g=>(row.provider==='github' || g.account===row.account) && this.events.allows(row,g.account,actor,installation)))
        throw Error('成员权限已更新。')
      return valid
    }
    // A denial never starts a model task or publishes content supplied by the sender.
    const send=async()=>{
      const token=await this.host.nativeConnectors.token(verify(),signal)
      await publish(this.host.send,row.provider,target,'Please ask this bot’s owner for access before making a request.',token,signal,verify)
    }
    void send().catch(()=>{})
  }
  async post(taskId: string, botId: string, answer: string, signal: AbortSignal) {
    const row=this.db.get<ReplyRow>(`SELECT r.*,d.revision,d.hook,d.account,h.provider FROM bot_provider_replies r JOIN bot_provider_deliveries d USING(taskId)
      JOIN bot_provider_hooks h ON h.id=d.hook WHERE r.taskId=? AND h.botId=?`,taskId,botId)
    if(!row || row.state==='off' || row.state==='sent')return ''
    const unknown='原议题回帖的投递结果未确认，请在服务中查看。'
    if(row.state==='sending' || row.state==='failed')return unknown
    const active=()=>this.events.receipt(taskId,botId)?.allowed===1 && this.enabled(row.hook,row.account)
    let claimed=false
    const claim=()=>{
      signal.throwIfAborted()
      if(!active() || !this.db.run("UPDATE bot_provider_replies SET state='sending' WHERE taskId=? AND state='pending'",taskId).changes)
        throw Error('回帖已停止。')
      claimed=true
    }
    if(!active())return ''
    try {
      const grant=this.db.get<NativeGrant>('SELECT * FROM bot_native_grants WHERE revision=?',row.revision)
      if (!grant) throw Error('账号权限已更新。')
      const token=await this.host.nativeConnectors.token(grant,signal)
      const target: ReplyTarget=JSON.parse(row.target)
      const body=answer.slice(0,48000)+'\n\n— BoTeam · '+row.marker
      await publish(this.host.send,row.provider,target,body,token,signal,claim)
      this.db.run("UPDATE bot_provider_replies SET state='sent' WHERE taskId=?",taskId)
      return ''
    } catch {
      if(this.host.workspace.closed || !active())return ''
      const saved=this.db.run("UPDATE bot_provider_replies SET state='failed' WHERE taskId=? AND state=?",taskId,claimed ? 'sending' : 'pending')
      return saved.changes ? unknown : ''
    }
  }
}
