import { saveBotFiles } from './bot-files.mjs'

const day = 86_400_000
export const patrolHours = {'every-4h':[8,12,16,20], 'every-2h':[8,10,12,14,16,18,20], 'twice-daily':[8,13], mornings:[8]}

// Use the local calendar even on daylight-saving transitions. Catch up the most recent eligible slot.
function latestSlot(now, hours, weekdaysOnly, weekly) {
  for (let days = 0; days < 8; days++) {
    const date = new Date(now)
    date.setDate(date.getDate() - days)
    if (weekdaysOnly && [0,6].includes(date.getDay()) || weekly && date.getDay() !== 1) continue
    for (const hour of [...hours].reverse()) {
      date.setHours(hour,0,0,0)
      if (+date <= now) return +date
    }
  }
  return 0
}

export class BotMaintenance {
  constructor(profiles) {
    this.profiles = profiles
    this.db = profiles.db
    this.timer = setInterval(() => this.tick(), 60_000)
    this.timer.unref()
  }
  tick(now = Date.now()) {
    if (this.profiles.workspace.closed) return
    if (this.runDue(now)) this.profiles.workspace.notify()
  }
  runDue(now) {
    let changed = false
    for (const row of this.db.all(`SELECT p.*,a.provider FROM bot_profiles p JOIN bots b ON b.id=p.botId
        JOIN accounts a ON a.id=b.accountId WHERE b.archived=0`)) {
      const config = this.profiles.config(row)
      if (config.paused) continue
      const patrol = config.lookAround, tidy = config.tidyUp
      const nextPatrol = patrol.on && ['codex','claude'].includes(row.provider) &&
        latestSlot(now,patrolHours[patrol.every],patrol.weekdaysOnly,false)
      const nextTidy = tidy.on && latestSlot(now,[3],false,tidy.every === 'week')
      const patrolDue = nextPatrol > Math.max(row.lastPatrol, row.patrolSince)
      const tidyDue = nextTidy > Math.max(row.lastTidy, row.tidySince)
      for (const [due,kind] of [[patrolDue,'patrol'],[tidyDue,'tidy']]) {
        if (!due) continue
        try { this.run(row.botId,kind,now); changed = true }
        catch (error) {
          // A broken or concurrently edited file must not take down other bots' timers.
          const text = String(error.message).slice(0,350)
          if (row.maintenanceError !== text) {
            this.db.run('UPDATE bot_profiles SET maintenanceError=? WHERE botId=?',text,row.botId)
            changed = true
          }
        }
      }
    }
    return changed
  }
  run(id,kind,now = Date.now()) {
    const row = this.profiles.row(id)
    const config = this.profiles.config(row)
    if (config.paused) throw new Error('Bot 已暂停。')
    if (kind === 'patrol') {
      const bot = this.profiles.workspace.bot(id)
      if (!['codex','claude'].includes(this.db.account(bot.accountId).provider))
        throw new Error('此智能体不支持巡查。')
      this.patrol(id,config.lookAround.focus,now)
    } else this.tidy(id,row,now)
  }
  patrol(id,focus,now) {
    const words = focus.toLocaleLowerCase().split(/[\s，、,]+/u).filter(Boolean)
    const tasks = this.db.all(`SELECT t.id,t.chatId,t.status,t.error,t.approval,m.text AS request,c.name AS chat
      FROM tasks t JOIN chats c ON c.id=t.chatId JOIN messages m ON m.id=t.messageId
      WHERE t.botId=? AND t.status IN ('failed','approval') ORDER BY t.rowid DESC LIMIT 80`,id)
    this.db.transaction(()=>{
      for (const task of tasks) {
        const text = [task.chat,task.request,task.error].join(' ').toLocaleLowerCase()
        if (words.length && !words.some(word=>text.includes(word))) continue
        if (this.db.get('SELECT 1 FROM bot_items WHERE botId=? AND taskId=?',id,task.id)) continue
        this.profiles.items.create({botId:id,taskId:task.id,chatId:task.chatId,status:'open',
          title:(task.request || task.chat).slice(0,160),description:task.status === 'approval' ? '等待批准' : (task.error || '任务失败').slice(0,500),now})
      }
      this.db.run("UPDATE bot_profiles SET lastPatrol=?,maintenanceError='' WHERE botId=?",now,id)
    })
  }
  tidy(id,row,now) {
    const files = this.profiles.files(id)
    // Only owner-authored instructions in the Bot's private Home can become persistent memories.
    const entries = row.homeChatId ? this.db.all(`SELECT rowid,text FROM messages WHERE chatId=? AND author='user'
      AND rowid>? ORDER BY rowid LIMIT 1000`,row.homeChatId,row.memoryCursor) : []
    const seen = new Set()
    const lines = files.memory.split(/\r?\n/).filter(line=>{
      const key = /^\s*[-*]\s+(.+)$/.exec(line)?.[1].trim()
      if (!key) return true
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
    for (const entry of entries) {
      const text = /^(?:请?记住[：:\s]*|remember(?: that)?[\s:]+)([^\n]{1,1000})$/iu.exec(entry.text.trim())?.[1].trim()
      if (text && !seen.has(text)) { seen.add(text); lines.push('- ' + text) }
    }
    if (lines.join('\n') !== files.memory) {
      const memory = lines.join('\n').replace(/^\n(?=- )/,'')
      saveBotFiles(files.homePath,{revision:files.revision,memory})
    }
    this.db.run("UPDATE bot_profiles SET lastTidy=?,memoryCursor=?,maintenanceError='' WHERE botId=?",
      now,entries.at(-1)?.rowid ?? row.memoryCursor,id)
  }
  itemView(item,staleDays,now,hasLiveWorker = false) {
    if (staleDays === 'never' || item.snoozedUntil > now || ['done','canceled'].includes(item.status)) return item
    if (hasLiveWorker && ['working','waiting'].includes(item.status)) return item
    const ageLimit = staleDays * day * (item.status === 'planned' ? 3 : 1)
    if (Math.max(item.updatedAt,item.snoozedUntil ?? 0) <= now-ageLimit) return {...item,stale:true}
    return item
  }
  close() { clearInterval(this.timer) }
}
