import { errorMessage } from './errors.mts'
import type { CommandArgs, CommandCall, CommandName, CommandResult } from '../shared/ipc.mts'
import type { ScheduleInput } from '../shared/chat-commands.mts'
import type { ScheduleRule, ScheduleRun, Schedule } from '../shared/renderer-models.mts'
import type { Database } from './database.mts'
import type { ActorDirectory, AccountOperations, WorkspaceResources } from './workspace-resources.mts'
import type { WorkspaceOptions } from './workspace-types.mts'
import type { ResumeWindow, UsageLimitRuns } from './usage-limit-runs.mts'
import { hourlyMinute, scheduleRule, storedScheduleRule } from '../shared/schedule-rule.mts'
import { deliverNotification } from './notifications.mts'
import { randomUUID } from 'node:crypto'
import { redact } from './native.mts'
import type { BotItems } from './bot-items.mts'
import { itemAttention } from '../shared/item-attention.mts'
import { gitPosition, hasNewCommits } from './panel-git.mts'
import { draftProjectCwd } from './projects.mts'

type ScheduleContext = Pick<WorkspaceResources, 'db' | 'closed' | 'lifetime' | 'notify'> & AccountOperations &
  Pick<ActorDirectory, 'chatBot'> & Pick<WorkspaceOptions, 'showNotification'> & {
    botProfiles: {items:Pick<BotItems,'list'>}
    enqueueMessage(input:CommandArgs<'send'>,options:{scheduledRun:string}):string
    usageLimits: Pick<UsageLimitRuns, 'enabled' | 'queued'>
    sendDraft(input: CommandArgs<'sendDraft'>): Promise<CommandResult<'sendDraft'>>
  }

type ScheduleJob = Omit<Schedule, 'busy' | 'runs'>
export type ScheduleRow = Omit<ScheduleJob, 'rule' | 'enabled'> & {rule: string; enabled: number}
type ActiveRun = Omit<ScheduleRun, 'status'> & {status: keyof typeof attention}
type QueuedJob = Omit<ActiveRun, 'status' | 'chatId'> & {scheduleId: string; status:'queued'; chatId?: never}
type ActiveJob = ActiveRun & ResumeWindow & {scheduleId: string; taskId: string | null; archived: number | null}

// Calendar recurrences use local wall time, so daily and weekly rules survive
// daylight-saving transitions without drifting by an hour.
export function nextOccurrence(rule: ScheduleRule, after: number) {
  if (rule.frequency === 'once') return rule.at > after ? rule.at : null
  if (rule.frequency === 'hourly') {
    // Check wall minutes rather than adding an hour across a DST fold or gap.
    const minute = hourlyMinute(rule.minute)
    const next = Math.floor(after / 60_000) * 60_000 + 60_000
    for (let offset = 0; offset < 24 * 60; offset++) {
      const timestamp = next + offset * 60_000
      if (new Date(timestamp).getMinutes() === minute) return timestamp
    }
    throw new Error('无法计算下一次运行时间。')
  }
  const start = new Date(after)
  const [hour, minute] = rule.time.split(':').map(Number)
  if (rule.frequency === 'monthly' || rule.frequency === 'yearly') {
    const annual = rule.frequency === 'yearly'
    // Match the requested day exactly. A monthly 31st skips shorter months;
    // February 29 can be eight years apart across a non-leap century.
    for (let offset = 0; offset <= 8; offset++) {
      const year = start.getFullYear() + (annual ? offset : 0)
      const month = annual ? rule.month - 1 : start.getMonth() + offset
      const next = new Date(year, month, rule.day, hour, minute)
      if (next.getDate() === rule.day && +next > after) return +next
    }
    throw new Error('无法计算下一次运行日期。')
  }
  for (let offset = 0; offset <= 7; offset++) {
    const next = new Date(start.getFullYear(), start.getMonth(), start.getDate() + offset, hour, minute)
    if (+next > after && (rule.frequency === 'daily' || rule.days.includes(next.getDay()))) return +next
  }
  throw new Error('无法计算下一次运行时间。')
}

