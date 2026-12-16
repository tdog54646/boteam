import type { SqlBindings } from '../desktop/sqlite.mts'
import { partial } from './fixtures/partial.mts'
import type { AgentEmit, AgentTask } from '../desktop/adapters/types.mts'
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Workspace } from '../desktop/workspace.mts'
import { delegatedAnswer } from '../shared/turn-final-answer.mts'

async function runTurn(t: TestContext, produce: (emit: AgentEmit, app: Workspace, api: Pick<AgentTask, 'signal' | 'approve' | 'ask'>) => unknown, notify?: Workspace['notify'], expectedStatus = 'done') {
  const root = await mkdtemp(join(tmpdir(), 'boteam-stream-'))
  const codex = {
    async run({ emit, signal, approve, ask }: AgentTask) {
      emit({ type: 'identity', value: 'local' })
      await produce(emit, app, { signal, approve, ask })
    },
  }
  const app = new Workspace(partial({ root, adapters: { codex }, notify }))
  t.after(async () => { await app.close(); await rm(root, { recursive: true, force: true }) })
  app.db.run(`INSERT INTO accounts(id,provider,identity,info) VALUES('a','codex','local','{"status":"ready"}')`)
  app.db.run("INSERT INTO bots(id,accountId,name,cwd) VALUES('b','a','Tester',?)",root)
  const chatId = await app.handle('createChat', { kind: 'direct', members: ['b'] })
  await app.handle('send', { chatId, recipients: ['b'], text: 'test' })
  await Promise.all(app.lanes.values())
  const { tasks, messages } = app.snapshot()
  assert.equal(tasks[0]!.status, expectedStatus, tasks[0]!.error)
  return { reply: messages.at(-1), events: tasks[0]!.events }
}

test('a provider reusing an item ID across a tool call cannot swallow the final answer', async t => {
  const { reply, events } = await runTurn(t, (emit: AgentEmit) => {
    emit({ type: 'text', itemId: 'same', value: '检查中', phase: 'commentary' })
    emit({ type: 'tool', kind: 'command', value: 'pwd' })
    emit({ type: 'text', itemId: 'same', value: '通过', phase: 'final_answer' })
    emit({ type: 'tool', kind: 'meta', value: 'model' })
    emit({ type: 'text', itemId: 'same', value: '。' })
  })
  assert.equal(delegatedAnswer(reply, events), '通过。')
  assert.equal(reply!.text, '检查中\n\n通过。')
  assert.deepEqual(reply!.segments!.map(s => s.phase), ['commentary', 'final_answer'])
})

test('interleaved deltas append inside their own tool interval and retain paragraph spacing', async t => {
  const { reply } = await runTurn(t, (emit: AgentEmit) => {
    emit({ type: 'text', itemId: 'a', value: '旧段落\n' })
    emit({ type: 'tool', value: '读取' })
    emit({ type: 'text', itemId: 'b', value: '\n新' })
    emit({ type: 'text', itemId: 'a', value: '结论' })
    emit({ type: 'text', itemId: 'b', value: '段落' })
    emit({ type: 'text', itemId: 'a', value: '。', phase: 'final_answer' })
  })
  assert.equal(reply!.text, '旧段落\n\n新段落\n\n结论。')
  assert.equal(reply!.segments!.at(-1)!.phase, 'final_answer')
})

test('mid-turn updates contain only committed, redacted reply data and completion invalidates them', async t => {
  const changes: (import('../shared/workspace-updates.mts').ReplyDelta | undefined)[] = []
  await runTurn(t, async (emit: AgentEmit, app: Workspace) => {
    emit({ type: 'text', value: 'hello' })
    await t.waitFor(() => assert.equal(app.db.get("SELECT text FROM messages WHERE author='bot'")!.text, 'hello'))
    emit({ type: 'text', value: ' Bearer ' })
    emit({ type: 'text', value: 'example-secret' })
    await t.waitFor(() => assert.notEqual(app.db.get("SELECT text FROM messages WHERE author='bot'")!.text, 'hello'))
  }, change => changes.push(change))
  const streamed = changes.filter(Boolean)
  assert.ok(streamed.length > 0)
  assert.equal(streamed.at(-1)!.text, 'hello Bearer [已隐藏]')
  assert.doesNotMatch(JSON.stringify(streamed), /example-secret/)
  assert.equal(changes.at(-1), undefined)
})

test('first text is visible after one frame without increasing write rate during a burst', async t => {
  await runTurn(t, (emit: AgentEmit, app: Workspace) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const body = () => app.db.get("SELECT text FROM messages WHERE author='bot'")!.text
    try {
      emit({ type: 'text', value: '1' })
      t.mock.timers.tick(16)
      assert.equal(body(), '1')
      emit({ type: 'text', value: '2' })
      emit({ type: 'text', value: '3' })
      t.mock.timers.tick(20)
      assert.equal(body(), '1')
      t.mock.timers.tick(45)
      assert.equal(body(), '123')
    } finally { t.mock.timers.reset() }
  })
})

test('a late native event cannot mutate a completed reply or create a new write timer', async t => {
  let late, workspace, callbacks
  const { reply } = await runTurn(t, (emit: AgentEmit, app: Workspace, api) => {
    emit({ type: 'text', value: 'done' })
    callbacks = api
    late = emit
    workspace = app
  })
  assert.equal(workspace!.running.size, 0)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  try {
    late!({ type: 'text', value: 'too late' })
    late!({ type: 'tool', value: 'orphaned event' })
    assert.equal(await callbacks!.approve({ title: 'Stale approval' }), false)
    assert.equal(await callbacks!.ask([{ id: 'q', question: 'Still there?' }]), null)
    assert.equal(workspace!.snapshot().tasks[0].status, 'done')
    t.mock.timers.tick(200)
    assert.equal(workspace!.db.get('SELECT text FROM messages WHERE id=?', reply!.id).text, 'done')
    assert.deepEqual(workspace!.snapshot().tasks[0].events, [])
  } finally { t.mock.timers.reset() }
})

