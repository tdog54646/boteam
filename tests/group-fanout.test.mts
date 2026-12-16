import type { WorkspaceTask } from './fixtures/task.mts'
import { fixtureAdapter } from './fixtures/agent-adapter.mts'
import type { Assignment } from '../desktop/adapters/types.mts'
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Workspace } from '../desktop/workspace.mts'
import { groupRunDirectory, leaseGroupCheckout } from '../desktop/group-working-directory.mts'

const origin = 'Prepare both parts and combine them'
const work = ['Write the input parser', 'Write the output renderer'] as const

async function fixture(t: TestContext, run: (scope: WorkspaceTask) => Promise<string | void>, {gitProject = false} = {}) {
  const root = await mkdtemp(join(tmpdir(), 'boteam-fanout-'))
  const calls: { scope: WorkspaceTask; session: string }[] = []
  const adapter = fixtureAdapter({ async run(scope: WorkspaceTask) {
    const session = scope.threadId || randomUUID()
    scope.emit({type:'identity', key:scope.account.identity, value:scope.bot.name})
    scope.emit({type:'session', value:session})
    calls.push({scope, session})
    const output = await run(scope)
    if (output) scope.emit({type:'text', value:output})
  }})
  const options = {root:join(root,'data'), adapters:{codex:adapter, antigravity:adapter}}
  let ws = new Workspace(options)
  t.after(async () => { await ws.close(); await rm(root, {recursive:true, force:true}) })
  for (const provider of Object.keys(options.adapters)) {
    ws.db.run('INSERT INTO accounts(id,provider,identity,info) VALUES(?,?,?,?)',
      provider, provider, provider, JSON.stringify({status:'ready'}))
  }
  const owner = await ws.handle('createBot', {accountId:'codex', name:'Lead Codex'})
  const agy = await ws.handle('createBot', {accountId:'antigravity', name:'agy'})
  const peer = await ws.handle('createBot', {accountId:'codex', name:'Worker Codex'})
  let projectId
  if (gitProject) {
    const cwd = join(root,'project')
    await mkdir(cwd)
    const git = (...args: string[]) => execFileSync('git', args, {cwd})
    git('init','-q')
    git('-c','user.name=Fixture','-c','user.email=fixture@example.test','commit','-qm','base','--allow-empty')
    projectId = await ws.handle('createProject', {folders:[cwd]})
  }
  const chatId = await ws.handle('createChat', {kind:'group', name:'Parallel tasks', members:[owner,agy,peer], projectId})
  const assignments: [Assignment, Assignment] = [{botId:agy,task:work[0]}, {botId:peer,task:work[1]}]
  return {
    get ws() { return ws }, owner, agy, peer, calls, assignments, chatId, projectDir:join(root,'project'),
    rows:() => ws.snapshot().groupReviews.filter(row => row.chatId === chatId),
    receipts:() => ws.snapshot().messages.filter(msg => msg.chatId === chatId && msg.author === 'system'),
    send:(botId = owner, text = origin) => ws.handle('send', {chatId, recipients:[botId], text}),
    async drain() { while (ws.lanes.size) await Promise.all([...ws.lanes.values()]) },
    async restart() { await ws.close(); ws = new Workspace(options) },
  }
}

