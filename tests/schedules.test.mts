import type { Payload } from '../shared/ipc.mts'
import type { AgentTask } from '../desktop/adapters/types.mts'
import { mutable, partial } from './fixtures/partial.mts'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { Workspace } from '../desktop/workspace.mts'
import { nextOccurrence } from '../desktop/schedules.mts'
import { codexUsageStop } from '../desktop/adapters/usage-limit-stop.mts'

const at = (day: number, hour: number, minute = 0) => new Date(2026, 10, day, hour, minute).getTime()

test('the next local occurrence is strictly in the future, including week and month boundaries', () => {
  assert.equal(nextOccurrence({ frequency: 'hourly', minute: 15 }, at(30, 23, 16)), at(31, 0, 15))
  assert.equal(nextOccurrence({ frequency: 'daily', time: '09:30' }, at(27, 9, 30)), at(28, 9, 30))
  assert.equal(nextOccurrence({ frequency: 'weekly', time: '09:30', days: [1, 5] }, at(27, 9, 30)), at(30, 9, 30))
  assert.equal(nextOccurrence({ frequency: 'once', at: at(28, 9) }, at(27, 9)), at(28, 9))
  assert.equal(nextOccurrence({ frequency: 'once', at: at(28, 9) }, at(28, 9)), null)
  assert.equal(nextOccurrence({ frequency: 'monthly', day: 31, time: '12:00' }, at(1, 0)), new Date(2026, 11, 31, 12).getTime())
  assert.equal(nextOccurrence({ frequency: 'yearly', month: 2, day: 29, time: '12:00' }, new Date(2096, 2, 1).getTime()),
    new Date(2104, 1, 29, 12).getTime())
})

test('invalid persisted hourly schedules fail promptly instead of blocking the main process', () => {
  for (const minute of [-1, 60, 0.5, undefined, null]) {
    assert.throws(() => nextOccurrence({ frequency: 'hourly', minute: minute! }, at(1, 1)), /分钟/)
  }
  assert.throws(() => nextOccurrence({ frequency: 'hourly', minute: 15 }, Number.NaN), /时间/)
  assert.throws(() => nextOccurrence({ frequency: 'hourly', minute: 15 }, 8640000000000000), /时间/)
})

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'boteam-schedule-'))
  const providers = ['codex', 'claude', 'antigravity'] as const
  type Provider = typeof providers[number]
  const calls: { provider: Provider, task: AgentTask }[] = []
  const bots = {} as Record<Provider, string>
  const actions: Partial<Record<Provider, (task: AgentTask) => unknown>> = {}
  const adapters = Object.fromEntries(providers.map(provider => [provider, {
    async run(task: AgentTask) {
      calls.push({ provider, task })
      task.emit({ type: 'identity', key: 'owner', value: 'owner' })
      task.emit({ type: 'session', value: task.chatId! })
      await actions[provider]?.(task)
    },
  }]))
  function setup() {
    const app = new Workspace(partial({ root, adapters }))
    // Exercise the same dispatch function the timer calls, at a deterministic instant.
    app.schedules.close()
    return app
  }
  let app = setup()
  t.after(async () => { await app.close(); await rm(root, { recursive: true, force: true }) })
  for (const provider of providers) {
    app.db.run("INSERT INTO accounts(id,provider,identity,info) VALUES(?,?,'owner','{\"status\":\"ready\"}')", provider, provider)
    bots[provider] = await app.handle('createBot', { name: provider, accountId: provider })
  }
  return { bots, calls, actions, get app() { return app }, get scheduler() { return app.schedules },
    restart: async () => { await app.close(); app = setup() },
    action: (...args: ['run' | 'delete', {id: string}] | ['toggle', {id: string, enabled: boolean}]) =>
      args[0] === 'toggle' ? app.handle('schedule:toggle', args[1])
        : args[0] === 'run' ? app.handle('schedule:run', args[1]) : app.handle('schedule:delete', args[1]),
    save: (overrides: Partial<Payload<'schedule:save'>> = {}) => app.handle('schedule:save', { name: 'Run report', prompt: 'Summarize changes',
      rule: { frequency: 'daily', time: '10:15' }, botId: bots.codex, ...overrides }) }
}

