import type { Task, ServiceCard } from '../shared/renderer-models.mts'
import type { AccountOperations, MessageQueue, WorkspaceResources } from './workspace-resources.mts'
import type { BotProfiles } from './bot-profiles.mts'
import type { Database } from './database.mts'
import type { HostTool } from './adapters/types.mts'
import type { ServiceAccess } from './bot-service-access.mts'
import type { ComposioAccount } from './bot-service-composio.mts'
import type { ServiceCardAnswer, ServiceStatus, ConnectionResult } from './bot-service-types.mts'
import { randomUUID } from 'node:crypto'

export type CardContext = AccountOperations & Pick<WorkspaceResources, 'closed' | 'notify'> &
  Pick<MessageQueue, 'enqueueMessage'> & { botProfiles: Pick<BotProfiles, 'workspaceKind'> }

interface CardHost extends Pick<ServiceAccess,'db'|'checkBot'> {
  workspace: CardContext
  attempts: ReadonlyMap<string,{controller:AbortController}>
  tool(id:string,name:string): {url:string}
  signIn(id:string,name:string): Promise<ServiceStatus>
  connect(id:string,slug:string): Promise<ConnectionResult>
  cancelConnection(id:string,accountId:string): Promise<void>
  setKey(key:string): Promise<void>
  accounts(id:string): Promise<ComposioAccount[]>
}

interface CardScope { id: string, botId: string, chatId: string, accountId: string, verify: () => void }
interface CardSummary extends Omit<ServiceCard, 'needsKey'> { taskId: string }
interface CardRow extends CardSummary {
  chatId: string
  accountId: string
  expectedUrl: string | null
  pendingAccount: string | null
  revision: string | null
  updatedAt: number
}

const finalStates=new Set(['connected','declined','expired'])
export const serviceCardInstructions='When the owner asks to connect an app, or a tool reports that sign-in is needed, call bot_connect_app to show the owner a secure setup card. Use a Composio toolkit slug or the exact name of a configured OAuth MCP server. Never ask for keys in the chat or send login links. Wait for the owner to answer the card before using the app.'

export class BotServiceCards {
  readonly services: CardHost
  readonly ws: CardContext
  readonly db: Database
  readonly active: Set<string>
  timer: NodeJS.Timeout | null

