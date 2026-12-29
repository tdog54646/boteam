import { randomUUID } from 'node:crypto'
import type { Database } from '../database.mts'
import type { UsageLimitRuns } from '../usage-limit-runs.mts'
import type { QueuedTurn, RunningTurn } from '../workspace-types.mts'
import { dismissRequest } from './requests.mts'

interface SchedulerContext {
  db: Pick<Database, 'get' | 'run' | 'transaction'>
  execute(task: QueuedTurn): Promise<void>
  stopReview(id: string): boolean
  stopDelegation(id: string): boolean
  usageLimits: Pick<UsageLimitRuns, 'clearMemorySnapshot' | 'refresh'>
  notify(): void
}

export interface QueuedInput {
  task: QueuedTurn
  key: string
  resume?: (proceed:boolean)=>void
}

// A task waits in its recipient's lane before preflight. Review tasks use
// independent lanes to acquire inherited checkouts first, then the same
// per-member native FIFO as every other turn using that member's session.
export class TurnScheduler {
  readonly lanes = new Map<string, Promise<void>>()
  readonly queued = new Map<string, QueuedInput>()
  private readonly failed = new Set<string>()
  readonly running = new Map<string, RunningTurn>()
  readonly taskRuns = new Map<string, Promise<void>>()
  readonly nativeTurns = new Map<string, Promise<void>>()
  private readonly context: SchedulerContext
  private readonly waiting = new Set<() => void>()
  private closed = false

  constructor(context: SchedulerContext) {
    this.context = context
  }

  activeNativeTurn(chatId: string, botId: string) {
    for (const [id,state] of this.running) {
      if (state.nativeActive && state.chatId === chatId && state.botId === botId)
        return this.taskRuns.get(id)
    }
    return undefined
  }

  claimNativeTurn(chatId: string, botId: string, signal: AbortSignal) {
    signal.throwIfAborted()
    const key = chatId + '/' + botId
    const previous = this.nativeTurns.get(key) || Promise.resolve()
    const finished = Promise.withResolvers<void>()
    // Even a cancelled waiter must leave later turns behind its predecessor.
    const tail = previous.then(() => finished.promise)
    this.nativeTurns.set(key, tail)
    tail.then(() => {
      if (this.nativeTurns.get(key) === tail) this.nativeTurns.delete(key)
    })
    return new Promise<() => void>((resolve,reject) => {
      const abort = () => {
        finished.resolve()
        reject(signal.reason)
      }
      signal.addEventListener('abort', abort, {once:true})
      previous.then(() => {
        signal.removeEventListener('abort', abort)
        resolve(finished.resolve)
      })
    })
  }

  chatBarrier(chatId: string) {
    return Promise.allSettled([...this.lanes].filter(([key]) => key.startsWith(chatId + '/')).map(([,run]) => run))
  }

  private dependency(after: Promise<unknown>) {
    const ready = Promise.withResolvers<void>()
    this.waiting.add(ready.resolve)
    // Dependencies order the work. Execution checks the persisted parent
    // status independently, even when a predecessor failed during cleanup.
    after.then(() => ready.resolve(), () => ready.resolve())
    return ready.promise.finally(() => this.waiting.delete(ready.resolve))
  }

  queueTask(task: QueuedTurn, after?: Promise<unknown>, independentLane = false) {
    if (this.closed) return Promise.resolve()
    const key = task.chatId + '/' + (independentLane ? 'review:' + task.id : task.bot.id)
    const previous = this.lanes.get(key)
    const entry:QueuedInput | undefined = previous && !independentLane && task.interactive ?
      {task,key:randomUUID()} : undefined
    if (entry) this.queued.set(task.id,entry)
    const next = Promise.allSettled([previous, after && this.dependency(after)]).then(async () => {
      if (this.closed) return
      // A writer cannot mutate its checkout while a reviewer still owns it.
      const pending = !independentLane && this.context.db.get<{reviewTaskId: string}>(`SELECT r.reviewTaskId FROM group_reviews r JOIN tasks p ON p.id=r.parentTaskId
        WHERE p.chatId=? AND p.botId=? AND r.mode='review' AND r.stopped=0 AND r.resumeTaskId IS NULL
        AND r.parentTaskId<>? AND p.status='done' LIMIT 1`, task.chatId,task.bot.id,task.id)
      if (pending) await Promise.allSettled([this.taskRuns.get(pending.reviewTaskId)])
      if (this.closed) return
      if (entry) {
        if (!this.queued.has(task.id)) return
        if (this.failed.has(key)) {
          const gate = Promise.withResolvers<boolean>()
          entry.resume = gate.resolve
          entry.key = randomUUID()
          this.context.notify()
          if (!await gate.promise || this.closed) return
          this.failed.delete(key)
        }
        this.queued.delete(task.id)
      }
      try {
        await this.context.execute(task)
      } finally {
        // Execution persists a failed status even if the promise fulfilled.
        if (task.interactive && this.lanes.get(key)!==next &&
            this.context.db.get<{status:string}>('SELECT status FROM tasks WHERE id=?',task.id)?.status==='failed')
          this.failed.add(key)
      }
    })
    this.lanes.set(key,next)
    this.taskRuns.set(task.id,next)
    const cleanup = () => {
      if (this.taskRuns.get(task.id) === next) this.taskRuns.delete(task.id)
      this.queued.delete(task.id)
      if (this.lanes.get(key) === next) {
        this.lanes.delete(key)
        this.failed.delete(key)
      }
    }
    next.then(cleanup,cleanup)
    return next
  }

  cancel(id: string) {
    const {stopReview, stopDelegation} = this.context
    if (!stopReview(id) && !stopDelegation(id) && !this.interruptTask(id)) throw new Error('此任务已结束。')
  }

  interruptTask(id: string) {
    const {db, usageLimits, notify} = this.context
    const interrupted = db.transaction(() => {
      const {changes} = db.run(
        `UPDATE tasks SET status='interrupted',approval=NULL,error='任务已停止。',completedAt=?
          WHERE id=? AND status IN ('queued','running','approval','waiting_parent','quota')`,
        new Date().toISOString(), id,
      )
      if (changes) usageLimits.clearMemorySnapshot(id)
      return Boolean(changes)
    })
    if (!interrupted) return false
    this.queued.get(id)?.resume?.(false)
    this.queued.delete(id)
    const state = this.running.get(id)
    if (state) {
      state.controller.abort()
      dismissRequest(state)
    }
    usageLimits.refresh()
    notify()
    return true
  }

  close() {
    this.closed = true
    for (const entry of this.queued.values()) entry.resume?.(false)
    this.queued.clear()
    for (const resume of this.waiting) resume()
    for (const state of this.running.values()) {
      state.controller.abort()
      dismissRequest(state)
    }
    // Each tail still waits for its own active predecessor to exit.
    return [...this.lanes.values()]
  }
}