test('two named workers overlap in distinct Git worktrees and the slowest result unlocks exactly one original-thread continuation', async t => {
  const gates = new Map([['agy', Promise.withResolvers<void>()], ['Worker Codex', Promise.withResolvers<void>()]])
  t.after(() => { for (const gate of gates.values()) gate.resolve() })
  const f = await fixture(t, async scope => {
    if (scope.reviewDelegation) {
      await scope.reviewDelegation.requestBatch!(f.assignments, 'original-call')
      return 'Waiting for both'
    }
    if (scope.bot.id === f.owner) return 'Merged both parts'
    await writeFile(join(scope.cwd,'part.txt'), scope.bot.name)
    await gates.get(scope.bot.name)!.promise
    return scope.bot.name + ' produced part.txt'
  }, {gitProject:true})
  await f.send()
  await t.waitFor(() => assert.equal(f.calls.length, 3), {timeout:5000})
  const {scope:parent,session} = f.calls[0]!
  const workers = f.calls.slice(1).map(call => call.scope)
  assert.equal(new Set(f.calls.map(call => call.scope.cwd)).size, 3)
  assert.equal(f.rows().length, 2)
  for (const scope of workers) {
    assert.ok(scope.prompt.endsWith(f.assignments.find(item => item.botId === scope.bot.id)!.task))
    assert.equal(scope.threadId, null)
  }
  const fast = f.rows().find(row => row.reviewerId === f.agy)!
  const completion = f.ws.taskRuns.get(fast.reviewTaskId)
  gates.get('agy')!.resolve()
  await completion
  assert.deepEqual(f.rows().map(row => row.childStatus).sort(), ['done','running'])
  assert.ok(f.rows().every(row => !row.resumeTaskId))
  assert.equal(f.receipts().length, 0)
  assert.equal(f.calls.length, 3)

  gates.get('Worker Codex')!.resolve()
  await f.drain()
  assert.equal(f.calls.length, 4)
  const resumed = f.calls[3]!.scope
  assert.equal(resumed.bot.id, f.owner)
  assert.equal(resumed.threadId, session)
  assert.equal(resumed.cwd, parent.cwd)
  assert.ok(resumed.prompt.includes(origin))
  for (const scope of workers) {
    assert.equal(await readFile(join(scope.cwd,'part.txt'),'utf8'), scope.bot.name)
    assert.ok(resumed.prompt.includes(scope.bot.name + ' produced part.txt'))
    assert.ok(resumed.prompt.includes(scope.cwd))
    const branch = execFileSync('git',['branch','--show-current'],{cwd:scope.cwd,encoding:'utf8'}).trim()
    assert.ok(branch)
    assert.ok(resumed.prompt.includes(branch))
  }
  assert.equal(f.receipts().length, 1)
  const [receipt] = f.receipts()
  assert.equal(receipt!.name, 'BoTeam')
  assert.equal(receipt!.botId, null)
  assert.deepEqual(receipt!.recipients, [f.owner])
  assert.equal(receipt!.replyToMessageId, null)
  const resumeId = f.ws.db.get('SELECT id FROM tasks WHERE messageId=?',receipt!.id)!.id
  assert.ok(f.rows().every(row => row.resumeTaskId === resumeId && row.writerId === f.owner))
})

test('invalid and failed batch submissions roll back every member; retrying a successful native call creates no duplicate work', async t => {
  const f = await fixture(t, async scope => {
    if (!scope.reviewDelegation) return scope.bot.name + ' completed'
    const submit = async (assignments: Assignment[]) => scope.reviewDelegation!.requestBatch!(assignments, 'retry')
    const [first, second] = f.assignments
    const unchanged = () => {
      assert.equal(f.rows().length, 0)
      assert.equal(f.ws.db.get('SELECT count(*) AS n FROM tasks')!.n, 1)
      assert.equal(f.ws.snapshot().messages.filter(m => m.botId === f.owner && m.recipients.length).length, 0)
    }
    await assert.rejects(submit([first, {...second, botId:f.owner}]))
    await assert.rejects(submit([first, first]))
    unchanged()
    // Fail after the first assignment was written, before the second has a task.
    f.ws.db.db.exec(`CREATE TEMP TRIGGER fail_second BEFORE INSERT ON tasks
      WHEN (SELECT name FROM bots WHERE id=NEW.botId)='Worker Codex'
      BEGIN SELECT RAISE(ABORT,'injected second insert failure'); END`)
    try { await assert.rejects(submit(f.assignments), /injected second insert failure/) }
    finally { f.ws.db.db.exec('DROP TRIGGER fail_second') }
    unchanged()
    const receipt = await submit(f.assignments)
    assert.deepEqual(await submit(f.assignments), receipt)
    assert.deepEqual(await submit([second, first]), receipt)
    await assert.rejects(submit([first, {...second, task:'Different assignment'}]))
    return 'Waiting'
  })
  await f.send()
  await f.drain()
  const original = f.ws.db.get<{status: string; error: string}>('SELECT status,error FROM tasks ORDER BY rowid LIMIT 1')!
  assert.equal(original.status, 'done', original.error)
  assert.equal(f.calls.filter(call => call.scope.bot.id !== f.owner).length, 2)
  assert.equal(f.ws.db.get('SELECT count(*) AS n FROM tasks')!.n, 4)
  assert.equal(f.receipts().length, 1)
})

