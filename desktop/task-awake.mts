import type { TaskAwakeStatus } from '../shared/contracts/power.mts'
import type { Database } from './database.mts'
import type { PowerHost, RunningTurn } from './workspace-types.mts'

type Execution = Pick<RunningTurn, 'controller' | 'approval'>

// Track only live adapter calls. Queues, delayed quota resumes, PR watches
// and other persisted work have no execution to hold a power assertion for.
export class TaskAwake {
  private readonly executions = new Set<Execution>()
  private readonly unsubscribe: () => void
  private readonly db: Pick<Database, 'get' | 'run' | 'afterCommit'>
  private readonly power: PowerHost
  private readonly notify: () => void
  private blocker?: number
  private closed = false
  private enabled: boolean
  status: TaskAwakeStatus

  constructor(db: TaskAwake['db'], power: PowerHost, notify: () => void) {
    this.db = db
    this.power = power
    this.notify = notify
    this.enabled = db.get<{ value: unknown }>("SELECT value FROM settings WHERE key='taskAwake'")?.value === 'on'
    this.status = { enabled: this.enabled, state: this.reconcile() }
    this.unsubscribe = power.monitor(() => this.refresh())
  }

  set(enabled: boolean) {
    if (typeof enabled !== 'boolean' || this.closed) throw new Error('保持唤醒设置无效。')
    this.db.run("INSERT OR REPLACE INTO settings VALUES('taskAwake',?)", enabled ? 'on' : 'off')
    this.db.afterCommit(() => {
      this.enabled = enabled
      this.refresh()
    })
  }

  enter(execution: Execution) {
    const { signal } = execution.controller
    if (this.closed || signal.aborted) return
    const leave = () => {
      signal.removeEventListener('abort', leave)
      if (this.executions.delete(execution)) this.refresh()
    }
    this.executions.add(execution)
    signal.addEventListener('abort', leave, {once:true})
    this.refresh()
    return leave
  }

  refresh() {
    if (this.closed) return
    const state = this.reconcile()
    if (state === this.status.state && this.enabled === this.status.enabled) return
    this.status = { enabled: this.enabled, state }
    this.notify()
  }

  private release() {
    if (this.blocker === undefined) return true
    if (!this.power.stop(this.blocker) && this.power.isStarted(this.blocker)) return false
    this.blocker = undefined
    return true
  }

  private reconcile(): TaskAwakeStatus['state'] {
    try {
      const battery = this.enabled && this.power.isOnBatteryPower()
      if (this.enabled && !battery && [...this.executions].some(turn => !turn.approval)) {
        if (this.blocker === undefined || !this.power.isStarted(this.blocker))
          this.blocker = this.power.start('prevent-app-suspension')
        if (this.power.isStarted(this.blocker)) return 'active'
      } else if (this.release()) return battery ? 'battery' : 'idle'
    } catch {
      // Power management is best effort. An unavailable sensor must never
      // extend a previous assertion onto battery or affect a task's outcome.
      try { this.release() } catch {}
    }
    return 'error'
  }

  close() {
    this.closed = true
    this.executions.clear()
    try { this.unsubscribe() } catch {}
    try { this.release() } catch {}
  }
}
