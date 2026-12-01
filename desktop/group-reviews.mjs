import { randomUUID } from 'node:crypto'
import { realpath, stat } from 'node:fs/promises'
import { memberWorktree, resolveMemberWorktree } from './member-worktrees.mjs'

export class GroupReviews {
  constructor(workspace) {
    this.ws = workspace
    this.db = workspace.db
    this.db.db.exec(`CREATE TABLE IF NOT EXISTS group_reviews(
      id TEXT PRIMARY KEY, chatId TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      parentTaskId TEXT NOT NULL UNIQUE REFERENCES tasks(id) ON DELETE CASCADE,
      callId TEXT NOT NULL, reviewTaskId TEXT NOT NULL UNIQUE REFERENCES tasks(id) ON DELETE CASCADE,
      resumeTaskId TEXT UNIQUE REFERENCES tasks(id) ON DELETE CASCADE,
      writerThreadId TEXT NOT NULL, cwd TEXT NOT NULL, canonicalCwd TEXT NOT NULL, directoryIdentity TEXT NOT NULL, baseCommit TEXT, stopped INTEGER NOT NULL DEFAULT 0
    )`)
  }

  tool({id,chatId,bot,account,cwd,baseCommit,signal}) {
    if (!['claude','antigravity'].includes(account.provider)) return
    const members = this.db.all(`SELECT b.id,b.name FROM members m JOIN bots b ON b.id=m.botId
      JOIN accounts a ON a.id=b.accountId WHERE m.chatId=? AND b.archived=0 AND a.provider='codex'
      AND json_extract(a.info,'$.status')='ready' ORDER BY m.rowid`,chatId)
    if (!members.length) return
    return {members, request: async ({botId,task},callId) => {
      signal.throwIfAborted()
      if (typeof callId !== 'string' || !callId || callId.length>512 ||
          typeof task !== 'string' || !task.trim() || task.length>8000 ||
          !members.some(member=>member.id===botId)) throw new Error('请选择本群的 Codex 成员，并说明评审内容。')
      const canonicalCwd = await realpath(cwd)
      const info = await stat(canonicalCwd,{bigint:true})
      signal.throwIfAborted()
      const parent = this.db.get(`SELECT t.status,t.verifiedKey,n.threadId,n.cwd FROM tasks t
        JOIN threads n ON n.botId=t.botId AND n.chatId=t.chatId AND n.accountId=t.accountId
        WHERE t.id=?`,id)
      if (!parent?.verifiedKey || parent.status !== 'running' || parent.cwd !== cwd)
        throw new Error('群委派需要已核验的运行身份和原会话。')
      const existing = this.db.get('SELECT id,callId,stopped FROM group_reviews WHERE parentTaskId=?',id)
      if (existing) {
        if (existing.callId === callId && !existing.stopped) return {delegationId:existing.id,status:'queued'}
        throw new Error('本轮已委派过评审，请结束本轮等待结果。')
      }
      const target = this.ws.bot(botId)
      if (this.db.account(target.accountId).provider !== 'codex') throw new Error('评审成员已变更。')
      const delegationId = randomUUID()
      this.ws.enqueueMessage({chatId,recipients:[botId],text:task},{delivery:{
        sender:bot, permission:'read-only', after:this.ws.taskRuns.get(id),
        bind: child => this.db.run(`INSERT INTO group_reviews
          (id,chatId,parentTaskId,callId,reviewTaskId,writerThreadId,cwd,canonicalCwd,directoryIdentity,baseCommit) VALUES(?,?,?,?,?,?,?,?,?,?)`,
          delegationId,chatId,id,callId,child.id,parent.threadId,cwd,canonicalCwd,info.dev + ':' + info.ino,baseCommit || null),
      }})
      return {delegationId,status:'queued'}
    }}
  }

  relation(id) {
    return this.db.get(`SELECT r.*,p.botId AS writerId,p.accountId AS writerAccountId,p.status AS parentStatus,
      c.botId AS reviewerId FROM group_reviews r JOIN tasks p ON p.id=r.parentTaskId
      JOIN tasks c ON c.id=r.reviewTaskId WHERE reviewTaskId=? OR resumeTaskId=?`,id,id)
  }

