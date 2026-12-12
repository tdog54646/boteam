import { readAgentSettings } from './agent-settings.mjs'

const day = 86_400_000
const resumeDelay = 15_000
const grace = 10*60_000
const automaticLimit = 5
const labels = {codex:'Codex',claude:'Claude',antigravity:'Antigravity'}
const cutRows = `SELECT s.*,t.chatId,t.botId,t.accountId,t.runSettings,t.messageId,t.groupCutoff,t.verifiedKey,
  r.id AS replyId,a.provider FROM usage_limit_runs s JOIN tasks t ON t.id=s.taskId AND t.status='quota'
  JOIN messages r ON r.taskId=t.id JOIN accounts a ON a.id=t.accountId`

export class UsageLimitRuns {
  constructor(ws) {
    this.ws = ws
    this.db = ws.db
    this.pending = new Map()
    this.queued = new Set()
    this.retryAfter = new Map()
    this.db.db.exec(`CREATE TABLE IF NOT EXISTS usage_limit_runs(
      taskId TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE, threadId TEXT NOT NULL,
      cwd TEXT NOT NULL,resetsAt INTEGER,autoCanceled INTEGER NOT NULL DEFAULT 0,chain INTEGER NOT NULL,
      endedAt INTEGER NOT NULL,context TEXT NOT NULL)`)
  }
  cut(id) { return this.db.get(cutRows+' WHERE s.taskId=?',id) }
  enabled(cut,now=Date.now()) {
    return !cut.autoCanceled && cut.chain<automaticLimit && cut.resetsAt>cut.endedAt &&
      now-cut.resetsAt<=day && readAgentSettings(this.db).autoContinueUsageLimits!==false
  }
  stop(task,scope,error,memory) {
    if (!scope.verified || !scope.threadId || !scope.cwd || task.origin || task.slashCommand) return false
    const {guest,sharedDirect,channelInvitation,publishReview,dispatchIntent} = task
    const now = Date.now()
    const reset = Number.isSafeInteger(error.resetsAt) ? error.resetsAt : null
    this.db.transaction(() => {
      this.db.run(`INSERT INTO usage_limit_runs(taskId,threadId,cwd,resetsAt,chain,endedAt,context) VALUES(?,?,?,?,?,?,?)
        ON CONFLICT(taskId) DO UPDATE SET threadId=excluded.threadId,cwd=excluded.cwd,resetsAt=excluded.resetsAt,
        autoCanceled=0,chain=excluded.chain,endedAt=excluded.endedAt,context=excluded.context`,
        task.id,scope.threadId,scope.cwd,reset,task.quotaResume?.chain || 0,now,
        JSON.stringify({guest,sharedDirect,channelInvitation,publishReview,dispatchIntent,memory}))
      this.db.run("UPDATE tasks SET status='quota',approval=NULL,error=?,completedAt=? WHERE id=?",
        error.message,new Date(now).toISOString(),task.id)
    })
    return true
  }
  snapshot(tasks) {
    const index = new Map(this.db.all(cutRows).map(cut=>[cut.taskId,cut]))
    for (const task of tasks) {
      const cut = index.get(task.id)
      if (cut) task.usageLimit = {endedAt:cut.endedAt,queued:this.queued.has(task.id),resetsAt:cut.resetsAt,automatic:this.enabled(cut),provider:cut.provider}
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
    this.timer=null
    const cuts = this.db.all(cutRows)
    const now = Date.now()
    const byId = new Map(cuts.map(cut=>[cut.taskId,cut]))
    // Revisit saved waits even when the app restarted with no remaining worker stop.
    if (cuts.length || this.hasWaits!==false) this.reconcileItems(byId,now)
    if (!cuts.length) return
    const soonest = Math.min(...cuts.filter(c=>this.enabled(c,now) && !this.queued.has(c.taskId) && !this.pending.has(c.taskId))
      .map(c=>Math.max(c.resetsAt+resumeDelay,this.retryAfter.get(c.taskId) || 0)))
    this.timer = setTimeout(() => void this.tick().catch(error=>{
      if (!this.ws.closed) console.warn('[usage limit]',error.message)
    }),Math.max(20,Math.min(60_000,soonest-now)))
    this.timer.unref()
  }
  reconcileItems(cuts,now) {
    const db = this.db
    const items = db.all(`SELECT i.id,i.botId,i.status,i.waitNote FROM bot_items i WHERE
      (i.status='working' AND EXISTS (SELECT 1 FROM bot_item_links l WHERE l.itemId=i.id AND l.kind='dispatch')) OR
      (i.status='waiting' AND (SELECT actor FROM bot_item_events e WHERE e.itemId=i.id AND e.kind='status'
      ORDER BY createdAt DESC,rowid DESC LIMIT 1)='usage_limit')`)
    this.hasWaits = false
    for (const item of items) {
      const live = db.all(`SELECT t.id FROM bot_item_links l LEFT JOIN tasks t ON l.ref=t.id
        WHERE l.itemId=? AND l.kind='dispatch' AND (t.status IS NULL OR t.status IN ('running','approval','queued','quota','waiting_parent'))`,item.id)
      const stops = live.map(t=>cuts.get(t.id))
      let note = null
      if (stops.length && stops.every(c=>c?.resetsAt && c.resetsAt+(this.enabled(c,now) ? grace:0)>now)) {
        const cut = stops.reduce((a,b)=>a.resetsAt<=b.resetsAt?a:b)
        const at = new Intl.DateTimeFormat(undefined,{month:'short',day:'numeric',hour:'numeric',minute:'2-digit'}).format(cut.resetsAt)
        note = labels[cut.provider]+(this.enabled(cut,now) ? ' 将于 '+at+' 继续' : ' 额度将于 '+at+' 重置')
      }
      if (note) this.hasWaits=true
      if ((note && (item.status!=='waiting' || item.waitNote!==note)) || (!note && item.status==='waiting'))
        this.ws.botProfiles.items.usageLimitWait(item,note)
    }
  }
  supersede(chatId,botId,id) {
    const older = this.db.all(`SELECT id FROM tasks WHERE chatId=? AND botId=? AND status='quota'
      AND rowid<(SELECT rowid FROM tasks WHERE id=?)`,chatId,botId,id)
    for (const row of older) {
      this.ws.interruptTask(row.id)
      this.ws.reviews.advance(row.id)
      this.ws.botDelegations.advance(row.id)
    }
  }
  cancelAuto(id,endedAt) {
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
      const due = this.db.all(cutRows+' ORDER BY s.resetsAt,s.taskId').filter(c=>this.enabled(c,now) &&
        !this.queued.has(c.taskId) && !this.pending.has(c.taskId) && Math.max(c.resetsAt+resumeDelay,this.retryAfter.get(c.taskId)||0)<=now).slice(0,2)
      for (const cut of due) if (!this.pending.has(cut.taskId) && this.cut(cut.taskId)) await this.check(cut)
    } finally { this.refresh(); if (!this.ws.closed) this.ws.notify() }
  }
  check(cut) {
    const job = (async()=>{
      const {ws,db} = this
      const account = db.account(cut.accountId), model = JSON.parse(cut.runSettings).model
      if (ws.botProfiles.isPaused(cut.botId) || db.get('SELECT archived FROM chat_organization WHERE chatId=?',cut.chatId)?.archived) {
        this.retryLater(cut.taskId)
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
    })().catch(error=>{
      if (!this.ws.closed && this.cut(cut.taskId)) {
        this.cancelAuto(cut.taskId)
        this.ws.event(cut.taskId,error.message)
      }
    })
    this.pending.set(cut.taskId,job)
    return job.finally(()=>this.pending.delete(cut.taskId))
  }
  retryLater(id) {
    this.retryAfter.set(id,Date.now()+60_000)
  }
  claim(id,resume) {
    this.queued.delete(id)
    const cut=this.cut(id)
    if (cut && cut.endedAt===resume.endedAt && (!resume.auto || this.enabled(cut)))
      return {memory:JSON.parse(cut.context).memory}
  }
  clearMemorySnapshot(id) {
    this.db.run("UPDATE usage_limit_runs SET context=json_remove(context,'$.memory') WHERE taskId=? AND json_type(context,'$.memory') IS NOT NULL",id)
  }
  resume(id,auto=false,endedAt) {
    const cut = this.cut(id)
    if (!cut || this.queued.has(id) || (endedAt!==undefined && endedAt!==cut.endedAt) || (auto && !this.enabled(cut))) throw new Error('这次额度等待已经结束。')
    const {ws,db} = this
    if (db.get('SELECT archived FROM chat_organization WHERE chatId=?',cut.chatId)?.archived)
      throw new Error('请先恢复已归档的聊天。')
    const bot = cut.botId.startsWith('agent:') ? ws.scopeActor({chatId:cut.chatId,botId:cut.botId}) : ws.chatBot(cut.botId)
    const account=db.account(cut.accountId)
    if (ws.botProfiles.isPaused(cut.botId)) throw new Error('请先恢复此 Bot。')
    if (bot.accountId!==account.id || account.identity!==cut.verifiedKey) throw new Error('会话账号已变更，无法续跑原任务。')
    const prefs = JSON.parse(cut.runSettings)
    const detached = ws.reviews.relation(id)
    const separate = detached?.childId===id && (detached.mode==='review' || detached.detachedSession)
    const bound = db.get('SELECT threadId,cwd,accountId FROM threads WHERE chatId=? AND botId=?',cut.chatId,cut.botId)
    if (!separate && (bound?.threadId!==cut.threadId || bound.cwd!==cut.cwd || bound.accountId!==account.id))
      throw new Error('原生会话已变更，无法续跑原任务。')
    // Check after any asynchronous quota probe and reserve synchronously.
    // A busy schedule is temporary, so keep automatic continuation enabled.
    if (!ws.schedules.canResume(cut.messageId)) {
      if (auto) return this.retryLater(id)
      throw new Error('此定时任务已有其他轮次正在运行，请在结束后再继续。')
    }
    this.queued.add(id)
    this.retryAfter.delete(id)
    const context = JSON.parse(cut.context)
    delete context.memory
    ws.queueTask({...context,id,chatId:cut.chatId,bot:{...bot,model:prefs.model,effort:prefs.effort},account,
      replyId:cut.replyId,messageId:cut.messageId,groupCutoff:cut.groupCutoff,prompt:'Continue where you left off.',
      permission:prefs.permission,planMode:prefs.planMode,extensionIds:prefs.extensionIds || [],
      goalObjective:prefs.goalObjective,attachments:[],quotaResume:{auto,endedAt:cut.endedAt,threadId:cut.threadId,cwd:cut.cwd,chain:auto?cut.chain+1:0}},undefined,separate)
    this.refresh()
    ws.notify()
  }
  close() { clearTimeout(this.timer); return [...this.pending.values()] }
}