test('both complete worker reports are required input even when each one exceeds the optional group history budget', async t => {
  const reports = new Map([
    ['agy', 'Parser report\n' + 'long-line-A\n'.repeat(2400) + 'final parser finding'],
    ['Worker Codex', 'Renderer report\n' + 'long-line-B\n'.repeat(2400) + 'final renderer finding'],
  ])
  const f = await fixture(t, async scope => {
    if (scope.reviewDelegation) {
      await scope.reviewDelegation.requestBatch!(f.assignments,'long-reports')
      return 'Waiting'
    }
    return reports.get(scope.bot.name) || 'Reports processed'
  })
  await f.send()
  await f.drain()
  assert.equal(f.calls.length, 4)
  const {scope} = f.calls.at(-1)!
  assert.equal(scope.threadId, f.calls[0]!.session)
  for (const report of reports.values()) {
    assert.equal(scope.prompt.split(report).length, 2)
  }
})

test('stopping the parent aborts both running workers and late output cannot revive the batch', async t => {
  const gate = Promise.withResolvers<void>()
  t.after(() => gate.resolve())
  const f = await fixture(t, async scope => {
    if (scope.reviewDelegation) {
      await scope.reviewDelegation.requestBatch!(f.assignments,'cancel-both')
      return 'Waiting'
    }
    await gate.promise
    return 'late output'
  })
  await f.send()
  await t.waitFor(() => assert.equal(f.calls.length, 3), {timeout:5000})
  await f.ws.handle('cancel', {taskId:f.rows()[0]!.parentTaskId})
  assert.ok(f.calls.slice(1).every(call => call.scope.signal.aborted))
  gate.resolve()
  await f.drain()
  assert.equal(f.calls.length, 3)
  assert.equal(f.receipts().length, 0)
  assert.ok(f.rows().every(row => row.stopped && row.childStatus === 'interrupted' && !row.resumeTaskId))
  await f.restart()
  await f.drain()
  assert.equal(f.calls.length, 3)
})

test('a failed child and a successful sibling produce one attributed report with only published output', async t => {
  const f = await fixture(t, async scope => {
    if (scope.reviewDelegation) {
      await scope.reviewDelegation.requestBatch!(f.assignments,'failure')
      return 'Waiting'
    }
    if (scope.bot.id === f.agy) {
      scope.emit({type:'text',value:'unpublished agy notes'})
      throw new Error('parser dependency missing')
    }
    return scope.bot.id === f.peer ? 'rendered all rows' : 'handled partial failure'
  })
  await f.send()
  await f.drain()
  assert.equal(f.calls.length, 4)
  const {scope} = f.calls.at(-1)!
  assert.equal(scope.threadId, f.calls[0]!.session)
  for (const text of ['agy','Worker Codex','parser dependency missing','rendered all rows']) assert.ok(scope.prompt.includes(text))
  assert.doesNotMatch(scope.prompt, /unpublished agy notes/)
  assert.deepEqual(f.rows().map(row => row.childStatus).sort(), ['done','failed'])
  assert.equal(f.receipts().length, 1)
})