  constructor(services: CardHost) {
    this.services=services
    this.ws=services.workspace
    this.db=services.db
    this.active=new Set()
    this.timer=null
    this.db.db.exec(`CREATE TABLE IF NOT EXISTS bot_service_cards(
      id TEXT PRIMARY KEY,botId TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
      chatId TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      taskId TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      accountId TEXT NOT NULL,kind TEXT NOT NULL,target TEXT NOT NULL,expectedUrl TEXT,
      state TEXT NOT NULL,pendingAccount TEXT,revision TEXT,updatedAt INTEGER NOT NULL,
      UNIQUE(taskId,kind,target))`)
    // An OAuth code verifier lives only in memory. On restart the same card offers a fresh sign-in.
    this.db.run("UPDATE bot_service_cards SET state='ready' WHERE state='opening'")
  }
  close() {if(this.timer) clearTimeout(this.timer);this.timer=null}
  watch() {
    if (this.ws.closed || this.timer || !this.db.get("SELECT 1 FROM bot_service_cards WHERE state='waiting' LIMIT 1")) return
    this.timer=setTimeout(async()=>{
      this.timer=null
      const jobs=this.db.all<Pick<ServiceCardAnswer, 'id' | 'cardId'>>("SELECT id AS cardId,botId AS id FROM bot_service_cards WHERE state='waiting'")
        .map(row=>this.ws.accountOperation(this.answer({...row,reply:'check'})))
      await Promise.allSettled(jobs)
      if (!this.ws.closed) this.watch()
    },5000)
    this.timer.unref?.()
  }
  attach(tasks: Pick<Task, 'id' | 'serviceCards'>[]) {
    const byId=new Map(tasks.map(t=>[t.id,t]))
    const hasKey=!!this.db.get('SELECT 1 FROM bot_composio_key')
    for (const {taskId,...card} of this.db.all<CardSummary>('SELECT id,taskId,botId,kind,target,state FROM bot_service_cards ORDER BY rowid')) {
      const task=byId.get(taskId)
      if (task) (task.serviceCards ??=[]).push({...card,needsKey:card.kind==='composio' && !hasKey})
    }
  }
  tool({id,botId,chatId,accountId,verify}: CardScope): HostTool {
    return {definition:{name:'bot_connect_app',description:'Show a secure sign-in card in this owner chat. The owner decides whether to connect. No credentials or URLs are accepted or returned.',
      inputSchema:{type:'object',additionalProperties:false,required:['kind','target'],properties:{
        kind:{type:'string',enum:['composio','oauth']},target:{type:'string',maxLength:100,description:'Composio toolkit slug (e.g. outlook, slack) or configured MCP tool name.'}}}},
      call:({kind,target,...extra})=>{
        verify()
        if (Object.keys(extra).length || typeof kind!=='string' || !['composio','oauth'].includes(kind) || typeof target!=='string' ||
            !(kind==='oauth' ? /^[a-zA-Z0-9_-]{1,64}$/ : /^[a-z0-9_-]{1,100}$/).test(target))
          throw new Error('请选择 Composio 应用或此 Bot 已配置的 MCP 工具。')
        const url=kind==='oauth' ? this.services.tool(botId,target).url : null
        const old=this.db.get<Pick<CardRow, 'id' | 'state'>>('SELECT id,state FROM bot_service_cards WHERE taskId=? AND kind=? AND target=?',id,kind,target)
        if (old) return {id:old.id,state:old.state}
        const cardId=randomUUID()
        this.db.run(`INSERT INTO bot_service_cards(id,taskId,botId,chatId,accountId,kind,target,expectedUrl,state,updatedAt)
          VALUES(?,?,?,?,?,?,?,?,'ready',?)`,cardId,id,botId,chatId,accountId,kind,target,url,Date.now())
        this.ws.notify()
        return {id:cardId,state:'ready',message:'登录卡片已出现在此聊天，请等待主人操作。'}
      }}
  }
  row({id,cardId}: Pick<ServiceCardAnswer, 'id' | 'cardId'>) {
    const row=this.db.get<CardRow>('SELECT * FROM bot_service_cards WHERE id=? AND botId=?',cardId,id)
    if (!row) throw new Error('登录卡片不属于当前 Bot 的私聊。')
    const bot=this.db.get<{ accountId: string, archived: number }>('SELECT accountId,archived FROM bots WHERE id=?',id)
    if (!bot || bot.archived || bot.accountId!==row.accountId || this.ws.botProfiles.workspaceKind(row.chatId,id)!=='private') {
      if (!finalStates.has(row.state)) {
        this.db.run("UPDATE bot_service_cards SET state='expired' WHERE id=?",cardId)
        this.ws.notify()
      }
      throw new Error('此登录卡片的 Bot 或会话绑定已更改。')
    }
    return row
  }
  finish(card: CardRow, state: 'connected' | 'declined') {
    const text=state==='connected' ? '已连接' : '暂不连接'
    this.ws.enqueueMessage({chatId:card.chatId,recipients:[card.botId],text:'服务连接卡 · '+card.target+' · '+text},
      {before:()=>{
        this.row({id:card.botId,cardId:card.id})
        if (!this.db.run("UPDATE bot_service_cards SET state=?,updatedAt=? WHERE id=? AND state NOT IN ('connected','declined','expired')",state,Date.now(),card.id).changes)
          throw new Error('登录卡片已处理。')
      }})
  }
  async answer(p: ServiceCardAnswer) {
    const card=this.row(p)
    if (finalStates.has(card.state)) return {state:card.state}
    if (p.reply==='decline') {
      if (this.active.has(card.id) && card.kind==='oauth') this.services.attempts.get(JSON.stringify([card.botId,card.target]))?.controller.abort()
      this.finish(card,'declined')
      if (card.kind==='composio' && card.pendingAccount) await this.services.cancelConnection(card.botId,card.pendingAccount)
      return
    }
    if (this.active.has(card.id)) return
    this.services.checkBot(card.botId)
    this.active.add(card.id)
    try {
      if (p.reply==='key') {
        if (card.kind!=='composio' || this.db.get('SELECT 1 FROM bot_composio_key') || !p.key?.trim()) throw new Error('此卡片无需项目密钥。')
        await this.services.setKey(p.key)
        this.ws.notify()
        return
      }
      if (p.reply==='check' && card.state==='waiting') {
        const key=this.db.get<{ revision: string }>('SELECT revision FROM bot_composio_key')?.revision
        if (card.revision===key && Date.now()-card.updatedAt<10*60_000) {
          const account=(await this.services.accounts(card.botId)).find(row=>row.id===card.pendingAccount && row.app===card.target)
          if (account?.status==='active') this.finish(card,'connected')
          if (!['failed','expired'].includes(account?.status || '')) return
        }
        this.db.run("UPDATE bot_service_cards SET state='ready',pendingAccount=NULL WHERE id=? AND state='waiting'",card.id)
        this.ws.notify()
        return
      }
      if (p.reply!=='connect' || card.state!=='ready') throw new Error('登录卡片状态已更新。')
      this.db.run("UPDATE bot_service_cards SET state='opening',updatedAt=? WHERE id=?",Date.now(),card.id)
      this.ws.notify()
      if (card.kind==='oauth') {
        if (this.services.tool(card.botId,card.target).url!==card.expectedUrl) throw new Error('此 MCP 地址已更改，请重新申请卡片。')
        await this.services.signIn(card.botId,card.target)
        this.finish(card,'connected')
      } else {
        const key=this.db.get<{ revision: string }>('SELECT revision FROM bot_composio_key')?.revision
        if (!key) throw new Error('请先添加 Composio 项目密钥。')
        const result=await this.services.connect(card.botId,card.target)
        if (this.row(p).state==='declined') {
          if (result.accountId) await this.services.cancelConnection(card.botId,result.accountId)
          return
        }
        if (result.ready) this.finish(card,'connected')
        else if (result.accountId) this.db.run("UPDATE bot_service_cards SET state='waiting',pendingAccount=?,revision=?,updatedAt=? WHERE id=? AND state='opening'",
          result.accountId,key,Date.now(),card.id)
      }
    } finally {
      this.active.delete(card.id)
      if (!this.ws.closed) {
        this.db.run("UPDATE bot_service_cards SET state='ready' WHERE id=? AND state='opening'",card.id)
        this.ws.notify()
        this.watch()
      }
    }
    return undefined
  }
}