  async directory(row) {
    const {ws,db} = this
    const writer = ws.composer.member(row.chatId,row.writerId)
    const thread = db.get('SELECT threadId,cwd,accountId FROM threads WHERE chatId=? AND botId=?',row.chatId,writer.id)
    if (!thread || thread.threadId!==row.writerThreadId || thread.accountId!==row.writerAccountId ||
        thread.cwd!==row.cwd || writer.accountId!==row.writerAccountId) throw new Error('发起评审的原会话或目录已变更。')
    if (memberWorktree(db,row.chatId,writer.id))
      return (await resolveMemberWorktree(ws,{chatId:row.chatId,botId:writer.id,expectedCwd:row.cwd})).cwd
    const info = await stat(row.cwd,{bigint:true})
    if (await realpath(thread.cwd)!==row.canonicalCwd || !info.isDirectory() || info.dev + ':' + info.ino !== row.directoryIdentity)
      throw new Error('发起评审的目录已变更。')
    return thread.cwd
  }

  // The published reply and the terminal task state already share one transaction.
  // The durable relation is the pending receipt until send() binds exactly one new turn.
  advance(id) {
    const {ws,db} = this
    const failedParent = db.get(`SELECT 1 FROM group_reviews r JOIN tasks t ON t.id=r.parentTaskId
      WHERE r.parentTaskId=? AND r.stopped=0 AND t.status IN ('failed','interrupted')`,id)
    if (failedParent) { this.stop(id); return }
    const row = this.relation(id)
    if (!row || row.stopped || row.reviewTaskId!==id || row.resumeTaskId || row.parentStatus!=='done') return
    const child = db.get(`SELECT t.status,t.error,m.id AS replyId,m.publishSeq FROM tasks t
      JOIN messages m ON m.taskId=t.id WHERE t.id=?`,id)
    if (!child || !['done','failed','interrupted'].includes(child.status)) return
    const origin = db.get(`SELECT runSettings FROM tasks WHERE id=?`,row.parentTaskId)
    const successful = child.status==='done' && child.publishSeq!=null
    const summary = successful ? '评审已完成，请结合评审意见继续处理原任务。'
      : '评审未完成：' + (child.error || '评审没有返回文字结果。') + ' 请向用户说明情况。'
    try {
      ws.enqueueMessage({chatId:row.chatId,recipients:[row.writerId],text:summary,
        replyToMessageId:successful ? child.replyId : null},{delivery:{
        sender:ws.bot(row.reviewerId,true), settings:JSON.parse(origin.runSettings),
        bind: task => db.run('UPDATE group_reviews SET resumeTaskId=? WHERE id=? AND resumeTaskId IS NULL',task.id,row.id),
      }})
    } catch (error) {
      db.run('UPDATE group_reviews SET stopped=1 WHERE id=?',row.id)
      ws.event(row.parentTaskId,'无法续办评审：'+error.message)
    }
  }

  // Only replay work which provably has not entered an adapter.
  recover() {
    const {ws,db} = this
    for (const row of db.all(`SELECT r.* FROM group_reviews r LEFT JOIN tasks t ON t.id=r.resumeTaskId
      WHERE r.stopped=0 AND (r.resumeTaskId IS NULL OR (t.status='interrupted' AND t.startedAt IS NULL))
      ORDER BY r.rowid`)) {
      const id = row.resumeTaskId || row.reviewTaskId
      const task = db.get(`SELECT t.*,m.text,r.id AS replyId FROM tasks t JOIN messages m ON t.messageId=m.id
        JOIN messages r ON r.taskId=t.id WHERE t.id=?`,id)
      if (!task) continue
      const parent = db.get('SELECT status FROM tasks WHERE id=?',row.parentTaskId)
      if (parent.status!=='done') { db.run('UPDATE group_reviews SET stopped=1 WHERE id=?',row.id); continue }
      if (task.status==='interrupted' && !task.startedAt) {
        db.run("UPDATE tasks SET status='queued',error='',completedAt=NULL WHERE id=?",id)
        const settings = JSON.parse(task.runSettings)
        const bot = ws.bot(task.botId,true), account = db.account(task.accountId)
        ws.queueTask({...task,bot:{...bot,model:settings.model,effort:settings.effort},account,
          prompt:task.text,permission:settings.permission,planMode:settings.planMode,extensionIds:[],attachments:[]})
      } else this.advance(id)
    }
  }

  stop(id) {
    const {ws,db} = this
    const row = db.get(`SELECT * FROM group_reviews WHERE stopped=0 AND
      (parentTaskId=? OR reviewTaskId=? OR resumeTaskId=?)`,id,id,id)
    if (!row) return false
    const current = db.get('SELECT status FROM tasks WHERE id=?',row.resumeTaskId || row.reviewTaskId)
    if (row.resumeTaskId && !['queued','running','approval'].includes(current.status)) return false
    db.run('UPDATE group_reviews SET stopped=1 WHERE id=?',row.id)
    for (const taskId of [row.parentTaskId,row.reviewTaskId,row.resumeTaskId].filter(Boolean)) ws.interruptTask(taskId)
    ws.notify()
    return true
  }
}