test('restart between child runs and again after receipt commit only replays work that had never started', async t => {
  const f = await fixture(t, async scope => {
    if (scope.reviewDelegation) {
      await scope.reviewDelegation.requestBatch!(f.assignments,'restart')
      return 'Waiting'
    }
    return scope.bot.name + ' durable result'
  })
  function deferScheduling(botId: string) {
    const queue = f.ws.queueTask.bind(f.ws)
    f.ws.queueTask = (task,...args) => {
      if (task.bot.id !== botId) return queue(task,...args)
      return Promise.resolve()
    }
  }
  deferScheduling(f.peer)
  await f.send()
  await f.drain()
  assert.deepEqual(f.calls.map(call => call.scope.bot.id), [f.owner,f.agy])
  assert.equal(f.receipts().length, 0)
  await f.restart()
  deferScheduling(f.owner)
  await f.drain()
  assert.deepEqual(f.calls.map(call => call.scope.bot.id), [f.owner,f.agy,f.peer])
  const [receipt] = f.receipts()
  assert.ok(receipt)
  await f.restart()
  await f.drain()
  await f.restart()
  await f.drain()
  assert.deepEqual(f.calls.map(call => call.scope.bot.id), [f.owner,f.agy,f.peer,f.owner])
  const {scope} = f.calls.at(-1)!
  assert.equal(scope.threadId, f.calls[0]!.session)
  assert.ok(scope.prompt.includes('agy durable result'))
  assert.ok(scope.prompt.includes('Worker Codex durable result'))
  assert.deepEqual(f.receipts().map(msg => msg.id),[receipt.id])
})

test('parallel workers pinned to an older shared checkout keep its native sessions for ordinary chat and report both isolated branches', async t => {
  const f = await fixture(t, async scope => {
    if (scope.bot.id === f.owner && scope.reviewDelegation) {
      await scope.reviewDelegation.requestBatch!(f.assignments,'legacy-batch')
      return 'Waiting'
    }
    if (scope.bot.id === f.owner) return 'Collected both branches'
    if (scope.prompt.endsWith('ordinary follow-up')) return 'Continuing ordinary work'
    await writeFile(join(scope.cwd,'out.txt'),scope.bot.name)
    return scope.bot.name + ' wrote out.txt'
  }, {gitProject:true})
  const original = await realpath(f.projectDir)
  await writeFile(join(original,'out.txt'),'existing unpublished work')
  const bindings = new Map()
  for (const id of [f.owner,f.agy,f.peer]) {
    bindings.set(id,randomUUID())
    f.ws.associateThread(f.chatId,id,f.ws.bot(id).accountId,bindings.get(id),original)
  }
  await f.send()
  await f.drain()
  assert.equal(f.calls.length,4)
  const resumed = f.calls.at(-1)!.scope
  assert.equal(resumed.cwd,original)
  assert.equal(resumed.threadId,bindings.get(f.owner))
  const workers = f.calls.slice(1,3).map(call => call.scope)
  assert.equal(new Set(workers.map(worker => worker.cwd)).size,2)
  for (const worker of workers) {
    assert.equal(worker.threadId,null)
    assert.notEqual(worker.cwd,original)
    assert.equal(await readFile(join(worker.cwd,'out.txt'),'utf8'),worker.bot.name)
    const branch = execFileSync('git',['branch','--show-current'],{cwd:worker.cwd,encoding:'utf8'}).trim()
    for (const value of [branch,worker.cwd,worker.bot.name+' wrote out.txt']) assert.ok(value && resumed.prompt.includes(value))
  }
  assert.equal(await readFile(join(original,'out.txt'),'utf8'),'existing unpublished work')
  for (const worker of workers) {
    await f.send(worker.bot.id,'ordinary follow-up')
    await f.drain()
    const next = f.calls.at(-1)!.scope
    assert.equal(next.bot.id,worker.bot.id)
    assert.equal(next.cwd,original)
    assert.equal(next.threadId,bindings.get(worker.bot.id))
  }
})

