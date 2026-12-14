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
import { draftProjectCwd } from './projects.mts'

type ScheduleContext = Pick<WorkspaceResources, 'db' | 'closed' | 'notify'> & AccountOperations &
  Pick<ActorDirectory, 'chatBot'> & Pick<WorkspaceOptions, 'showNotification'> & {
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
  JOIN schedule_runs r ON r.id=coalesce(parent.messageId,t.messageId)`
const attention = { queued: 1, running: 2, quota: 3, approval: 4 }
function jobFromRow(row: ScheduleRow): ScheduleJob {
  const rule = storedScheduleRule(row.rule)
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
      CREATE TRIGGER IF NOT EXISTS schedule_run_progress AFTER UPDATE OF status,error ON tasks
      WHEN NEW.messageId=NEW.chatId BEGIN
        UPDATE schedule_runs SET status=NEW.status,error=NEW.error WHERE id=NEW.messageId;
      END;
      -- Keep the final dispatch result even if the owner deletes the chat.
      CREATE TRIGGER IF NOT EXISTS schedule_report_progress AFTER UPDATE OF status,error ON tasks
      WHEN NEW.messageId<>NEW.chatId BEGIN
        UPDATE schedule_runs SET status=NEW.status,error=NEW.error WHERE id=NEW.chatId AND id=(
          SELECT p.messageId FROM bot_delegations d JOIN tasks p ON p.id=d.parentTaskId
          WHERE d.resumeTaskId=NEW.id AND d.stopped=0
        );
      END;
      CREATE TRIGGER IF NOT EXISTS schedule_dispatch_stopped AFTER UPDATE OF stopped ON bot_delegations
      WHEN NEW.stopped=1 AND OLD.stopped=0 BEGIN
        UPDATE schedule_runs SET status='interrupted',error='派工已停止。'
          WHERE id=(SELECT messageId FROM tasks WHERE id=NEW.parentTaskId) AND status NOT IN ('failed','interrupted');
      END;
      UPDATE schedule_runs SET status='interrupted',error='上次运行因应用关闭而中断。'
        WHERE status IN ${activeRuns};
    `)
    this.syncTimezone(Date.now())
    this.arm()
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
    const rows = this.db.all<ActiveJob>(`SELECT r.scheduleId,r.id,r.startedAt,r.source,t.status,t.error,t.chatId,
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
        busy.set(scheduleId, { id, startedAt, source, status, error, chatId: chatId ?? null })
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
      const runs = this.db.all<ScheduleRun>(`SELECT r.id,r.startedAt,r.source,r.status,r.error,c.id AS chatId
        FROM schedule_runs r LEFT JOIN chats c ON c.id=r.id WHERE r.scheduleId=?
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
    draftProjectCwd(this.db, { projectId })
    const now = Date.now()
    const rule = scheduleRule(input.rule, now)
    const enabled = existing?.enabled ?? !startDisabled
    const id = existing?.id || randomUUID()
    const next = enabled ? nextOccurrence(rule, now) : null
    this.db.run(`INSERT INTO schedules(id,name,prompt,botId,projectId,rule,enabled,nextRunAt)
      VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,prompt=excluded.prompt,
      botId=excluded.botId,projectId=excluded.projectId,rule=excluded.rule,
      enabled=excluded.enabled,nextRunAt=excluded.nextRunAt,revision=schedules.revision+1`,
      id, redact(input.name.trim()), redact(input.prompt.trim()), bot.id, projectId,
      JSON.stringify(rule), Number(enabled), next)
    if (!startDisabled) this.changed()
    return id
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
      try {
        await this.workspace.sendDraft({
          draft: { id, kind: 'direct', members: [job.botId], projectId: job.projectId },
          recipients: [job.botId], text: job.prompt,
        })
      } catch (error) {
        this.db.run("UPDATE schedule_runs SET status='failed',error=? WHERE id=?", redact(errorMessage(error) || '任务启动失败。'), id)
        deliverNotification(this.workspace, 'schedule', { status: 'failed', name: job.name },job.botId)
      }
      this.workspace.notify()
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