test('a streaming write error stops the provider, resolves pending approval and releases the lane', async t => {
  let workspace, stopped, decision
  const errors: unknown[] = []
  await runTurn(t, async (emit: AgentEmit, app: Workspace, { signal, approve }) => {
    workspace = app
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const run = app.db.run.bind(app.db)
    const fault = t.mock.method(app.db, 'run', (sql: string, ...args: SqlBindings) => {
      if (sql.startsWith('UPDATE messages SET text=?,segments=? WHERE id=')) throw new Error('disk full')
      return run(sql, ...args)
    })
    try {
      emit({ type: 'text', value: 'in progress' })
      decision = approve({detail: 'command', title: 'Run a command'})
      t.mock.timers.tick(32)
      stopped = signal.aborted
    } finally {
      fault.mock.restore()
      t.mock.timers.reset()
    }
  }, change => { if (change) errors.push(change) }, 'failed')
  assert.equal(stopped, true)
  assert.equal(await decision, false)
  assert.deepEqual(errors, [])
  assert.equal(workspace!.running.size, 0)
  assert.equal(workspace!.nativeTurns.size, 0)
  assert.equal(workspace!.lanes.size, 0)
  assert.match(workspace!.snapshot().tasks[0].error, /保存回复/)
})

test('a whitespace-only opening chunk cannot hide the first visible answer from the navigator', async t => {
  const notices: (import('../shared/workspace-updates.mts').ReplyDelta | undefined)[] = []
  await runTurn(t, (emit: AgentEmit) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    try {
      for (const value of ['\n ', 'visible', ' text']) {
        emit({ type: 'text', value })
        t.mock.timers.tick(70)
      }
      assert.equal(notices.at(-2), undefined, 'should refresh turn structure on first visible text')
      assert.equal(notices.at(-1)?.text, '\n visible text')
    } finally { t.mock.timers.reset() }
  }, change => notices.push(change))
})

test('ordinary tool updates publish only persisted events and keep the original segment on completion', async t => {
  const notices: (import('../shared/workspace-updates.mts').ReplyDelta | undefined)[] = []
  const { events, reply } = await runTurn(t, (emit: AgentEmit, app: Workspace) => {
    emit({ type: 'text', value: '说明' })
    emit({ type: 'tool', value: '读取', kind: 'command', callId: 'check', status: 'running' })
    const start = notices.at(-1)
    assert.ok(start?.events)
    assert.equal(start.events, app.db.get('SELECT events FROM tasks WHERE id=?', start.taskId)!.events)
    emit({ type: 'text', value: '中间结果' })
    emit({ type: 'tool', value: '完成', kind: 'command', callId: 'check', status: 'completed', output: 'Bearer example-secret' })
    const end = notices.at(-1)
    assert.equal(end!.events, app.db.get('SELECT events FROM tasks WHERE id=?', end!.taskId!)!.events)
    assert.doesNotMatch(end!.events!, /example-secret/)
    assert.deepEqual(Object.keys(end!).sort(), ['chatId', 'events', 'id', 'taskId'])
    emit({ type: 'text', value: '完成' })
  }, change => notices.push(change))
  const updates = notices.filter(notice => notice?.events)
  assert.equal(updates.length, 2)
  assert.equal(updates.at(-1)!.id, reply!.id)
  assert.deepEqual(JSON.parse(updates.at(-1)!.events!), events)
  assert.equal(events.length, 1)
  assert.equal(events[0]!.segment, 1)
  assert.equal(events[0]!.status, 'completed')
  assert.equal(notices.at(-1), undefined)
})

test('a redaction spanning provider items covers the stored text, UI segments and notification', async t => {
  const notices: (import('../shared/workspace-updates.mts').ReplyDelta | undefined)[] = []
  const { reply } = await runTurn(t, (emit: AgentEmit) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    try {
      emit({ type: 'text', itemId: 'before', value: 'intro Bearer ' })
      t.mock.timers.tick(20)
      emit({ type: 'text', itemId: 'value', value: 'example-hidden end' })
      emit({ type: 'text', itemId: 'label', value: 'api_key:' })
      emit({ type: 'text', itemId: 'next', value: 'another-hidden' })
      emit({ type: 'text', itemId: 'header', value: '-----BEGIN PRIVATE KEY-----' })
      emit({ type: 'text', itemId: 'data', value: 'synthetic-hidden' })
      emit({ type: 'text', itemId: 'tail', value: '-----END PRIVATE KEY-----\nnormal output' })
      t.mock.timers.tick(100)
    } finally { t.mock.timers.reset() }
  }, change => notices.push(change))
  assert.equal(reply!.segments!.length, 7)
  assert.doesNotMatch(JSON.stringify([reply, notices]), /(?:example|another|synthetic)-hidden/)
  assert.match(reply!.text, /^intro Bearer \[已隐藏\] end/)
  assert.match(reply!.text, /\[已隐藏私钥\]\nnormal output$/)
  assert.match(reply!.segments!.at(-1)!.text, /normal output$/)
  assert.deepEqual(JSON.parse(notices.findLast(Boolean)!.segments!), reply!.segments)
})