const activeRuns = "('queued','running','approval')"
const pendingTasks = "('queued','running','approval','quota')"
// A dispatch creates distinct messages for the workers and the final report.
// Only the original request identifies a run, not later turns in that chat.
const taskRun = `FROM tasks t
  LEFT JOIN bot_delegation_children c ON c.childTaskId=t.id
  LEFT JOIN bot_delegations worker ON worker.id=c.delegationId
  LEFT JOIN bot_delegations report ON report.resumeTaskId=t.id
  LEFT JOIN tasks parent ON parent.id=coalesce(worker.parentTaskId,report.parentTaskId)
  JOIN schedule_runs r ON r.messageId=coalesce(parent.messageId,t.messageId)`
const attention = { queued: 1, running: 2, quota: 3, approval: 4 }
class UnavailableGroup extends Error {}

function validDestination(job:Pick<ScheduleInput,'groupId'|'condition'|'projectId'>) {
  return (job.groupId==null || typeof job.groupId==='string' && !!job.groupId.trim() && job.groupId.length<=160) &&
    (job.condition===undefined || job.condition==='always' || job.condition==='pending_review' ||
      job.condition==='new_commits' && typeof job.projectId==='string' && !!job.projectId)
}

function jobFromRow(row: ScheduleRow): ScheduleJob {
  const rule = validDestination(row) ? storedScheduleRule(row.rule) : null
  // Keep the name, prompt and history available for repair. Never invent a schedule.
  return { ...row, rule, enabled: !!rule && Boolean(row.enabled), nextRunAt: rule ? row.nextRunAt : null }
}

function requiredRule(job: ScheduleJob) {
  if (!job.rule) throw new Error('无法读取运行计划，请编辑任务后再试。')
  return job.rule
}

export class Schedules {
  readonly workspace: ScheduleContext
  readonly db: Database
  localZone?: string
  timer?: NodeJS.Timeout
  stopped?: boolean