test('one damaged rule cannot block due work, run on its own or discard the original task', async t => {
  const f = await fixture(t)
  const first = await f.save(), next = await f.save(), broken = await f.save()
  const due = Date.now() - 1
  f.app.db.run('UPDATE schedules SET nextRunAt=?', due)
  f.app.db.run("UPDATE schedules SET rule='{' WHERE id=?", first)
  f.app.db.run('UPDATE schedules SET rule=? WHERE id=?', '{"frequency":"weekly","days":["5"],"time":"10:00"}', broken)
  await f.scheduler.tick()
  const jobs = f.app.snapshot().schedules
  assert.equal(jobs.find(job => job.id === next)!.runs.length, 1)
  for (const id of [first, broken]) {
    const job = jobs.find(item => item.id === id)
    assert.ok(job)
    assert.equal(job.enabled, false)
    assert.equal(job.rule, null)
    assert.equal(job.nextRunAt, null)
    assert.equal(job.runs.length, 0)
    assert.equal(f.app.db.get('SELECT enabled FROM schedules WHERE id=?', id)!.enabled, 0)
    await assert.rejects(f.action('run', { id }), /运行计划/)
    await assert.rejects(f.action('toggle', { id, enabled: true }), /运行计划/)
  }
  assert.equal(f.app.db.get('SELECT rule FROM schedules WHERE id=?', first)!.rule, '{')
  await f.action('delete', { id: first })
  await f.save({ id: broken })
  assert.equal(f.scheduler.get(broken).enabled, false)
  assert.deepEqual(f.scheduler.get(broken).rule, { frequency: 'daily', time: '10:15' })
  await f.action('toggle', { id: broken, enabled: true })
  assert.equal(f.scheduler.get(broken).enabled, true)
})

test('timezone changes and sharing tolerate damaged rules and preserve completed one-time jobs', async t => {
  const f = await fixture(t)
  const malformed = await f.save(), normal = await f.save(), done = await f.save()
  f.app.db.run("UPDATE schedules SET rule='null' WHERE id=?", malformed)
  f.app.db.run('UPDATE schedules SET rule=?,enabled=0,nextRunAt=NULL WHERE id=?', '{"frequency":"once","at":100}', done)
  f.app.db.run("UPDATE settings SET value='Previous/Zone' WHERE key='scheduleLocalZone'")
  await f.restart()
  const jobs = f.app.snapshot().schedules
  assert.equal(jobs.find(job => job.id === malformed)!.rule, null)
  assert.deepEqual(jobs.find(job => job.id === done)!.rule, { frequency: 'once', at: 100 })
  const choices = await f.app.handle('botShareAutomationChoices', { id: f.bots.codex })
  assert.deepEqual(choices.schedules.map(entry => entry.key), [normal])
  await f.save({ id: malformed })
  assert.equal(f.scheduler.get(malformed).enabled, false)
  assert.equal(f.scheduler.get(malformed).nextRunAt, null)
})

test('manual runs use the selected provider and persist each result even after deleting its chat', async t => {
  const f = await fixture(t)
  for (const [provider, botId] of Object.entries(f.bots)) {
    const id = await f.save({ botId })
    await f.action('run', { id })
    await Promise.all(f.app.lanes.values())
    const job = f.scheduler.snapshot().find(j => j.id === id)
    assert.ok(job?.runs[0])
    assert.equal(job.runs[0].status, 'done')
    assert.equal(job.runs[0].source, 'manual')
    const chatId = job.runs[0].chatId
    assert.ok(chatId)
    assert.equal(f.calls.at(-1)!.provider, provider)
    assert.equal(f.calls.at(-1)!.task.prompt, 'Summarize changes')
    await f.app.handle('deleteChat', { chatId })
    const run = f.scheduler.snapshot().find(j => j.id === id)!.runs[0]
    assert.equal(run!.status, 'done')
    assert.equal(run!.chatId, null)
  }
  await f.restart()
  assert.equal(f.scheduler.snapshot().length, 3)
})

