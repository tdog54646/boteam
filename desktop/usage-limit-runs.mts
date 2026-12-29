import { accountProvider, isProfileProvider } from '../shared/provider-accounts.mts'
import { automaticResumeUntil } from '../shared/workspace-deadlines.mts'
import type { TurnSelection } from './bot-memory-types.mts'
import { turnContinuation, turnSettings } from './turn-data.mts'
import { errorMessage } from './errors.mts'
import type { Task } from '../shared/renderer-models.mts'
import type { Database } from './database.mts'
import type { RunningTurn, QueuedTurn, ResumeClaim } from './workspace-types.mts'
import type { ActorDirectory, TaskControl, WorkspaceResources } from './workspace-resources.mts'
import type { ComposerSettings } from './composer.mts'
import type { BotItems } from './bot-items.mts'
import type { GroupReviews } from './group-reviews.mts'
import type { BotDelegations } from './bot-delegations.mts'
import type { NativeThread, TaskRow } from './rows.mts'
import { nextAccount, resolveNextAccount, switchAfterLimit } from './account-switch.mts'
import { readProviderAccounts } from './provider-accounts.mts'
import type { AttachmentStore } from './attachments.mts'
import { currentPayer, type AccountSubscriptions } from './account-subscriptions.mts'
import type { Accounts } from './accounts.mts'
import { readAgentSettings } from './agent-settings.mts'

type UsageContext = Omit<TaskControl, 'activeNativeTurn'> & Pick<ActorDirectory, 'scopeActor' | 'chatBot'> &
  Pick<WorkspaceResources, 'db' | 'adapters' | 'closed' | 'notify'> & {
    botProfiles: {isPaused(id: string): boolean; items: Pick<BotItems, 'usageLimitWait'>}
    composer: Pick<ComposerSettings, 'readQuota'>
    accounts: Pick<Accounts,'updating'>
    attachments: Pick<AttachmentStore,'claim'>
    subscriptions: Pick<AccountSubscriptions,'entries'>
    botDelegations: Pick<BotDelegations, 'advance' | 'relation'>
    reviews: Pick<GroupReviews, 'advance' | 'relation'>
    schedules: {canResume(id: string): boolean}
  }

export interface ResumeWindow {
  autoCanceled: number | null
  resetsAt: number | null
  endedAt: number | null
  chain: number | null
}

interface UsageCut extends Pick<TaskRow, 'chatId' | 'botId' | 'accountId' | 'runSettings' | 'messageId' | 'groupCutoff' | 'verifiedKey'>, NativeThread, ResumeWindow {
  taskId: string
  replyId: string
  provider: string
  context: string
  chain: number
  endedAt: number
  autoCanceled: number
  wake?: {id:string;revision:number;sourceReset:number|null}
}
type ResetKnown = UsageCut & {resetsAt: number}

const resumeDelay = 15_000
const grace = 10*60_000
const automaticLimit = 5
const labels: Record<string, string> = {codex:'Codex',claude:'Claude',antigravity:'Antigravity',opencode:'OpenCode',devin:'Devin'}
const cutRows = (join: 'JOIN' | 'CROSS JOIN') => `SELECT s.*,t.chatId,t.botId,t.accountId,t.runSettings,t.messageId,t.groupCutoff,t.verifiedKey,
  r.id AS replyId,a.provider FROM usage_limit_runs s ${join} tasks t ON t.id=s.taskId AND t.status='quota'
  JOIN messages r ON r.taskId=t.id JOIN accounts a ON a.id=t.accountId`

export class UsageLimitRuns {
  readonly ws: UsageContext
  readonly db: Database
  readonly pending: Map<string, Promise<void>>
  readonly queued: Set<string>
  readonly retryAfter: Map<string, number>
  hasWaits?: boolean
  itemRefresh?: boolean
  timer?: NodeJS.Timeout