  constructor(workspace: ScheduleContext) {
    this.workspace = workspace
    this.db = workspace.db
    this.db.db.exec(`
      CREATE TABLE IF NOT EXISTS schedules(
        id TEXT PRIMARY KEY, name TEXT NOT NULL, prompt TEXT NOT NULL, botId TEXT NOT NULL, projectId TEXT,
        rule TEXT NOT NULL, enabled INTEGER NOT NULL, nextRunAt INTEGER, revision INTEGER NOT NULL DEFAULT 1
      );
      CREATE TABLE IF NOT EXISTS schedule_runs(
        id TEXT PRIMARY KEY, scheduleId TEXT NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
        startedAt INTEGER NOT NULL, source TEXT NOT NULL, status TEXT NOT NULL, error TEXT NOT NULL DEFAULT ''
      );
      CREATE INDEX IF NOT EXISTS schedule_run_history ON schedule_runs(scheduleId,startedAt DESC);
      CREATE INDEX IF NOT EXISTS schedule_run_pending ON schedule_runs(scheduleId)
        WHERE status IN ${activeRuns} OR status='quota';
      CREATE INDEX IF NOT EXISTS schedule_task_pending ON tasks(status) WHERE status IN ${pendingTasks};
    `)
    this.db.transaction(()=>{
      const add=(table:'schedules'|'schedule_runs',columns:Record<string,string>)=>{
        const saved=new Set(this.db.all<{name:string}>('PRAGMA table_info('+table+')').map(row=>row.name))
        for (const [name,sql] of Object.entries(columns)) if (!saved.has(name))
          this.db.db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${sql}`)
      }
      add('schedules',{groupId:'TEXT',condition:"TEXT NOT NULL DEFAULT 'always'"})
      add('schedule_runs',{chatId:'TEXT',messageId:'TEXT',commitHead:'TEXT',commitScope:'TEXT'})
      this.db.db.exec(`
      -- Existing runs and old portable archives used the run ID for both.
      UPDATE schedule_runs SET chatId=id,messageId=id WHERE chatId IS NULL AND messageId IS NULL
        AND EXISTS(SELECT 1 FROM messages WHERE id=schedule_runs.id AND chatId=schedule_runs.id);
      CREATE UNIQUE INDEX IF NOT EXISTS schedule_message ON schedule_runs(messageId);
      DROP TRIGGER IF EXISTS schedule_run_progress;
      DROP TRIGGER IF EXISTS schedule_report_progress;
      DROP TRIGGER IF EXISTS schedule_dispatch_stopped;
      CREATE TRIGGER schedule_run_progress AFTER UPDATE OF status,error ON tasks BEGIN
        UPDATE schedule_runs SET status=NEW.status,error=NEW.error WHERE messageId=NEW.messageId AND chatId=NEW.chatId;
      END;
      -- Keep the final dispatch result even if the owner deletes the chat.
      CREATE TRIGGER IF NOT EXISTS schedule_report_progress AFTER UPDATE OF status,error ON tasks
      WHEN NEW.messageId<>NEW.chatId BEGIN
        UPDATE schedule_runs SET status=NEW.status,error=NEW.error WHERE chatId=NEW.chatId AND messageId=(
          SELECT p.messageId FROM bot_delegations d JOIN tasks p ON p.id=d.parentTaskId
          WHERE d.resumeTaskId=NEW.id AND d.stopped=0
        );
      END;
      CREATE TRIGGER IF NOT EXISTS schedule_dispatch_stopped AFTER UPDATE OF stopped ON bot_delegations
      WHEN NEW.stopped=1 AND OLD.stopped=0 BEGIN
        UPDATE schedule_runs SET status='interrupted',error='派工已停止。'
          WHERE messageId=(SELECT messageId FROM tasks WHERE id=NEW.parentTaskId) AND status NOT IN ('failed','interrupted');
      END;
      UPDATE schedule_runs SET status='interrupted',error='上次运行因应用关闭而中断。'
        WHERE status IN ${activeRuns};
      `)
    })
    this.syncTimezone(Date.now())
  }

  syncTimezone(now: number) {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
    if (this.localZone === zone) return
    const stored = this.db.get<{ value: string | null }>("SELECT value FROM settings WHERE key='scheduleLocalZone'")?.value
    if (stored !== zone) {
      this.db.transaction(() => {
        // Keep overdue runs eligible for catch-up. One-time jobs have an
        // absolute timestamp; only future calendar recurrences need rebasing.
        if (stored) for (const row of this.db.all<{ id: string; rule: string }>('SELECT id,rule FROM schedules WHERE enabled=1 AND nextRunAt>?', now)) {
          const rule = storedScheduleRule(row.rule)
          if (rule && rule.frequency !== 'once')
            this.db.run('UPDATE schedules SET nextRunAt=? WHERE id=?', nextOccurrence(rule, now), row.id)
        }
        this.db.run("INSERT OR REPLACE INTO settings VALUES('scheduleLocalZone',?)", zone)
      })
      if (stored) this.workspace.notify()
    }
    this.localZone = zone
  }

  // A continuation keeps status 'quota' until it enters its chat's execution
  // lane. Reserve the schedule as soon as it is queued, including manual retries.
  // Idle automatic waits hold off new runs, but must not deadlock one another
  // when an older workspace already has multiple waits for the same schedule.
  busySchedules({ scheduleId = null, except = null, resuming = false, now = Date.now() }: {scheduleId?:string | null; except?:string | null; resuming?:boolean; now?:number} = {}) {
    const limits = this.workspace.usageLimits
    // A launch reserves a slot before sendDraft has even created its task.
    const claims = this.db.all<QueuedJob>(`SELECT id,scheduleId,status,error,startedAt,source FROM schedule_runs
      WHERE status='queued' AND (? IS NULL OR scheduleId=?)`, scheduleId, scheduleId)
    const rows = this.db.all<ActiveJob>(`SELECT r.scheduleId,r.id,r.messageId,r.startedAt,r.source,t.status,t.error,t.chatId,
      u.taskId,u.resetsAt,u.endedAt,u.chain,u.autoCanceled,o.archived
      ${taskRun}
      LEFT JOIN usage_limit_runs u ON u.taskId=t.id
      LEFT JOIN chat_organization o ON o.chatId=t.chatId
      WHERE t.status IN ${pendingTasks} AND (? IS NULL OR r.scheduleId=?)`, scheduleId, scheduleId)
    const busy = new Map<string, ActiveRun>()
    for (const row of [...rows,...claims]) {
      if (row.id === except) continue
      if (row.status === 'quota') {
        if (!row.taskId) continue
        const waiting = !resuming && !row.archived && limits.enabled(row, now)
        if (!waiting && !limits.queued.has(row.taskId)) continue
      }
      const { scheduleId, id, startedAt, source, status, error, chatId } = row
      const current = busy.get(scheduleId)
      if (!current || attention[status] > attention[current.status])
        busy.set(scheduleId, { id, startedAt, source, status, error, chatId: chatId ?? null, messageId:row.messageId })
    }
    return busy
  }

  canResume(messageId: string, { editing = false } = {}) {
    const run = this.db.get<{id:string; scheduleId:string}>(`SELECT r.id,r.scheduleId ${taskRun} WHERE t.messageId=?`, messageId)
    return !run || !this.busySchedules({ scheduleId: run.scheduleId, except: run.id, resuming: !editing }).has(run.scheduleId)
  }

  snapshot() {
    const jobs = this.db.all<ScheduleRow>('SELECT * FROM schedules ORDER BY rowid DESC')
    if (!jobs.length) return []
    const busy = this.busySchedules()
    return jobs.map(row => {
      const active = busy.get(row.id)
      const runs = this.db.all<ScheduleRun>(`SELECT r.id,r.startedAt,r.source,r.status,r.error,c.id AS chatId,r.messageId
        FROM schedule_runs r LEFT JOIN chats c ON c.id=r.chatId WHERE r.scheduleId=?
        ORDER BY r.startedAt DESC,r.rowid DESC LIMIT 20`, row.id)
      // Keep the actionable chat reachable even after many skipped intervals.
      if (active) {
        const i = runs.findIndex(run => run.id === active.id)
        runs[i < 0 ? runs.length - 1 : i] = active
      }
      return { ...jobFromRow(row), busy: Boolean(active), runs }
    })
  }

  get(id: string, revision?: number) {
    const row = typeof id === 'string' && this.db.get<ScheduleRow>('SELECT * FROM schedules WHERE id=?', id)
    if (!row) throw new Error('定时任务已删除。')
    if (revision !== undefined && revision !== row.revision) throw new Error('任务已在其他窗口修改，请重新打开。')
    return jobFromRow(row)
  }

  async handle(...[method, input]: CommandCall<Extract<CommandName, `schedule:${string}`>>) {
    if (method === 'schedule:save') return this.save(input)
    const job = this.get(input.id, input.revision)
    switch (method) {
      case 'schedule:run':
        return this.launch(job, 'manual', Date.now())
      case 'schedule:toggle': {
        if (typeof input.enabled !== 'boolean') throw new Error('任务状态无效。')
        if (job.enabled === input.enabled) return
        if (input.enabled && job.groupId) this.groupDirectory(job)
        const due = input.enabled ? nextOccurrence(requiredRule(job), Date.now()) : null
        if (input.enabled && due === null) throw new Error('请编辑任务，选择未来的运行时间。')
        this.db.run('UPDATE schedules SET enabled=?,nextRunAt=?,revision=revision+1 WHERE id=?',
          Number(input.enabled), due, job.id)
        break
      }
      case 'schedule:delete':
        this.db.run('DELETE FROM schedules WHERE id=?', job.id)
        break
      default: throw new Error('未知的定时任务操作。')
    }
    return this.changed()
  }

  save(input: ScheduleInput,{startDisabled=false}={}) {
    const existing = input.id != null ? this.get(input.id, input.revision) : null
    if (typeof input.name !== 'string' || !input.name.trim() || input.name.length > 120)
      throw new Error('请输入 1 到 120 字的任务名称。')
    if (typeof input.prompt !== 'string' || !input.prompt.trim() || input.prompt.length > 200_000)
      throw new Error('请输入有效的任务指令。')
    const bot = this.workspace.chatBot(input.botId)
    const projectId = input.projectId ?? null
    if (!validDestination(input)) throw new Error('请选择有效的执行位置与条件。检查 Git 提交需要指定项目。')
    if (input.groupId) this.groupDirectory(input)
    draftProjectCwd(this.db, { projectId })
    const now = Date.now()
    const rule = scheduleRule(input.rule, now)
    const enabled = existing?.enabled ?? !startDisabled
    const id = existing?.id || randomUUID()
    const next = enabled ? nextOccurrence(rule, now) : null
    this.db.run(`INSERT INTO schedules(id,name,prompt,botId,projectId,rule,enabled,nextRunAt,groupId,condition)
      VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,prompt=excluded.prompt,
      botId=excluded.botId,projectId=excluded.projectId,rule=excluded.rule,groupId=excluded.groupId,condition=excluded.condition,
      enabled=excluded.enabled,nextRunAt=excluded.nextRunAt,revision=schedules.revision+1`,
      id, redact(input.name.trim()), redact(input.prompt.trim()), bot.id, projectId,
      JSON.stringify(rule), Number(enabled), next, input.groupId ?? null, input.condition ?? 'always')
    if (!startDisabled) this.changed()
    return id
  }

  private groupDirectory({groupId,botId,projectId}:Pick<ScheduleInput,'groupId'|'botId'|'projectId'>) {
    const target=groupId && this.db.get<{projectId:string|null;cwd:string|null}>(`SELECT p.projectId,p.cwd FROM chats c
      JOIN members m ON m.chatId=c.id JOIN bots b ON b.id=m.botId
      LEFT JOIN chat_organization o ON o.chatId=c.id LEFT JOIN chat_projects p ON p.chatId=c.id
      WHERE c.id=? AND c.kind='group' AND m.botId=? AND b.archived=0 AND coalesce(o.archived,0)=0
        AND NOT EXISTS(SELECT 1 FROM channel_chats WHERE chatId=c.id)`,groupId,botId)
    if (!target || target.projectId!==(projectId ?? null))
      throw new UnavailableGroup('原群已归档、项目已更改或负责人不在群内，任务已停用。')
    return target.cwd
  }

  private hasReviews(job:ScheduleJob,now:number) {
    const {groupId,botId,projectId}=job
    const items=this.workspace.botProfiles.items
    if (groupId) return items.list(undefined,groupId).some(item=>itemAttention(item,now)==='review' &&
      this.db.get('SELECT 1 FROM members WHERE chatId=? AND botId=?',groupId,item.botId))
    return items.list(botId).some(item=>itemAttention(item,now)==='review' &&
      this.db.get(`SELECT 1 FROM chats c LEFT JOIN chat_projects p ON p.chatId=c.id
        LEFT JOIN chat_organization o ON o.chatId=c.id
        WHERE c.id=? AND c.kind='direct' AND coalesce(o.archived,0)=0 AND (? IS NULL OR p.projectId=?)
          AND NOT EXISTS(SELECT 1 FROM channel_chats WHERE chatId=c.id)`,item.chatId,projectId,projectId))
  }

  private async newCommits(job:ScheduleJob,id:string,cwd:string|null) {
    if (!cwd) throw new Error('请选择包含 Git 仓库的项目。')
    const {signal}=this.workspace.lifetime
    const {head}=await gitPosition(cwd,signal)
    signal.throwIfAborted()
    const scope=JSON.stringify([job.projectId,job.groupId,job.botId])
    const prior=this.db.get<{commitHead:string}>(`SELECT commitHead FROM schedule_runs
      WHERE scheduleId=? AND status='done' AND commitHead IS NOT NULL AND commitScope=?
      ORDER BY startedAt DESC,rowid DESC LIMIT 1`,job.id,scope)
    if (prior && !await hasNewCommits(cwd,prior.commitHead,head,signal)) return false
    signal.throwIfAborted()
    this.db.run('UPDATE schedule_runs SET commitHead=?,commitScope=? WHERE id=?',head,scope,id)
    return true
  }

  async launch(job: ScheduleJob, source: 'manual' | 'scheduled', now: number) {
    const rule = requiredRule(job)
    const id = randomUUID()
    const claimed = this.db.transaction(() => {
      if (source === 'scheduled') {
        const next = nextOccurrence(rule, now)
        const update = this.db.run(`UPDATE schedules SET nextRunAt=?,enabled=?
          WHERE id=? AND enabled=1 AND nextRunAt<=?`, next, Number(next !== null), job.id, now)
        if (!update.changes) return false
      }
      const busy = this.busySchedules({ scheduleId: job.id, now }).has(job.id)
      if (busy && source === 'manual') throw new Error('此任务正在运行，可在运行记录中查看。')
      // Sleeping through multiple intervals produces one catch-up run. If the
      // previous run still needs approval, do not queue behind it indefinitely.
      this.db.run('INSERT INTO schedule_runs(id,scheduleId,startedAt,source,status,error) VALUES(?,?,?,?,?,?)',
        id, job.id, now, source, busy ? 'skipped' : 'queued', busy ? '上一次运行尚未结束。' : '')
      return !busy
    })
    if (!claimed) { this.workspace.notify(); return }
    await this.workspace.accountOperation((async () => {
      let stage:'failed'|'check_failed'|'interrupted'='failed'
      const directory=()=>{
        if (job.groupId) {
          const cwd=this.groupDirectory(job)
          stage='check_failed'
          return draftProjectCwd(this.db,{projectId:job.projectId,folder:cwd ?? undefined})
        }
        return draftProjectCwd(this.db,{projectId:job.projectId})
      }
      try {
        if (job.condition!=='always') stage='check_failed'
        const cwd=directory()
        const passes=job.condition==='new_commits' ? await this.newCommits(job,id,cwd) :
          job.condition!=='pending_review' || this.hasReviews(job,now)
        // Checking Git can outlive a pause, edit, folder change, removal or shutdown.
        stage='interrupted'
        this.workspace.lifetime.signal.throwIfAborted()
        this.get(job.id,job.revision)
        if (job.condition==='new_commits' && directory()!==cwd) throw new Error('检查期间项目目录已更改。')
        if (!passes) {
          this.db.run("UPDATE schedule_runs SET status='unchanged',error=? WHERE id=?",
            job.condition==='new_commits' ? '自上次成功运行后没有新提交。' : '暂无待验收事项。',id)
          return
        }
        stage='failed'
        if (job.groupId) {
          this.workspace.enqueueMessage({chatId:job.groupId,recipients:[job.botId],text:job.prompt},{scheduledRun:id})
        } else {
          this.db.run('UPDATE schedule_runs SET chatId=?,messageId=? WHERE id=?',id,id,id)
          await this.workspace.sendDraft({
            draft: { id, kind: 'direct', members: [job.botId], projectId: job.projectId },
            recipients: [job.botId], text: job.prompt,
          })
        }
      } catch (error) {
        const status=this.workspace.closed ? 'interrupted' : error instanceof UnavailableGroup ? 'unavailable' : stage
        this.db.transaction(()=>{
          if (status==='unavailable') this.db.run(`UPDATE schedules SET enabled=0,nextRunAt=NULL,revision=revision+1
            WHERE id=? AND revision=?`,job.id,job.revision)
          this.db.run('UPDATE schedule_runs SET status=?,error=? WHERE id=?',status,
            redact(errorMessage(error) || '任务启动失败。').slice(0,1000),id)
        })
        if (status!=='interrupted') deliverNotification(this.workspace, 'schedule', { status: 'failed', name: job.name },job.botId)
      } finally {
        if (!this.workspace.closed) this.workspace.notify()
      }
    })())
    return id
  }

  async tick(now = Date.now()) {
    if (this.workspace.closed) return
    this.syncTimezone(now)
    const due = this.db.all<ScheduleRow>('SELECT * FROM schedules WHERE enabled=1 AND nextRunAt<=? ORDER BY nextRunAt', now)
    const pending = []
    for (const row of due) {
      const job = jobFromRow(row)
      if (job.rule) pending.push(this.launch(job, 'scheduled', now))
      else {
        // Stop waking for the same damaged row. Preserve the original rule on disk.
        this.db.run('UPDATE schedules SET enabled=0,nextRunAt=NULL,revision=revision+1 WHERE id=?', job.id)
        this.workspace.notify()
      }
    }
    await Promise.all(pending)
  }

  changed() {
    this.arm()
    this.workspace.notify()
  }

  arm(retryDelay = 1) {
    clearTimeout(this.timer)
    if (this.stopped || this.workspace.closed) return
    const due = this.db.required<{due:number | null}>('SELECT min(nextRunAt) AS due FROM schedules WHERE enabled=1').due
    if (due === null) return
    // Recheck the wall clock after sleep or a system clock change.
    this.timer = setTimeout(async () => {
      try { await this.tick(); this.arm() }
      catch (error) {
        console.error('BoTeam scheduler:', redact(errorMessage(error) || '无法调度任务。'))
        this.arm(5000)
      }
    }, Math.min(60_000, Math.max(retryDelay, due - Date.now())))
    this.timer.unref()
  }

  close() {
    this.stopped = true
    clearTimeout(this.timer)
  }
}