test('an overdue recurring schedule catches up once and ignores duplicate ticks while a run is active', async t => {
  const f = await fixture(t)
  const id = await f.save()
  const [job] = f.scheduler.snapshot()
  assert.ok(job)
  const due = job.nextRunAt! + 3 * 24 * 60 * 60 * 1000
  await Promise.all([f.scheduler.tick(due), f.scheduler.tick(due)])
  await Promise.all(f.app.lanes.values())
  const updated = f.scheduler.snapshot()[0]
  assert.equal(updated!.runs.length, 1)
  assert.equal(updated!.runs[0]!.source, 'scheduled')
  assert.ok(updated!.nextRunAt! > due)
  await f.action('toggle', { id, enabled: false })
  await f.scheduler.tick(updated!.nextRunAt!)
  assert.equal(f.scheduler.snapshot()[0]!.runs.length, 1)
  const onceId = await f.save({ rule: { frequency: 'once', at: due } })
  await f.scheduler.tick(due)
  assert.equal(f.scheduler.snapshot().find(s => s.id === onceId)!.enabled, false)
})

test('invalid rules, missing targets, stale edits and failed dispatches are visible and do not enqueue extra work', async t => {
  const f = await fixture(t)
  await assert.rejects(f.save({ rule: { frequency: 'weekly', time: '24:00', days: [1] } }), /时间/)
  await assert.rejects(f.save({ rule: { frequency: 'weekly', time: '12:30', days: [] } }), /日期/)
  await assert.rejects(f.save({ projectId: 'missing' }), /项目/)
  const id = await f.save()
  const [initial] = f.scheduler.snapshot()
  await f.save({ id, revision: initial!.revision, name: 'Updated' })
  await assert.rejects(f.save({ id, revision: initial!.revision, name: 'Stale' }), /其他窗口/)
  await f.app.handle('removeBot', { id: f.bots.codex })
  await f.action('run', { id })
  const [job] = f.scheduler.snapshot()
  assert.ok(job)
  assert.equal(job.runs[0]!.status, 'failed')
  assert.match(job.runs[0]!.error, /Bot/)
  assert.equal(f.app.snapshot().chats.length, 0)
  await f.action('delete', { id })
  assert.deepEqual(f.scheduler.snapshot(), [])
})

test('a pending approval prevents overlapping manual and scheduled runs', async t => {
  const f = await fixture(t)
  let entered: () => void
  const waiting = new Promise<void>(resolve => { entered = resolve })
  f.app.adapters.codex!.run = async task => {
    task.emit({ type: 'identity', key: 'owner', value: 'owner' })
    const pending = task.approve({ title: 'Confirm test action', detail: 'command' })
    entered()
    await pending
  }
  const id = await f.save()
  await f.action('run', { id })
  await waiting
  assert.equal(f.scheduler.snapshot()[0]!.runs[0]!.status, 'approval')
  await assert.rejects(f.action('run', { id }), /正在运行/)
  await f.scheduler.tick(f.scheduler.snapshot()[0]!.nextRunAt!)
  const [job] = f.scheduler.snapshot()
  assert.ok(job)
  assert.equal(job.runs[0]!.status, 'skipped')
  assert.equal(job.runs[1]!.status, 'approval')
  const [task] = f.app.snapshot().tasks
  f.app.cancel(task!.id)
  await Promise.all(f.app.lanes.values())
  assert.equal(f.scheduler.snapshot()[0]!.runs[1]!.status, 'interrupted')
})