  constructor(ws: UsageContext) {
    this.ws = ws
    this.db = ws.db
    this.pending = new Map()
    this.queued = new Set()
    this.retryAfter = new Map()
    this.db.db.exec(`CREATE TABLE IF NOT EXISTS usage_limit_runs(
      taskId TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE, threadId TEXT NOT NULL,
      cwd TEXT NOT NULL,resetsAt INTEGER,autoCanceled INTEGER NOT NULL DEFAULT 0,chain INTEGER NOT NULL,
      endedAt INTEGER NOT NULL,context TEXT NOT NULL)`)
    this.cancelRemovedBots()
  }
  cancelRemovedBots() {
    // Also repair existing waits from versions that archived only the Bot.
    this.db.run(`UPDATE usage_limit_runs SET autoCanceled=1 WHERE autoCanceled=0 AND taskId IN
      (SELECT t.id FROM tasks t JOIN bots b ON b.id=t.botId WHERE t.status='quota' AND b.archived=1)`)
  }
  // Keep the original reset intact. A manual preference change, pause, or
  // cancelled wait invalidates the earlier cross-account wake across restarts.
  #scheduled(cut:UsageCut) {
    if (cut.autoCanceled || !cut.context.includes('"switchWake"')) return cut
    let plan
    try { plan=turnContinuation(cut.context).switchWake } catch { return cut }
    if (!plan || plan.at<=cut.endedAt || (cut.resetsAt!==null && plan.at>=cut.resetsAt) ||
        !this.enabled({...cut,resetsAt:plan.at})) return cut
    const settings=readProviderAccounts(this.db)
    if (!settings.automatic || plan.revision!==settings.revision) return cut
    return {...cut,resetsAt:plan.at,wake:{id:plan.id,revision:plan.revision,sourceReset:cut.resetsAt}}
  }
  cut(id: string) {
    const cut=this.db.get<UsageCut>(cutRows('JOIN')+' WHERE s.taskId=?',id)
    return cut && this.#scheduled(cut)
  }
  #cuts(ordered = false) {
    // Probe at most 513 keys. Start from small sets of stops to avoid a
    // task scan after each turn. Resumed stops can outlive the wait, so
    // leave large archives to the normal query planner.
    const many = this.db.get('SELECT 1 FROM usage_limit_runs LIMIT 1 OFFSET 512')
    const sql = cutRows(many ? 'JOIN' : 'CROSS JOIN')
    return this.db.all<UsageCut>(ordered ? sql+' ORDER BY s.resetsAt,s.taskId' : sql).map(cut=>this.#scheduled(cut))
  }
  enabled(cut: ResumeWindow,now=Date.now()): cut is ResumeWindow & {resetsAt: number} {
    return cut.resetsAt !== null && cut.chain !== null && cut.endedAt !== null && !cut.autoCanceled && cut.chain<automaticLimit && cut.resetsAt>cut.endedAt &&
      now < automaticResumeUntil(cut.resetsAt) && readAgentSettings(this.db).autoContinueUsageLimits!==false
  }
  stop(task: QueuedTurn,scope: RunningTurn,error: {message: string; resetsAt?: unknown},memory?: TurnSelection) {
    if (!scope.verified || !scope.threadId || !scope.cwd || task.origin || task.slashCommand || task.requiresPlugin) return false
    const {guest,sharedDirect,channelInvitation,publishReview,dispatchIntent} = task
    const now = Date.now()
    const {threadId, cwd} = scope
    const reset = typeof error.resetsAt === 'number' && Number.isSafeInteger(error.resetsAt) ? error.resetsAt : null
    this.db.transaction(() => {
      this.db.run(`INSERT INTO usage_limit_runs(taskId,threadId,cwd,resetsAt,chain,endedAt,context) VALUES(?,?,?,?,?,?,?)
        ON CONFLICT(taskId) DO UPDATE SET threadId=excluded.threadId,cwd=excluded.cwd,resetsAt=excluded.resetsAt,
        autoCanceled=0,chain=excluded.chain,endedAt=excluded.endedAt,context=excluded.context`,
        task.id,threadId,cwd,reset,task.quotaResume?.chain || 0,now,
        JSON.stringify({guest,sharedDirect,channelInvitation,publishReview,dispatchIntent,memory,skipAccountSwitch:scope.skipAccountSwitch}))
      this.db.run("UPDATE tasks SET status='quota',approval=NULL,error=?,completedAt=? WHERE id=?",
        error.message,new Date(now).toISOString(),task.id)
    })
    return true
  }
  #source(cut: UsageCut) {
    const {ws,db} = this
    if (!cut.botId.startsWith('agent:') || accountProvider(cut.botId.slice(6))!==cut.provider || ws.botDelegations.relation(cut.taskId) || ws.reviews.relation(cut.taskId)) return
    const account = db.account(cut.accountId)
    let prefs
    try {
      prefs = turnSettings(cut.runSettings)
      const context=turnContinuation(cut.context)
      if (cut.verifiedKey!==account.identity || prefs.goalObjective || prefs.slashCommand ||
          context.dispatchIntent || context.skipAccountSwitch) return
    } catch { return }
    return {account, model:prefs.model || account.model || '', unavailable:ws.accounts.updating,
      identity:db.get<{identity:string}>('SELECT identity FROM tasks WHERE id=?',cut.taskId)?.identity,
      subscription:(id:string) => currentPayer(ws.subscriptions,id),
    }
  }
  // A native continuation only needs "continue". A fresh login needs the
  // exact original request and the attachment IDs already bound to it.
  #originalInput(cut:UsageCut) {
    const {chatId,messageId} = cut
    const original = this.db.required<{text:string}>("SELECT text FROM messages WHERE id=? AND chatId=? AND author='user'",messageId,chatId)
    const files = this.db.all<{id:string;scope:string}>(`SELECT a.id,a.scope FROM attachments a
      JOIN message_attachments m ON m.attachmentId=a.id WHERE m.messageId=? ORDER BY a.rowid`,messageId)
    const attached = this.ws.attachments.claim({chatId,messageId,reuseMessageId:messageId,
      ids:files.filter(a=>!a.scope.startsWith('crop:')).map(a=>a.id),imageIds:files.filter(a=>a.scope.startsWith('crop:')).map(a=>a.id)})
    return {prompt:[original.text,attached.context].filter(Boolean).join('\n\n'),attachments:attached.attachments}
  }
  switchStopped(task: QueuedTurn, revision: number): QueuedTurn | undefined {
    const {db,ws} = this
    const {account,bot,id} = task
    if (ws.closed || !bot.ordinary || task.origin || task.slashCommand || task.goalObjective ||
        task.dispatchIntent || ws.botDelegations.relation(id) || ws.reviews.relation(id)) return
    const cut = this.cut(id)
    if (!cut || cut.autoCanceled || cut.verifiedKey !== account.identity || cut.accountId !== account.id ||
        db.get('SELECT 1 FROM chat_organization WHERE chatId=? AND archived=1',task.chatId) ||
        !db.get('SELECT 1 FROM threads WHERE chatId=? AND botId=? AND accountId=? AND threadId=? AND cwd=?',
          task.chatId,bot.id,account.id,cut.threadId,cut.cwd)) return
    const triedAccounts = [...task.triedAccounts ?? [],account.id]
    const source = this.#source(cut)
    if (!source) return
    if (task.quotaResume && !task.quotaResume.switched && readProviderAccounts(db).automatic &&
        !isProfileProvider(account.provider)) {
      try { task={...task,...this.#originalInput(cut)} }
      catch { return } // Keep the original wait intact if an attachment can no longer be claimed.
    }
    const next = switchAfterLimit(db,{...source,visited:triedAccounts},cut.resetsAt,revision)
    // Profiles own their session databases. Rotate future launches only, with
    // the original thread, reply, and any automatic reset wait left in place.
    if (isProfileProvider(account.provider)) return
    if (!next) {
      const settings=readProviderAccounts(db)
      if (settings.automatic && settings.revision===revision) {
        const {retry}=resolveNextAccount(db,source,settings)
        if (retry && (cut.resetsAt===null || retry.at<cut.resetsAt) && this.enabled({...cut,resetsAt:retry.at}))
          db.run("UPDATE usage_limit_runs SET context=json_set(context,'$.switchWake',json(?)) WHERE taskId=? AND endedAt=?",
            JSON.stringify({...retry,revision}),id,cut.endedAt)
      }
      return
    }
    return {...task,triedAccounts,account:next,bot:{...bot,accountId:next.id},
      quotaResume:{auto:false,switched:true,endedAt:cut.endedAt,chain:cut.chain+1,threadId:cut.threadId,cwd:cut.cwd}}
  }
  snapshot(tasks: Task[]) {
    if (!tasks.some(t=>t.status==='quota')) return
    const index = new Map(this.#cuts().map(cut=>[cut.taskId,cut]))
    for (const task of tasks) {
      const cut = index.get(task.id)
      if (!cut) continue
      task.usageLimit = {endedAt:cut.endedAt,queued:this.queued.has(task.id),resetsAt:cut.resetsAt,automatic:this.enabled(cut),provider:cut.provider}
      if (task.usageLimit.queued || !cut.botId.startsWith('agent:') || (cut.resetsAt && cut.resetsAt<=Date.now())) continue
      const source = this.#source(cut)
      if (!source) continue
      const settings = readProviderAccounts(this.db)
      if (isProfileProvider(cut.provider)) {
        if (settings.selected[cut.provider] && settings.selected[cut.provider]!==cut.accountId) task.usageLimit.reason='profile'
        continue
      }
      const {account:next,reason}=resolveNextAccount(this.db,source,settings)
      if (!next && settings.automatic) task.usageLimit.reason=reason
      if (next) task.usageLimit.next = {id:next.id,label:[next.note || next.email || labels[cut.provider] || cut.provider,next.organization].filter(Boolean).join(' · '),automatic:settings.automatic}
    }
  }
  itemsChanged() {
    if (this.itemRefresh || !this.timer || this.ws.closed) return
    this.itemRefresh=true
    queueMicrotask(()=>{ this.itemRefresh=false; this.refresh() })
  }
  refresh() {
    if (this.ws.closed) return
    clearTimeout(this.timer)
    this.timer=undefined
    const cuts = this.#cuts()
    const now = Date.now()
    const byId = new Map(cuts.map(cut=>[cut.taskId,cut]))
    // Revisit saved waits even when the app restarted with no remaining worker stop.
    if (cuts.length || this.hasWaits!==false) this.reconcileItems(byId,now)
    if (!cuts.length) return
    const soonest = Math.min(...cuts.filter((c): c is ResetKnown => this.enabled(c,now) && !this.queued.has(c.taskId) && !this.pending.has(c.taskId))
      .map(c=>Math.max(c.resetsAt+resumeDelay,this.retryAfter.get(c.taskId) || 0)))
    this.timer = setTimeout(() => void this.tick().catch((error: unknown)=>{
      if (!this.ws.closed) console.warn('[usage limit]',errorMessage(error))
    }),Math.max(20,Math.min(60_000,soonest-now)))
    this.timer.unref()
  }
  reconcileItems(cuts: Map<string, UsageCut>,now: number) {
    const db = this.db
    const items = db.all<{ id: string; botId: string; status: string; waitNote: string }>(`SELECT i.id,i.botId,i.status,i.waitNote FROM bot_items i WHERE
      (i.status='working' AND EXISTS (SELECT 1 FROM bot_item_links l WHERE l.itemId=i.id AND l.kind='dispatch')) OR
      (i.status='waiting' AND (SELECT actor FROM bot_item_events e WHERE e.itemId=i.id AND e.kind='status'
      ORDER BY createdAt DESC,rowid DESC LIMIT 1)='usage_limit')`)
    this.hasWaits = false
    for (const item of items) {
      const live = db.all<{ id: string }>(`SELECT t.id FROM bot_item_links l LEFT JOIN tasks t ON l.ref=t.id
        WHERE l.itemId=? AND l.kind='dispatch' AND (t.status IS NULL OR t.status IN ('running','approval','queued','quota','waiting_parent'))`,item.id)
      const stops = live.map(t=>cuts.get(t.id))
      let note: string | null = null
      if (stops.length && stops.every((c): c is ResetKnown => !!c?.resetsAt && c.resetsAt+(this.enabled(c,now) ? grace:0)>now)) {
        const cut = stops.reduce((a,b)=>a.resetsAt<=b.resetsAt?a:b)
        const at = new Intl.DateTimeFormat(undefined,{month:'short',day:'numeric',hour:'numeric',minute:'2-digit'}).format(cut.resetsAt)
        note = (labels[cut.provider] || cut.provider)+(this.enabled(cut,now) ? ' 将于 '+at+' 继续' : ' 额度将于 '+at+' 重置')
      }
      if (note) this.hasWaits=true
      if ((note && (item.status!=='waiting' || item.waitNote!==note)) || (!note && item.status==='waiting'))
        this.ws.botProfiles.items.usageLimitWait(item,note)
    }
  }
  supersede(chatId: string,botId: string,id: string) {
    const older = this.db.all<{ id: string }>(`SELECT id FROM tasks WHERE chatId=? AND botId=? AND status='quota'
      AND rowid<(SELECT rowid FROM tasks WHERE id=?)`,chatId,botId,id)
    for (const row of older) {
      this.ws.interruptTask(row.id)
      this.ws.reviews.advance(row.id)
      this.ws.botDelegations.advance(row.id)
    }
  }
  cancelAuto(id: string,endedAt?: number) {
    const cut=this.cut(id)
    if (!cut || (endedAt!==undefined && cut.endedAt!==endedAt)) throw new Error('这次额度等待已经结束。')
    this.db.run('UPDATE usage_limit_runs SET autoCanceled=1 WHERE taskId=?',id)
    this.refresh()
    this.ws.notify()
  }
  async tick() {
    if (this.ws.closed) return
    const now = Date.now()
    try {
      const due = this.#cuts(true).filter((c): c is ResetKnown => this.enabled(c,now) &&
        !this.queued.has(c.taskId) && !this.pending.has(c.taskId) && Math.max(c.resetsAt+resumeDelay,this.retryAfter.get(c.taskId)||0)<=now).slice(0,2)
      for (const cut of due) if (!this.pending.has(cut.taskId) && this.cut(cut.taskId)) await this.check(cut)
    } finally { this.refresh(); if (!this.ws.closed) this.ws.notify() }
  }
  check(cut: ResetKnown) {
    const job = (async()=>{
      const {ws,db} = this
      const account = db.account(cut.accountId), model = turnSettings(cut.runSettings).model
      if (ws.botProfiles.isPaused(cut.botId) || db.get<{ archived: number }>('SELECT archived FROM chat_organization WHERE chatId=?',cut.chatId)?.archived) {
        this.retryLater(cut.taskId)
        return
      }
      if (cut.wake) {
        const source=this.#source(cut)
        const settings=readProviderAccounts(db)
        const target=source && nextAccount(db,source,settings)
        if (target?.id===cut.wake.id && settings.revision===cut.wake.revision && settings.automatic) {
          // The wait was based on an actual provider reset. Recheck before
          // handing off, including any pause made while the CLI was reading.
          await ws.composer.readQuota(target,model || target.model || '',true).catch(()=>null)
          const current=!ws.closed && this.cut(cut.taskId)
          if (!current || current.endedAt!==cut.endedAt || !this.enabled(current) ||
              current.wake?.id!==target.id || current.wake.revision!==cut.wake.revision) return
          const latest=this.#source(current)
          if (latest && nextAccount(db,latest)?.id===target.id)
            return this.resume(cut.taskId,true,cut.endedAt,target.id)
        }
        db.run("UPDATE usage_limit_runs SET context=json_remove(context,'$.switchWake') WHERE taskId=? AND endedAt=?",
          cut.taskId,cut.endedAt)
        return
      }
      if (ws.adapters[cut.provider]?.quota) {
        const reading = await ws.composer.readQuota(account,model || account.model || '',true).catch(()=>null)
        const current = !ws.closed && this.cut(cut.taskId)
        if (!current || current.endedAt!==cut.endedAt || !this.enabled(current)) return
        const spent = reading?.windows?.filter(w=>w.remainingPercent===0)
        if (spent?.length) {
          const until = Math.max(...spent.map(w=>w.resetsAt || 0))
          if (until>Date.now()) db.run('UPDATE usage_limit_runs SET resetsAt=? WHERE taskId=?',until,cut.taskId)
          this.retryLater(cut.taskId)
          return
        }
        if (!reading && Date.now()<cut.resetsAt+135_000) { this.retryLater(cut.taskId); return }
      }
      this.resume(cut.taskId,true)
    })().catch((error: unknown)=>{
      if (!this.ws.closed && this.cut(cut.taskId)) {
        this.cancelAuto(cut.taskId)
        this.ws.event(cut.taskId,errorMessage(error))
      }
    })
    this.pending.set(cut.taskId,job)
    return job.finally(()=>this.pending.delete(cut.taskId))
  }
  retryLater(id: string) {
    this.retryAfter.set(id,Date.now()+60_000)
  }
  claim(id: string,resume: ResumeClaim) {
    this.queued.delete(id)
    const cut=this.cut(id)
    if (cut && cut.endedAt===resume.endedAt && (!resume.auto || this.enabled(cut)) &&
        !this.db.get('SELECT 1 FROM bots WHERE id=? AND archived=1',cut.botId))
      return {memory:turnContinuation(cut.context).memory}
    return undefined
  }
  clearMemorySnapshot(id: string) {
    this.db.run("UPDATE usage_limit_runs SET context=json_remove(context,'$.memory') WHERE taskId=? AND json_type(context,'$.memory') IS NOT NULL",id)
  }
  resume(id: string,auto=false,endedAt?: number,switchTo?:string,enableAuto?:boolean) {
    const cut = this.cut(id)
    if (!cut || this.queued.has(id) || (endedAt!==undefined && endedAt!==cut.endedAt) || (auto && !this.enabled(cut))) throw new Error('这次额度等待已经结束。')
    const {ws,db} = this
    if (db.get<{ archived: number }>('SELECT archived FROM chat_organization WHERE chatId=?',cut.chatId)?.archived)
      throw new Error('请先恢复已归档的聊天。')
    const bot = cut.botId.startsWith('agent:') ? ws.scopeActor({chatId:cut.chatId,botId:cut.botId}) : ws.chatBot(cut.botId)
    const account=db.account(cut.accountId)
    if (ws.botProfiles.isPaused(cut.botId)) throw new Error('请先恢复此 Bot。')
    const switching = switchTo!==undefined
    if (switching && (isProfileProvider(cut.provider) || (auto && (cut.wake?.id!==switchTo || !cut.resetsAt || cut.resetsAt>Date.now())) || !bot.ordinary || !switchTo || typeof switchTo!=='string' || endedAt!==cut.endedAt ||
        (enableAuto!==undefined && typeof enableAuto!=='boolean'))) throw new Error('请重新确认切换账户。')
    if ((!switching && bot.accountId!==account.id) || account.identity!==cut.verifiedKey)
      throw new Error('会话账号已变更，无法续跑原任务。')
    const prefs = turnSettings(cut.runSettings)
    if (prefs.requiresPlugin) throw new Error('本轮插件授权已过期，请重新选择工具并发送。')
    const detached = ws.reviews.relation(id)
    const separate = detached?.childId===id && (detached.mode==='review' || detached.detachedSession)
    const bound = db.get<NativeThread>('SELECT threadId,cwd,accountId FROM threads WHERE chatId=? AND botId=?',cut.chatId,cut.botId)
    if (!separate && (bound?.threadId!==cut.threadId || bound.cwd!==cut.cwd || bound.accountId!==account.id))
      throw new Error('原生会话已变更，无法续跑原任务。')
    // Check after any asynchronous quota probe and reserve synchronously.
    // A busy schedule is temporary, so keep automatic continuation enabled.
    if (!ws.schedules.canResume(cut.messageId)) {
      if (auto) return this.retryLater(id)
      throw new Error('此定时任务已有其他轮次正在运行，请在结束后再继续。')
    }
    const {memory: _,switchWake: _wake,skipAccountSwitch: _skip,...context} = turnContinuation(cut.context)
    const task:QueuedTurn = {...context,id,chatId:cut.chatId,bot:{...bot,model:prefs.model,effort:prefs.effort},account,
      replyId:cut.replyId,messageId:cut.messageId,groupCutoff:cut.groupCutoff,prompt:'Continue where you left off.',
      permission:prefs.permission,planMode:prefs.planMode,extensionIds:prefs.extensionIds || [],
      scheduledGroup:prefs.scheduledGroup,goalObjective:prefs.goalObjective,attachments:[],quotaResume:{auto,endedAt:cut.endedAt,threadId:cut.threadId,cwd:cut.cwd,chain:auto?cut.chain+1:0}}
    if (switching) {
      const source = this.#source(cut)
      if (!source) throw new Error('此任务不能切换账户。')
      Object.assign(task,this.#originalInput(cut))
      const settings=readProviderAccounts(db)
      const next = switchAfterLimit(db,source,cut.wake ? cut.wake.sourceReset : cut.resetsAt,
        auto ? cut.wake!.revision : settings.revision,auto ? undefined : {id:switchTo,enableAuto})
      if (!next) throw new Error('可用账户已经变化，请刷新后重试。')
      task.account = next
      task.bot.accountId = next.id
      task.triedAccounts = [account.id]
      task.quotaResume!.switched = true
    }
    this.queued.add(id)
    this.retryAfter.delete(id)
    ws.queueTask(task,undefined,Boolean(separate))
    this.refresh()
    ws.notify()
  }
  close() { clearTimeout(this.timer); return [...this.pending.values()] }
}