test('a child or continuation interrupted while waiting for its checkout resumes exactly once after restart', async t => {
  const f = await fixture(t, async scope => {
    if (scope.reviewDelegation) {
      await scope.reviewDelegation.requestBatch!(f.assignments,'wait-for-checkout')
      return 'Waiting'
    }
    return scope.bot.name + ' result'
  }, {gitProject:true})
  const lock = await groupRunDirectory(f.ws,{chatId:f.chatId,bot:f.ws.bot(f.peer),permission:'default'})
  t.after(lock.release)
  await f.send()
  await t.waitFor(() => {
    assert.deepEqual(f.rows().map(row => row.childStatus).sort(),['done','running'])
  }, {timeout:5000})
  assert.deepEqual(f.calls.map(call => call.scope.bot.id),[f.owner,f.agy])
  const pending = f.rows().find(row => row.reviewerId === f.peer)!.reviewTaskId
  const started = (id: string) => f.ws.db.get('SELECT startedAt FROM tasks WHERE id=?',id)!.startedAt
  assert.equal(started(pending),null)

  await f.restart()
  const unlock = await leaseGroupCheckout(f.ws,f.calls[0]!.scope.cwd)
  t.after(unlock)
  await t.waitFor(() => {
    const resumeId = f.rows()[0]!.resumeTaskId
    assert.equal(f.ws.db.get('SELECT status FROM tasks WHERE id=?',resumeId)?.status,'running')
  }, {timeout:5000})
  assert.equal(started(f.rows()[0]!.resumeTaskId!),null)
  assert.deepEqual(f.calls.map(call => call.scope.bot.id),[f.owner,f.agy,f.peer])
  await f.restart()
  await f.drain()
  assert.deepEqual(f.calls.map(call => call.scope.bot.id),[f.owner,f.agy,f.peer,f.owner])
  assert.equal(f.calls.at(-1)!.scope.threadId,f.calls[0]!.session)
  assert.equal(f.receipts().length,1)
})

test('a rejected worker releases its checkout when the queued branch no longer matches', async t => {
  const f = await fixture(t, async scope => {
    if (scope.reviewDelegation) {
      await scope.reviewDelegation.requestBatch!(f.assignments, 'stale-worktree')
      // The parent still owns the lane. Emulate a stale binding before the worker starts.
      f.ws.db.run("UPDATE group_review_children SET branch='previous-branch' WHERE position=1")
    }
    return 'finished'
  }, {gitProject:true})
  await f.send()
  await f.drain()
  const worker = f.rows().find(row => row.reviewerId === f.peer)!
  assert.equal(worker.childStatus, 'failed')
  assert.ok(!f.calls.some(call => call.scope.bot.id === f.peer))
  const {leaseRoot} = await groupRunDirectory(f.ws, {
    chatId:f.chatId, bot:f.ws.bot(f.peer), permission:'read-only', parallelWorker:true,
  })
  const controller = new AbortController()
  const check = setImmediate(() => controller.abort(new Error('Stale worker still holds the checkout')))
  try {
    const release = await leaseGroupCheckout(f.ws, leaseRoot, controller.signal)
    release()
  } finally {
    clearImmediate(check)
  }
})

test('one invalid queued assignment cannot block startup or its sibling and receipt', async t => {
  const f = await fixture(t, async scope => {
    if (scope.reviewDelegation) await scope.reviewDelegation.requestBatch!(f.assignments, 'old-queue')
    return 'finished'
  })
  const queue = f.ws.queueTask.bind(f.ws)
  f.ws.queueTask = (task, ...args) => {
    if (task.bot.id === f.owner) return queue(task, ...args)
    return Promise.resolve()
  }
  await f.send()
  await f.drain()
  const broken = f.rows().find(row => row.reviewerId === f.agy)!.reviewTaskId
  f.ws.db.run("UPDATE tasks SET runSettings='{}' WHERE id=?", broken)
  await f.restart()
  await f.drain()
  const task = f.ws.db.get<{status: string; error: string; startedAt: string | null}>('SELECT status, error, startedAt FROM tasks WHERE id=?', broken)!
  assert.equal(task.status, 'failed')
  assert.match(task.error, /运行设置/)
  assert.equal(task.startedAt, null)
  assert.deepEqual(f.calls.map(({scope}) => scope.bot.id), [f.owner, f.peer, f.owner])
  assert.equal(f.receipts().length, 1)
  await f.restart()
  await f.drain()
  assert.equal(f.calls.length, 3)
})