async function quotaRun(t: TestContext, { resetsAt = Date.now() + 2 * 3_600_000, onNext }: {resetsAt?: number | null, onNext?: (task: AgentTask) => unknown} = {}) {
  const f = await fixture(t)
  const run = f.app.adapters.codex!.run
  f.app.adapters.codex!.run = async task => {
    await run(task)
    if (f.calls.length === 1)
      throw codexUsageStop('usageLimitExceeded', '', [partial({ remainingPercent: 0, resetsAt: resetsAt! })])
    await onNext?.(task)
  }
  const id = await f.save({ rule: { frequency: 'hourly', minute: 15 } })
  const tick = () => f.scheduler.tick(f.scheduler.snapshot()[0]!.nextRunAt!)
  const drain = async () => { while (f.app.lanes.size) await Promise.all(f.app.lanes.values()) }
  await tick()
  await drain()
  const [task] = f.app.snapshot().tasks
  assert.equal(task!.status, 'quota')
  const resume = () => f.app.handle('continueUsageLimit', { taskId: task!.id })
  const makeDue = () => f.app.db.run('UPDATE usage_limit_runs SET resetsAt=?,endedAt=? WHERE taskId=?',
    Date.now() - 16_000, Date.now() - 20_000, task!.id)
  return { f, id, taskId: task!.id, tick, drain, resume, makeDue }
}

test('an automatic quota wait survives restart, reserves its schedule and resumes the original turn', async t => {
  const { f, id, taskId, tick, drain, makeDue } = await quotaRun(t)
  await f.restart()
  assert.equal(f.scheduler.snapshot()[0]!.runs[0]!.status, 'quota')
  assert.equal(f.scheduler.snapshot()[0]!.busy, true)
  await assert.rejects(f.action('run', { id }), /正在运行/)
  await tick()
  assert.deepEqual(f.scheduler.snapshot()[0]!.runs.map(r => r.status), ['skipped', 'quota'])
  assert.equal(f.calls.length, 1)
  makeDue()
  await f.app.usageLimits.tick()
  await drain()
  assert.equal(f.calls.length, 2)
  assert.equal(f.calls[0]!.task.chatId, f.calls[1]!.task.chatId)
  assert.equal(f.app.snapshot().tasks.find(t => t.id === taskId)!.status, 'done')
  assert.equal(f.scheduler.snapshot()[0]!.busy, false)
  await tick()
  await drain()
  assert.equal(f.calls.length, 3)
  assert.notEqual(f.calls[2]!.task.chatId, f.calls[0]!.task.chatId)
})

test('canceling automatic continuation frees the schedule, but a manual continuation must take the same slot', async t => {
  const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>()
  const { f, id, taskId, tick, drain, resume } = await quotaRun(t, {
    onNext: async (task: AgentTask) => { if (!task.threadId) { started.resolve(); await finish.promise } },
  })
  await f.app.handle('cancelUsageLimitContinue', { taskId })
  assert.equal(f.scheduler.snapshot()[0]!.busy, false)
  try {
    await tick()
    await started.promise
    await assert.rejects(resume(), /正在运行/)
    assert.equal(f.calls.length, 2)
  } finally { finish.resolve(); await drain() }
  // The old task still has status quota while its continuation is queued.
  const continuing = resume()
  assert.equal(f.scheduler.snapshot()[0]!.busy, true)
  await assert.rejects(f.action('run', { id }), /正在运行/)
  await continuing
  await drain()
  assert.equal(f.calls.length, 3)
  assert.equal(f.calls[2]!.task.chatId, f.calls[0]!.task.chatId)
})

test('an automatic retry deferred by another run remains eligible after that run finishes', async t => {
  const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>()
  const { f, id, taskId, makeDue, drain } = await quotaRun(t, {
    onNext: async (task: AgentTask) => { if (!task.threadId) { started.resolve(); await finish.promise } },
  })
  await f.app.handle('setAgentSettings', { autoContinueUsageLimits: false })
  try {
    await f.action('run', { id })
    await started.promise
    await f.app.handle('setAgentSettings', { autoContinueUsageLimits: true })
    makeDue()
    await f.app.usageLimits.tick()
    assert.equal(f.app.usageLimits.cut(taskId)?.autoCanceled, 0)
    assert.ok(f.app.usageLimits.retryAfter.has(taskId))
    assert.equal(f.calls.length, 2)
  } finally { finish.resolve(); await drain() }
  f.app.usageLimits.retryAfter.delete(taskId)
  await f.app.usageLimits.tick()
  await drain()
  assert.equal(f.calls.length, 3)
  assert.equal(f.calls[2]!.task.chatId, f.calls[0]!.task.chatId)
})

test('a quota stop without a reset time does not block future occurrences', async t => {
  const { f, tick, drain } = await quotaRun(t, { resetsAt: null })
  await tick()
  await drain()
  assert.deepEqual(f.scheduler.snapshot()[0]!.runs.map(r => r.status), ['done', 'quota'])
})

test('an archived or deleted quota chat does not reserve a schedule, nor does another schedule on the same Bot', async t => {
  const { f, id, drain } = await quotaRun(t)
  const chatId = f.calls[0]!.task.chatId!
  const other = await f.save()
  await f.action('run', { id: other })
  await drain()
  assert.equal(f.calls.length, 2)
  const busy = () => f.scheduler.snapshot().find(job => job.id === id)!.busy
  assert.equal(busy(), true)
  await f.app.handle('setChatArchived', { chatId, archived: true })
  assert.equal(busy(), false)
  await f.app.handle('setChatArchived', { chatId, archived: false })
  assert.equal(busy(), true)
  await f.app.handle('deleteChat', { chatId })
  assert.equal(busy(), false)
  await f.action('run', { id })
  await drain()
  assert.equal(f.calls.length, 3)
})

for (const legacy of [false, true]) test('only permanent removal releases a Bot quota wait, including old workspaces: '+legacy, async t => {
  const { f, id, taskId, tick, drain } = await quotaRun(t, { resetsAt: Date.now() + 3 * 86_400_000 })
  await f.app.handle('botConfigure', { id: f.bots.codex, paused: true })
  assert.equal(f.scheduler.snapshot()[0]!.busy, true)
  if (legacy) {
    f.app.db.run('UPDATE bots SET archived=1 WHERE id=?', f.bots.codex)
    await f.restart()
  } else await f.app.handle('removeBot', { id: f.bots.codex })
  assert.equal(f.app.usageLimits.cut(taskId)!.autoCanceled, 1)
  assert.equal(f.scheduler.snapshot()[0]!.busy, false)
  await f.save({ id, botId: f.bots.antigravity, revision: f.scheduler.snapshot()[0]!.revision })
  await tick()
  await drain()
  assert.equal(f.calls.at(-1)!.provider, 'antigravity')
  assert.equal(f.scheduler.snapshot()[0]!.runs[0]!.status, 'done')
})

async function delegatedRun(t: TestContext, { worker, report, batch = false }: {worker: (task: AgentTask) => unknown, report?: (task: AgentTask) => unknown, batch?: boolean}) {
  const f = await fixture(t)
  const notifications: import('../desktop/workspace-types.mts').DesktopNotification[] = []
  mutable(f.app).showNotification = detail => notifications.push(detail)
  f.app.db.run("INSERT OR REPLACE INTO settings VALUES('notification.schedule','on')")
  const providers: (keyof typeof f.bots)[] = batch ? ['antigravity', 'claude'] : ['antigravity']
  const prompt = '请把两个核算任务分别派给 ' + providers.join(' 和 ') + '。'
  f.actions.codex = async (task: AgentTask) => {
    if (task.threadId) { await report?.(task); return }
    const requests = providers.map(name => ({ botId: f.bots[name], task: '计算 37 × 19' }))
    if (batch) await task.reviewDelegation!.requestBatch!(requests, 'batch')
    else await task.reviewDelegation!.request!(requests[0]!, 'calc')
  }
  for (const name of providers) f.actions[name] = worker
  const id = await f.save({ prompt, rule: { frequency: 'hourly', minute: 15 } })
  const job = () => f.scheduler.snapshot()[0]
  const tick = () => f.scheduler.tick(job()!.nextRunAt!)
  const drain = async () => { while (f.app.lanes.size) await Promise.all(f.app.lanes.values()) }
  await tick()
  return { f, id, job, tick, drain, notifications }
}

const stopForQuota = () => codexUsageStop('usageLimitExceeded', '', [partial({ remainingPercent: 0, resetsAt: Date.now() + 3 * 86_400_000 })])

test('a scheduled dispatch holds the same run through worker execution, approval and summary', { timeout: 15000 }, async t => {
  const started = Promise.withResolvers<void>(), ask = Promise.withResolvers<void>(), waiting = Promise.withResolvers<void>()
  const reporting = Promise.withResolvers<void>(), end = Promise.withResolvers<void>()
  const { f, id, job, tick, drain, notifications } = await delegatedRun(t, {
    async worker(task: AgentTask) {
      started.resolve()
      await ask.promise
      const answer = task.approve({ title: 'Confirm test action', detail: 'command' })
      waiting.resolve()
      await answer
    },
    async report() { reporting.resolve(); await end.promise },
  })
  try {
    await started.promise
    const [child] = f.app.botDelegations.snapshot()
    assert.equal(job()!.runs[0]!.status, 'running')
    await assert.rejects(f.action('run', { id }), /正在运行/)
    ask.resolve()
    await waiting.promise
    await tick()
    assert.deepEqual(job()!.runs.map(r => r.status), ['skipped', 'approval'])
    assert.equal(job()!.runs[1]!.chatId, child!.childChatId)
    const task = f.app.snapshot().tasks.find(t => t.id === child!.childTaskId)
    f.app.decide({ taskId: task!.id, approvalId: task!.approval!.id, allow: true })
    await reporting.promise
    assert.equal(notifications.length, 0)
    await tick()
    assert.deepEqual(job()!.runs.map(r => r.status), ['skipped', 'skipped', 'running'])
    end.resolve()
    await drain()
    assert.equal(job()!.busy, false)
    assert.equal(job()!.runs.at(-1)!.status, 'done')
    assert.deepEqual(notifications.map(n => n.status), ['completed'])
  } finally { ask.resolve(); end.resolve() }
})

test('a failed dispatch report is the schedule result even after its chat is removed', async t => {
  const { f, job, tick, drain, notifications } = await delegatedRun(t, {
    worker() {}, report() { throw new Error('report failed') },
  })
  await drain()
  const [run] = job()!.runs
  assert.equal(job()!.busy, false)
  assert.equal(run!.status, 'failed')
  assert.match(run!.error, /report failed/)
  assert.deepEqual(notifications.map(n => [n.type,n.status,n.name]), [['schedule','failed','Run report']])
  await f.app.handle('deleteChat', { chatId: run!.chatId! })
  await f.restart()
  assert.equal(job()!.runs[0]!.status, 'failed')
  await tick()
  await drain()
  assert.equal(job()!.runs.length, 2)
  assert.equal(job()!.runs[0]!.status, 'failed')
})

test('worker and report quota waits survive restart, skips and retries without owning unrelated rounds', async t => {
  let first = true
  const { f, id, job, tick, drain } = await delegatedRun(t, {
    worker(task: AgentTask) { if (!task.threadId) throw stopForQuota() },
    report() { if (first) { first = false; throw stopForQuota() } },
  })
  await drain()
  const [child] = f.app.botDelegations.snapshot()
  assert.equal(child!.childStatus, 'quota')
  await f.restart()
  assert.equal(job()!.busy, true)
  await assert.rejects(f.action('run', { id }), /正在运行/)
  for (let i = 0; i < 21; i++) await tick()
  assert.equal(job()!.runs[0]!.status, 'skipped')
  assert.equal(job()!.runs.at(-1)!.status, 'quota')
  assert.equal(job()!.runs.at(-1)!.chatId, child!.childChatId)
  assert.equal(f.app.botDelegations.snapshot().length, 1)
  await f.app.handle('continueUsageLimit', { taskId: child!.childTaskId })
  await drain()
  const { resumeTaskId } = f.app.botDelegations.snapshot()[0]!
  assert.ok(resumeTaskId)
  assert.equal(job()!.busy, true)
  assert.equal(job()!.runs.at(-1)!.chatId, child!.sourceChatId)
  await tick()
  assert.equal(job()!.runs[0]!.status, 'skipped')
  await f.app.handle('cancelUsageLimitContinue', { taskId: resumeTaskId })
  assert.equal(job()!.busy, false)
  await tick()
  await drain()
  const next = f.app.botDelegations.snapshot().at(-1)
  assert.notEqual(next!.childTaskId, child!.childTaskId)
  f.app.cancel(next!.childTaskId)
  assert.equal(job()!.busy, false)
  assert.equal(job()!.runs[0]!.status, 'interrupted')
  const retry = f.app.handle('continueUsageLimit', { taskId: resumeTaskId })
  assert.equal(job()!.busy, true)
  await retry
  await drain()
  assert.equal(job()!.busy, false)
})

test('sibling workers can continue together, but another round blocks both manual and automatic retries', { timeout: 15000 }, async t => {
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
  let blocked = false
  const { f, id, job, drain } = await delegatedRun(t, {
    batch: true,
    async worker(task: AgentTask) {
      if (blocked) { entered.resolve(); await release.promise }
      else if (!task.threadId) throw stopForQuota()
    },
  })
  await drain()
  const children = f.app.botDelegations.snapshot()
  assert.deepEqual(children.map(c => c.childStatus), ['quota', 'quota'])
  const resume = (c: (typeof children)[number] | undefined) => f.app.handle('continueUsageLimit', { taskId: c!.childTaskId })
  await f.app.handle('setAgentSettings', { autoContinueUsageLimits: false })
  try {
    blocked = true
    await f.action('run', { id })
    await entered.promise
    await f.app.handle('setAgentSettings', { autoContinueUsageLimits: true })
    await assert.rejects(resume(children[0]), /正在运行/)
    const taskId = children[1]!.childTaskId
    f.app.db.run('UPDATE usage_limit_runs SET resetsAt=?,endedAt=? WHERE taskId=?', Date.now()-16_000, Date.now()-20_000, taskId)
    await f.app.usageLimits.tick()
    assert.equal(f.app.usageLimits.retryAfter.has(taskId), true)
  } finally { release.resolve(); await drain() }
  await Promise.all(children.map(resume))
  await drain()
  assert.equal(job()!.busy, false)
  assert.ok(f.app.botDelegations.snapshot().every(c => c.childStatus === 'done' && c.resumeTaskId))
})

test('editing the first message of a past schedule run cannot overlap its next round', async t => {
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
  const { f, id, drain, taskId } = await quotaRun(t, {
    onNext: async () => { entered.resolve(); await release.promise },
  })
  await f.app.handle('cancelUsageLimitContinue', { taskId })
  const chatId = f.calls[0]!.task.chatId!
  const messages = f.app.snapshot().messages.filter(m => m.chatId === chatId)
  const edit = () => f.app.handle('editMessage', { chatId, messageId: chatId, text: 'Updated request',
    expectedCreatedAt: messages[0]!.createdAt, expectedLastMessageId: messages.at(-1)!.id, expectedLastCreatedAt: messages.at(-1)!.createdAt })
  try {
    await f.action('run', { id })
    await entered.promise
    await assert.rejects(edit(), /正在运行/)
  } finally { release.resolve(); await drain() }
  await edit()
  await drain()
  assert.equal(f.calls.length, 3)
})
