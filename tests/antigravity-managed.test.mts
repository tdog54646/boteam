import type { AgentAccount, AgentBot, AgentEvent, Assignment, ReviewDelegation } from '../desktop/adapters/types.mts'
import { partial } from './fixtures/partial.mts'
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm, readFile, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { execFileSync } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import * as adapter from '../desktop/adapters/antigravity.mts'
import { withAcp } from '../desktop/adapters/antigravity-acp.mts'
import { privateProfile } from '../desktop/adapters/antigravity-profile.mts'

const mac = { skip: process.platform !== 'darwin' }
const sid = '1f584663-512d-456f-98c9-4bf98f249ab4'
async function setup(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'boteam-agy-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const source = join(root, 'profile'),
    cwd = join(root, 'project'),
    bin = join(root, 'agy.cts')
  await mkdir(source, { mode: 0o700 })
  await mkdir(cwd)
  const fixture = await readFile(new URL('./antigravity-native-fixture.cts', import.meta.url), 'utf8')
  await writeFile(bin, `#!${process.execPath}\n${fixture}`, { mode: 0o700 })
  const state = (data = {}) =>
    writeFile(
      join(source, 'fixture'),
      JSON.stringify({
        email: 'Member@example.com',
        plan: 'Google AI Pro',
        ...data,
      }),
    )
  await state()
  return {
    account: { source, bin, managed: true } as {source: string; bin: string; managed: boolean} & Partial<AgentAccount>,
    cwd,
    state,
    seen: () => readFile(join(source, 'seen'), 'utf8'),
  }
}

test('Antigravity samples suggestions in a new plan-mode session and discards any attempted tool work', mac, async t => {
  const {account, state, seen} = await setup(t)
  Object.assign(account, await adapter.detect(account))
  const request = {account, bot:{model:'gemini-flash', effort:'low'}, prompt:'Suggest one question.'}
  const chunk = {sessionUpdate:'agent_message_chunk', content:{type:'text',text:'Show me the first step.'}}
  await state({promptUpdates:[chunk], stopReason:'end_turn', recordAcpArgs:true, traceSessions:true})
  assert.equal(await adapter.followupSuggestion(partial(request)), chunk.content.text)
  const calls = (await seen()).trim().split('\n').map(line => JSON.parse(line))
  const turn = calls.find(event => event.method === 'session/prompt')
  assert.equal(turn.mode,'plan')
  assert.equal(turn.model,'gemini-flash')
  assert.ok(turn.acpArgs.includes('--sandbox'))
  assert.ok(!turn.acpArgs.includes('--dangerously-skip-permissions'))
  const created = calls.find(event => event.method === 'session/new')
  assert.equal(created.serverCount,0)
  await assert.rejects(realpath(created.cwd), {code:'ENOENT'})
  await state({promptUpdates:[chunk, {sessionUpdate:'tool_call',toolCallId:'write',kind:'edit'}], stopReason:'end_turn'})
  assert.equal(await adapter.followupSuggestion(partial(request)),null)
})

test('the isolated native store can stat its parent and persist its own SQLite without listing other accounts', mac, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'boteam-agy-store-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const home = await mkdtemp(join(root, 'profile-'))
  const sibling = await mkdtemp(join(root, 'profile-'))
  await writeFile(join(sibling, 'private'), 'test-only')
  const profile = await privateProfile('/usr/bin/sqlite3', home)
  assert.ok(!profile.systemDefault)
  const native = (program: string, ...args: string[]) => execFileSync('/usr/bin/sandbox-exec',
    ['-p', profile.shield, program, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  const db = join(home, 'history.db')
  assert.equal(native('/usr/bin/stat', '-f', '%HT', root).trim(), 'Directory')
  native('/usr/bin/sqlite3', db, "pragma journal_mode=wal;create table t(v);insert into t values ('saved');")
  assert.equal(native('/usr/bin/sqlite3', db, 'select v from t;').trim(), 'saved')
  assert.throws(() => native('/bin/ls', root), /permitted|denied/i)
  assert.throws(() => native('/bin/cat', join(sibling, 'private')), /permitted|denied/i)
  assert.throws(() => native('/usr/bin/sqlite3', join(sibling, 'other.db'), 'create table t(v);'))
})

test('a completed native turn has time to finish its background save after EOF', mac, async (t) => {
  const { account, cwd, state } = await setup(t)
  Object.assign(account, await adapter.detect(account))
  await state({ simulateAsyncSave: true })
  await adapter.run(partial({ account, cwd, bot: {}, prompt: 'save', emit: () => {}, approve: () => false }))
  assert.equal(await readFile(join(account.source, 'saved'), 'utf8'), 'persisted')
})

test('ACP distinguishes input-size errors, subscription limits and a max_tokens stop', mac, async t => {
  const { account, cwd, state } = await setup(t)
  Object.assign(account, await adapter.detect(account))
  for (const [outcome, expected] of [
    [{ promptError: { code: -32000, message: 'The input token count (40970) exceeds the maximum number of tokens allowed (32768). private-marker' } }, /输入.*窗口/],
    [{ promptError: { code: -32603, message: 'rate limit exceeded for input tokens per minute: private-marker' } }, /额度|速率/],
    [{ stopReason: 'max_tokens' }, /token 上限/i],
  ] as const) {
    await state(outcome)
    await assert.rejects(adapter.run(partial({ account, cwd, prompt: 'request', emit() {} })),
      error => error instanceof Error && expected.test(error.message) && !error.message.includes('private-marker'))
  }
})

test('ACP keeps streamed text chunks together and starts a new text segment only after intervening tool calls', mac, async t => {
  const { account, cwd, state } = await setup(t)
  Object.assign(account, await adapter.detect(account))
  const tool = (id: string) => ({sessionUpdate:'tool_call', toolCallId:id, kind:'read', title:'Read', status:'completed'})
  const chunk = (text: string) => ({sessionUpdate:'agent_message_chunk', content:{type:'text', text}})
  await state({batchPromptResult:true, promptUpdates:[
    tool('read-1'), chunk('1fd9'), chunk('e4a7'), tool('read-2'), chunk('verify '), chunk('complete'),
  ]})
  const events: AgentEvent[] = []
  await adapter.run(partial({account, cwd, prompt:'verify the checksum', emit:event => void events.push(event)}))
  const text = events.filter(e => e.type === 'text')
  assert.deepEqual(text.map(e => e.value), ['1fd9','e4a7','verify ','complete'])
  assert.equal(text[0]!.itemId,text[1]!.itemId)
  assert.notEqual(text[1]!.itemId,text[2]!.itemId)
  assert.equal(text[2]!.itemId,text[3]!.itemId)
  assert.deepEqual(events.filter(e => e.type === 'tool' && e.callId).map(e => (e as Extract<AgentEvent, { type: 'tool' }>).callId), ['read-1','read-2'])
})

test('a native location refusal fails the turn once, even when ACP presents it as a successful message', mac, async t => {
  const { account, cwd, state, seen } = await setup(t)
  Object.assign(account, await adapter.detect(account))
  const warning = '\n⚠ FAILED_PRECONDITION (code 400): User location is not supported for the API use.\n'
  const chunks = (texts: string[]) => texts.map(text => ({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } }))
  const split = chunks([warning.slice(0, 15), warning.slice(15)])
  const events: AgentEvent[] = []
  const run = () => adapter.run(partial({ account, cwd, prompt: 'test', emit: event => void events.push(event) }))
  for (const [i, outcome] of [
    { promptUpdates: split, stopReason: 'end_turn' },
    { promptError: { code: -32000, message: warning.trim() } },
  ].entries()) {
    await state(outcome)
    await assert.rejects(run(), error => (error as NodeJS.ErrnoException & { code?: unknown }).code === 'AGY_UNSUPPORTED_LOCATION' && !(error as NodeJS.ErrnoException & { authExpired?: unknown }).authExpired)
    assert.equal(events.filter(e => e.type === 'text').length, 0)
    assert.equal((await seen()).trim().split('\n').map(line => JSON.parse(line)).filter(e => e.method === 'session/prompt').length, i + 1)
  }
  const reply = '这段提示是 Google 返回的错误。'
  await state({ promptUpdates: chunks([warning, reply]), stopReason: 'end_turn' })
  await run()
  assert.equal(events.filter(e => e.type === 'text').map(e => e.value).join(''), warning + reply)
})

test('only a current native error step marks mixed output or a quoted location warning as failed', mac, async t => {
  const { account, cwd, state } = await setup(t)
  Object.assign(account, await adapter.detect(account))
  const directory = join(account.source, '.gemini/antigravity-cli/conversations')
  await mkdir(directory, { recursive: true })
  const warning = '\n⚠ FAILED_PRECONDITION (code 400): User location is not supported for the API use.\n'
  for (const [stepType, before, fails] of [[17, '开始检查。', true], [15, '', false], [null, '引用原文：', false]] as const) {
    await state({ batchPromptResult: true, promptUpdates: [
      { sessionUpdate: 'tool_call', toolCallId: 'progress', kind: 'read', title: 'Read', status: 'completed' },
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: before + warning } },
    ] })
    let db: DatabaseSync | undefined
    let reply = ''
    const finalSegments: string[] = []
    try {
      const run = adapter.run(partial({ account, cwd, prompt: 'request', emit(event) {
        if (event.type === 'session') {
          db = new DatabaseSync(join(directory, event.value + '.db'))
          db.exec('CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB)')
          db.prepare('INSERT INTO steps VALUES(0,17,?)').run(Buffer.from(warning))
        }
        if (event.type === 'tool' && event.callId === 'progress' && stepType)
          db!.prepare('INSERT INTO steps VALUES(1,?,?)').run(stepType, Buffer.from(warning))
        if (event.type === 'text') {
          reply += event.value
          if (event.phase === 'final_answer') finalSegments.push(event.value)
        }
      } }))
      if (fails) await assert.rejects(run, { code: 'AGY_UNSUPPORTED_LOCATION' })
      else await run
      assert.equal(reply, fails ? before : before + warning)
      assert.deepEqual(finalSegments, stepType === 15 ? [warning] : [])
    } finally { db?.close() }
  }
})

test(
  'managed native profile binds paid statusline identity, reads per-model effort, and runs ACP',
  mac,
  async (t) => {
    const { account, cwd, seen } = await setup(t)
    const found = await adapter.detect(account)
    assert.equal(found.status, 'ready', found.reason)
    assert.equal(found.email, 'member@example.com')
    Object.assign(account, found)
    const catalog = await adapter.options(partial({ account }))
    const importedDefault = await adapter.options(partial({ account: { ...account, model: 'gemini-flash' } }))
    assert.equal(importedDefault.defaultModel, 'gemini-flash')
    assert.deepEqual(importedDefault.efforts.map(level => level.id), ['low'])
    assert.deepEqual(
      catalog.models.map((m) => [m.id, m.efforts.map((e) => e.id)]),
      [
        ['gemini-pro', ['low', 'high']],
        ['gemini-flash', ['low']],
      ],
    )
    const events: AgentEvent[] = []
    await adapter.run(partial({
      account,
      bot: { model: 'gemini-flash', effort: 'low' },
      cwd,
      threadId: sid,
      prompt: 'requested text',
      emit: (e) => void events.push(e),
      approve: () => false,
    }))
    assert.deepEqual(
      events.filter((e) => e.type === 'text').map((e) => e.value),
      ['reply'],
    )
    assert.equal((events[0]! as Extract<AgentEvent, { type: 'identity' }>).key, account.identity)
    assert.match(await seen(), /"model":"gemini-flash","effort":"low"/)
    assert.match(await seen(), /"optionId":"no"/)
    assert.doesNotMatch(JSON.stringify([events, account]), /SHOULD_NOT_LEAK/)
  },
)
test('fresh ACP catalogs reflect changed models and preserve the initial native effort', mac, async t => {
  const { account, state } = await setup(t)
  await state({ initialSession: { model: 'gemini-flash', effort: 'low' } })
  Object.assign(account, await adapter.detect(account))
  const previous = await adapter.options(partial({ account }))
  assert.deepEqual(previous.models.map(model => model.id), ['gemini-pro', 'gemini-flash'])
  assert.equal(previous.defaultModel, 'gemini-flash')
  assert.equal(previous.defaultEffort, 'low')

  await state({ modelOptions: [
    { value: 'new-native-id', name: 'New native model' },
    { value: 'gemini-pro', name: 'Renamed Pro' },
  ] })
  const catalog = await adapter.options(partial({ account }))
  assert.deepEqual(catalog.models.map(({ id, label }) => [id, label]), [
    ['new-native-id', 'New native model'], ['gemini-pro', 'Renamed Pro'],
  ])
  assert.equal(catalog.defaultModel, 'gemini-pro')
  assert.equal(catalog.defaultEffort, 'high')
  assert.equal(catalog.models[1]!.defaultEffort, catalog.defaultEffort)
})

test('sidebar reads a real Gemini quota when the native default is another family', mac, async t => {
  const { account, state } = await setup(t)
  Object.assign(account, await adapter.detect(account), { model: 'claude' })
  const claude = { value: 'claude', name: 'Claude Opus' }
  const gemini = { value: 'opaque-7', name: 'Gemini Flash' }
  const native = { initialSession: { model:'claude', effort:'low' }, quotaGroups:[
    { name:'Claude Opus', buckets:[{ window:'weekly', remaining_fraction:0.12 }] },
    { name:'Gemini Pro', buckets:[{ window:'weekly', remaining_fraction:0.05, reset_time:'2020-01-01T00:00:00Z' }] },
    { name:'Gemini Models', description:'Models within this group: Gemini Flash', buckets:[{ window:'5h', remaining_fraction:0.4 }] },
  ] }
  await state({ ...native, modelOptions: [
    claude, { value:'gemini-unreported', name:'Gemini Unreported' }, { value:'gemini-pro', name:'Gemini Pro' }, gemini,
  ] })
  const directory = await adapter.quota(partial({account,modelFamily:'all'}))
  assert.equal(directory?.model,'claude')
  assert.deepEqual(directory?.related?.map(q=>q.model),['opaque-7'])
  const reading = await adapter.quota(partial({ account, modelFamily:'gemini' }))
  assert.deepEqual(reading, { model:'opaque-7', scope:'model', windows:[
    { minutes:300, remainingPercent:40, modelFamily:'gemini' },
  ] })
  assert.deepEqual(await adapter.quota(partial({ account, model:'claude' })), {
    model:'claude', scope:'model', windows:[{ minutes:10080, remainingPercent:12 }],
  })
  await state({ ...native, modelOptions:[claude] })
  assert.equal(await adapter.quota(partial({ account, modelFamily:'gemini' })), undefined)
})

test(
  'stale binding, unpaid native identity, tier mismatch and unsupported effort never send a prompt',
  mac,
  async (t) => {
    const { account, cwd, state, seen } = await setup(t)
    const found = await adapter.detect(account)
    Object.assign(account, found)
    const run = (bot: AgentBot) =>
      adapter.run(partial({
        account,
        cwd,
        bot,
        prompt: 'sensitive',
        emit: () => {},
        approve: () => false,
      }))
    await state({ email: 'other@example.com' })
    await assert.rejects(run({}), /身份|绑定/)
    await state({ plan: 'Free' })
    await assert.rejects(run({}), /订阅|套餐/)
    await state({ acpPlan: 'Google AI Ultra' })
    await assert.rejects(run({}), /订阅|套餐/)
    await state()
    await assert.rejects(run({ model: 'gemini-flash', effort: 'high' }), /档位|推理|强度/)
    await assert.rejects(seen(), { code: 'ENOENT' })
  },
)

test('clearing both selectors restores native defaults on a resumed session', mac, async (t) => {
  const { account, cwd, seen } = await setup(t)
  Object.assign(account, await adapter.detect(account))
  const events: AgentEvent[] = []
  await adapter.run(partial({
    account,
    bot: {},
    cwd,
    threadId: sid,
    prompt: 'next turn',
    emit: (e) => void events.push(e),
    approve: () => true,
  }))
  const called = JSON.parse((await seen()).split('\n')[0]!)
  assert.equal(called.params.sessionId, sid)
  assert.equal(called.model, 'gemini-pro')
  assert.equal(called.effort, 'high')
  assert.equal(called.mode, 'default')
  assert.ok(
    events.some(
      (e) => e.type === 'tool' && e.value.includes('Gemini Pro') && e.value.includes('high'),
    ),
  )
})

test('workspace auto requires native confirmation on the original Antigravity thread', mac, async t => {
  const { account, cwd, seen, state } = await setup(t)
  Object.assign(account, await adapter.detect(account))
  const modes = ['default', 'accept-edits', 'auto', 'plan']
  const settings = { modes, traceSessions: true, recordModeChanges: true }
  const args = { account, cwd, permission: 'workspace-auto', prompt: 'first', emit() {}, approve: () => false }
  const calls = async () => (await seen()).trim().split('\n').map(line => JSON.parse(line))
  await state(settings)
  await adapter.run(partial(args))
  const first = (await calls()).find(call => call.method === 'session/prompt')
  assert.equal(first.mode, 'auto')
  const threadId = first.params.sessionId

  for (const [name, overrides, fails] of [
    ['resume with auto only in the legacy picker', { modes: ['default'], restoredModes: ['default'], legacyModes: modes, acceptedModes: modes }],
    ['load with auto only in the fresh picker', { loadOnly: true, restoredModes: ['default'], legacyModes: ['default'] }],
    ['model and effort changes omit the previously advertised mode', { modesAfterSelection: null }],
    ['native mode write rejected', { restoredModes: [], acceptedModes: ['default'] }, true],
    ['native mode write unconfirmed', { restoredModes: [], ignoreModeChange: true }, true],
  ] as const) await t.test(name, async () => {
    await state({ ...settings, ...overrides })
    const offset = (await calls()).length
    const run = adapter.run(partial({ ...args, threadId, prompt: 'continue' }))
    if (fails) await assert.rejects(run)
    else await run

    const records = (await calls()).slice(offset)
    const restored = records.filter(r => ['session/resume', 'session/load'].includes(r.method))
    assert.deepEqual(restored.map(r => r.sessionId), [threadId])
    const changes = records.filter(r => r.method === 'session/set_config_option' && r.params.value === 'auto')
    assert.deepEqual(changes.map(r => r.params.sessionId), [threadId], 'ask the target CLI to confirm auto')
    const prompts = records.filter(r => r.method === 'session/prompt')
    assert.deepEqual(prompts.map(r => [r.params.sessionId, r.mode]), fails ? [] : [[threadId, 'auto']])
    const closed = new Set(records.filter(r => r.method === 'session/close').map(r => r.sessionId))
    assert.ok(records.filter(r => r.method === 'session/new').every(r => closed.has(r.sessionId)),
      'temporary catalog sessions must not become replacement threads')
  })
})

test('scoped native slash catalog and permissions are rechecked by the actual ACP session', mac, async (t) => {
  const { account, cwd, state, seen } = await setup(t)
  Object.assign(account, await adapter.detect(account))
  const skill = join(cwd, '.agents/skills/check-copy')
  await mkdir(skill, { recursive: true })
  await writeFile(join(skill, 'SKILL.md'), '---\nname: check-copy\ndescription: Check writing\n---\n')
  const commands = ['goal','clear','schedule','check-copy','grill-me','unverified'].map(name => ({ name, description: name }))
  await state({ commands, modes: ['default', 'plan', 'auto'] })
  const result = await adapter.composerActions(partial({ account, cwd }))
  assert.equal(result.workspaceAuto, true)
  assert.equal(result.plan, true)
  assert.equal(result.goal, false)
  assert.equal(result.maxExtensions, 1)
  assert.deepEqual(result.extensions.map(item => item.label).sort(), ['/check-copy','/grill-me'])
  const extensionIds = [result.extensions.find(item => item.label === '/check-copy')!.id]
  const args = { account, cwd, extensionIds, prompt: 'draft', emit: () => {}, approve: () => false }
  await adapter.run(partial({ ...args, permission: 'workspace-auto' }))
  const first = JSON.parse((await seen()).split('\n')[0]!)
  assert.equal(first.params.prompt[0].text, '/check-copy draft')
  assert.equal(first.mode, 'auto')
  await state({ commands, modes: ['default'], legacyModes: ['default', 'plan', 'auto'] })
  const legacy = await adapter.composerActions(partial({ account, cwd }))
  assert.equal(legacy.workspaceAuto, true)
  assert.equal(legacy.plan, true)
  const count = (await seen()).length
  await state({ commands: [], modes: ['default'] })
  await assert.rejects(adapter.run(partial(args)), /不可用/)
  await assert.rejects(adapter.run(partial({ ...args, extensionIds: [], permission: 'workspace-auto' })), /权限模式/)
  await assert.rejects(adapter.run(partial({ ...args, extensionIds: [], planMode: true })), /权限模式/)
  assert.equal((await seen()).length, count)
})

test('Antigravity advertises ACP commands and revalidates them on the target session', mac, async (t) => {
  const { account, cwd, state, seen } = await setup(t)
  Object.assign(account, await adapter.detect(account))
  const commands = [
    { name: 'compact', description: 'Summarize this conversation', input: { hint: '[focus]' } },
    { name: 'browser', description: 'Use a browser' }, { name: 'login' },
    { name: 'bad name' }, { name: 'compact', description: 'duplicate' },
  ]
  await state({ commands })
  const { slashCommands } = await adapter.composerActions(partial({ account, cwd }))
  assert.deepEqual(slashCommands.map(c => [c.name,c.action]), [
    ['compact','prompt'], ['browser','prompt'], ['login','unavailable'],
  ])
  assert.equal(slashCommands[0]!.argumentHint, '[focus]')
  const task = { account, cwd, slashCommand: 'compact', prompt: 'the first step', emit: () => {}, approve: () => false }
  await adapter.run(partial(task))
  assert.equal(JSON.parse((await seen()).split('\n')[0]!).params.prompt[0].text, '/compact the first step')
  const count = (await seen()).length
  await assert.rejects(adapter.run(partial({ ...task, slashCommand: 'login' })), /命令/)
  await state({ commands: [] })
  await assert.rejects(adapter.run(partial(task)), /命令/)
  assert.equal((await seen()).length, count)
})

test('load restores the exact thread after a native read error or on a load-only CLI, suppressing replay', mac, async (t) => {
  const { account, cwd, state } = await setup(t)
  Object.assign(account, await adapter.detect(account))
  const resumeError = { code: -32603, message: 'Failed to read session; retry, or load it with session/load' }
  for (const behavior of [{ resumeError }, { loadOnly: true }]) {
    await state(behavior)
    const events: AgentEvent[] = [], approvals: string[] = []
    await adapter.run(partial({
      account, cwd, threadId: sid, prompt: 'next turn',
      bot: { model: 'gemini-flash', effort: 'low' },
      emit: (event) => void events.push(event),
      approve: (req) => { approvals.push(req.detail); return false },
    }))
    assert.deepEqual(events.filter((e) => e.type === 'session').map((e) => (e as Extract<AgentEvent, { type: 'text' }>).value), [sid])
    assert.deepEqual(events.filter((e) => e.type === 'text').map((e) => e.value), ['reply'])
    assert.deepEqual(approvals, ['Edit file'])
  }
  await state({ resumeError: { code: -32000, message: 'Authentication required' } })
  await assert.rejects(adapter.run(partial({
    account, cwd, threadId: sid, bot: { model: 'gemini-flash', effort: 'low' },
    emit: () => assert.fail('expired grant must not load history'), prompt: 'private',
  })), /登录/)
})

test(
  'reauthorizing an existing account migrates just the referenced native conversations',
  mac,
  async (t) => {
    const { account } = await setup(t)
    const previous = await mkdtemp(join(tmpdir(), 'boteam-agy-old-'))
    t.after(() => rm(previous, { recursive: true, force: true }))
    const cli = (base: string) => join(base, '.gemini', 'antigravity-cli')
    await mkdir(join(cli(previous), 'conversations'), { recursive: true })
    await writeFile(join(cli(previous), 'conversations', sid + '.db'), 'native conversation')
    await writeFile(join(cli(previous), 'unrelated-private-file'), 'old state')
    const detected = await adapter.detect(account)
    assert.ok(detected.identity)
    const candidate = { ...account, ...detected, identity: detected.identity }
    const ready = await adapter.prepare(partial({
      candidate,
      existing: { ...candidate, source: previous },
      threadIds: [sid],
    }))
    assert.equal(ready.source, account.source)
    assert.equal(
      await readFile(join(cli(account.source), 'conversations', sid + '.db'), 'utf8'),
      'native conversation',
    )
    await assert.rejects(readFile(join(cli(account.source), 'unrelated-private-file')), {
      code: 'ENOENT',
    })
  },
)

test(
  'discovery checks the live ACP subscription before marking a managed account ready',
  mac,
  async (t) => {
    const { account, state } = await setup(t)
    await state({ acpPlan: 'Free' })
    const found = await adapter.detect(account)
    assert.notEqual(found.status, 'ready')
    assert.match(found.reason!, /订阅/)
  },
)

test('simultaneous native runs stay in their independently bound account homes', mac, async (t) => {
  const [a, b] = await Promise.all([setup(t), setup(t)])
  await b.state({ email: 'Second@example.com', plan: 'Google AI Ultra' })
  const [first, second] = await Promise.all([adapter.detect(a.account), adapter.detect(b.account)])
  const results = await Promise.all(
    ([
      [a, first],
      [b, second],
    ] as const).map(async ([native, found]) => {
      assert.ok(found.identity)
      const identity: string[] = []
      await adapter.run(partial({
        account: { ...native.account, ...found, identity: found.identity },
        cwd: native.cwd,
        prompt: found.email,
        emit: (e) => {
          if (e.type === 'identity') identity.push(e.value)
        },
        approve: () => false,
      }))
      return [identity, JSON.parse((await native.seen()).split('\n')[0]!).params.prompt[0].text]
    }),
  )
  assert.deepEqual(results, [
    [['member@example.com'], 'member@example.com'],
    [['second@example.com'], 'second@example.com'],
  ])
})

test(
  'managed profiles configured for API billing cannot inherit a historical subscription identity',
  mac,
  async (t) => {
    const { account } = await setup(t)
    const settings = join(account.source, '.gemini', 'antigravity-cli')
    await mkdir(settings, { recursive: true })
    await writeFile(
      join(settings, 'settings.json'),
      JSON.stringify({ auth: { type: 'gemini-api-key' }, modelProvider: 'gemini' }),
    )
    const found = await adapter.detect(account)
    assert.notEqual(found.status, 'ready')
    assert.match(found.reason!, /Google.*订阅|OAuth/)
  },
)

test('Google OAuth returns to agy on localhost and a verified grant resumes without another browser', mac, async (t) => {
  const { account, state } = await setup(t)
  let opened = 0
  const openUrl = async (raw: string) => {
    const url = new URL(raw)
    assert.equal(url.origin, 'https://accounts.google.com')
    assert.equal(url.searchParams.get('redirect_uri'), 'http://localhost:24680/auth/callback')
    opened++
  }
  await state({ failGrant: true })
  await assert.rejects(adapter.login({ ...account, openUrl }), /登录/)
  assert.equal(await adapter.hasStagedLogin(account), false)
  await state()
  await adapter.login({ ...account, openUrl })
  assert.equal(opened, 1)
  assert.equal(await adapter.hasStagedLogin(account), true)
  await adapter.login({ ...account, openUrl })
  assert.equal(opened, 1)
})

test('a foreign browser destination or callback fails before forwarding the login request', mac, async (t) => {
  const { account, state } = await setup(t)
  const openUrl = () => assert.fail('unexpected browser launch')
  for (const authUrl of [
    'https://elsewhere.invalid/oauth',
    'https://accounts.google.com/o/oauth2/auth?response_type=code&state=fixture&code_challenge=fixture&code_challenge_method=S256&redirect_uri=https://elsewhere.invalid/auth/callback',
  ]) {
    await state({ authUrl })
    await assert.rejects(adapter.login({ ...account, openUrl }), /登录地址及本机回调/)
    assert.equal(await adapter.hasStagedLogin(account), false)
  }
})

test('cancelling one pending Google browser grant leaves another agy login intact', mac, async (t) => {
  const [first, second] = await Promise.all([setup(t), setup(t)])
  const controller = new AbortController()
  await first.state({ holdGrant: true })
  let ready: () => void
  const waiting = new Promise<void>((resolve) => { ready = resolve })
  const cancelled = assert.rejects(adapter.login({
    ...first.account,
    signal: controller.signal,
    openUrl: async () => ready(),
  }), /停止/)
  await waiting
  await adapter.login({ ...second.account, openUrl: async () => controller.abort() })
  await cancelled
  assert.equal(await adapter.hasStagedLogin(first.account), false)
  assert.equal(await adapter.hasStagedLogin(second.account), true)
})

test(
  'ACP applies and confirms plan with native context, image input and weekly-only model quota',
  mac,
  async (t) => {
    const { account, cwd, seen } = await setup(t)
    Object.assign(account, await adapter.detect(account))
    const events: AgentEvent[] = [],
      image = join(cwd, 'x.png')
    const attachment = { path: image, size: 8, mimeType: 'image/png' }
    await writeFile(image, 'snapshot')
    await adapter.run(partial({
      account,
      cwd,
      bot: { model: 'gemini-pro' },
      permission: 'plan',
      prompt: 'snapshot',
      attachments: [attachment],
      emit: (e) => void events.push(e),
      approve: () => false,
    }))
    const sent = JSON.parse((await seen()).split('\n')[0]!)
    assert.equal(sent.mode, 'plan')
    assert.deepEqual(sent.params.prompt[1], {
      type: 'image',
      mimeType: 'image/png',
      data: Buffer.from('snapshot').toString('base64'),
    })
    assert.deepEqual(events.find((e) => e.type === 'context')?.value, {
      used: 701,
      limit: 65000,
      model: 'gemini-pro',
    })
    assert.deepEqual((await adapter.quota(partial({ account, model: 'gemini-pro' })))!.windows, [
      { minutes: 10080, remainingPercent: 80 },
    ])
    assert.deepEqual((await adapter.quota(partial({ account, model: 'gemini-flash' })))!.windows, [
      { minutes: 300, remainingPercent: 40 },
    ])
    await assert.rejects(adapter.run(partial({ account, cwd, permission: 'invalid' })), /权限/)
  },
)

test('ACP titles use scoped session info notifications or negotiated session metadata', mac, async t => {
  const { account, cwd, state } = await setup(t)
  Object.assign(account, await adapter.detect(account))
  for (const field of ['eventTitle', 'listTitle']) {
    await state({ [field]: '核对子目录' })
    const titles: string[] = []
    await adapter.run(partial({ account, cwd, bot: {}, prompt: 'request', titleRequest: () => !titles.length && 'request',
      emit: e => { if (e.type === 'title') titles.push(e.value) }, approve: () => false }))
    assert.deepEqual(titles, ['核对子目录'])
  }
})

test('ACP drains batched dispatch updates before the prompt consumer continues', mac, async t => {
  const { account, cwd, state } = await setup(t)
  await state({
    modes: ['default', 'plan', 'accept-edits', 'auto'],
    recordModeChanges: true,
    batchPromptResult: true,
    promptUpdates: [
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Dispatched' } },
      { sessionUpdate: 'tool_call', toolCallId: 'call_batched', name: 'invoke_subagent', status: 'completed' },
    ],
  })
  const profile = await privateProfile(account.bin, account.source)
  const observed: string[] = []
  let rpc: import('../desktop/adapters/acp-types.mts').AcpRequest
  await withAcp(profile, undefined, async ({ params }) => {
    assert.ok(params?.update)
    if ('name' in params.update && params.update.name === 'invoke_subagent') {
      const { sessions } = await rpc('session/list', { cwd }, 1200)
      assert.ok(sessions?.some(session => session.sessionId === params.sessionId))
    }
    observed.push(params.update.sessionUpdate)
  }, async (request, _capabilities, drainEvents) => {
    rpc = request
    const { sessionId } = await request('session/new', { cwd, mcpServers: [] })
    const result = await request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'Fixture' }] })
    assert.equal(result.stopReason, 'end_turn')
    await drainEvents()
    assert.deepEqual(observed, ['agent_message_chunk', 'tool_call'])
  })
})

test('ACP reports a current subagent dispatch and its prompt without assuming child completion', mac, async t => {
  const { account, cwd, state } = await setup(t)
  Object.assign(account, await adapter.detect(account))
  const dispatch = { sessionUpdate: 'tool_call', toolCallId: 'call_8112314', name: 'invoke_subagent',
    title: 'Run invoke_subagent', kind: 'other', status: 'in_progress',
    args: { TypeName: 'self', Role: 'Documentation review', Prompt: '核对文档。 access_token=private-value' },
    rawInput: { Prompt: 'raw-input-marker' } }
  const oldChild = '4cddec86-07af-4575-a10d-9342be6b8794'
  const directory = join(account.source, '.gemini', 'antigravity-cli')
  const logs = join(directory, 'brain', oldChild, '.system_generated', 'logs')
  await mkdir(logs, { recursive: true })
  const index = new DatabaseSync(join(directory, 'conversation_summaries.db'))
  try {
    index.exec(`CREATE TABLE conversation_summaries(conversation_id TEXT,parent_conversation_id TEXT,status TEXT,
      not_fully_idle INTEGER,killed INTEGER)`)
    index.prepare("INSERT INTO conversation_summaries VALUES(?,?,'CASCADE_RUN_STATUS_IDLE',0,0)").run(oldChild, sid)
  } finally { index.close() }
  await writeFile(join(logs, 'transcript.jsonl'), [
    { type: 'SYSTEM_MESSAGE', source: 'SYSTEM', step_index: 0, content: dispatch.args.Prompt },
    { type: 'PLANNER_RESPONSE', source: 'MODEL', step_index: 1, status: 'DONE', content: 'old-child-report' },
  ].map(step => JSON.stringify(step)).join('\n'))
  await state({ promptUpdates: [
    { ...dispatch, sessionId: 'foreign', toolCallId: 'call_999999', args: { Prompt: 'foreign-marker' } },
    { ...dispatch, toolCallId: 'call_1234', name: 'other_tool', title: 'Native tool unaffected' },
    { sessionUpdate: 'tool_call_update', toolCallId: 'call_999999', name: 'invoke_subagent', status: 'completed' },
    dispatch,
    dispatch,
    { ...dispatch, sessionUpdate: 'tool_call_update', sessionId: 'foreign', status: 'failed' },
    { ...dispatch, sessionUpdate: 'tool_call_update', status: 'completed', rawOutput: 'raw-output-marker' },
    { ...dispatch, toolCallId: 'call_8112315', args: { TypeName: 'unavailable' } },
    { sessionUpdate: 'tool_call_update', toolCallId: 'call_8112315', status: 'failed' },
  ] })
  const events: AgentEvent[] = []
  await assert.rejects(
    adapter.run(partial({ account, cwd, threadId: sid, bot: { model: 'gemini-flash', effort: 'low' },
      prompt: 'parent prompt', emit: e => void events.push(e), approve: () => false })),
    /已收到 0\/1 份报告/,
  )
  const activity = events.filter(e => e.type === 'tool').filter(e => e.agent)
  assert.deepEqual(activity.map(e => e.agent!.status), ['pendingInit', 'dispatched', 'pendingInit', 'errored'])
  const agent = activity[0]!.agent!
  assert.equal(agent.name, 'Documentation review')
  assert.equal(activity[1]!.agent!.id, agent.id)
  assert.notEqual(activity[3]!.agent!.id, agent.id)
  assert.equal(activity[3]!.agent!.id, activity[2]!.agent!.id)
  const entries = events.filter(e => e.type === 'agentTranscript')
  assert.ok(events.indexOf(activity[0]!) < events.indexOf(entries[0]!))
  assert.ok(entries.every(e => e.agent.id === agent.id))
  assert.deepEqual(entries.flatMap(e => e.entries).filter(e => e.role !== 'activity').map(({ role, text }) => ({ role, text })),
    [{ role: 'user', text: '核对文档。 access_token=[已隐藏]' }])
  assert.ok(events.some(e => e.type === 'tool' && e.value === 'Native tool unaffected' && !e.agent))
  assert.deepEqual(events.filter(e => e.type === 'text').map(e => e.value), ['reply'])
  assert.doesNotMatch(JSON.stringify(entries), /private-value|foreign-marker|raw-(?:input|output)-marker/)
})

test('ACP keeps an idle-indexed child connected until the web search report wakes its parent', mac, async t => {
  const { account, cwd, state } = await setup(t)
  Object.assign(account, await adapter.detect(account))
  const currentTime = performance.now.bind(performance)
  let simulatedTime = 0
  t.mock.method(performance, 'now', () => currentTime() + simulatedTime)
  const directory = join(account.source, '.gemini', 'antigravity-cli')
  const child = '6aaaa0df-093f-4dac-9610-cad07c3eb145'
  const logs = join(directory, 'brain', child, '.system_generated', 'logs')
  await mkdir(logs, { recursive: true })
  const childPrompt = 'Collect the synthetic fixture results'
  const transcript = join(logs, 'transcript.jsonl')
  const writeSteps = (...steps: object[]) => writeFile(transcript, [
    { type: 'SYSTEM_MESSAGE', source: 'SYSTEM', content: childPrompt },
    ...steps,
  ].map((step, step_index) => JSON.stringify({ status: 'DONE', step_index, ...step })).join('\n'))
  const nativeFile = join(directory, 'conversation_summaries.db')
  await state({ promptUpdates: [
    { sessionUpdate: 'tool_call', toolCallId: 'call_178', name: 'invoke_subagent', status: 'completed',
      args: { Role: 'Reader', Prompt: childPrompt } },
  ], backgroundResult: { sessionId: sid, text: 'parent combined result', delay: 13_000 } })
  const events: AgentEvent[] = []
  let archive: Promise<void> | undefined
  const run = adapter.run(partial({ account, cwd, threadId: sid, bot: { model: 'gemini-flash', effort: 'low' },
    prompt: 'parent prompt', approve: () => false, emit(event) {
      events.push(event)
      if (archive || event.type !== 'tool' || event.agent?.status !== 'dispatched') return
      archive = (async () => {
        await new Promise(resolve => setTimeout(resolve, 650))
        const index = new DatabaseSync(nativeFile)
        try {
          index.exec(`CREATE TABLE conversation_summaries(conversation_id TEXT,parent_conversation_id TEXT,status TEXT,
            not_fully_idle INTEGER,killed INTEGER)`)
          index.prepare("INSERT INTO conversation_summaries VALUES(?,?,'CASCADE_RUN_STATUS_IDLE',0,0)").run(child, sid)
          index.prepare("INSERT INTO conversation_summaries VALUES(?,NULL,'CASCADE_RUN_STATUS_IDLE',0,0)").run(sid)
          const search = { type: 'PLANNER_RESPONSE', source: 'MODEL', tool_calls: [
            { name: 'search_web' }, { name: 'search_web' },
          ] }
          const result = { type: 'GENERIC', source: 'MODEL', content: 'Search result' }
          await writeSteps(search)
          await new Promise(resolve => setTimeout(resolve, 3500))
          simulatedTime = 570_000
          await new Promise(resolve => setTimeout(resolve, 3000))
          await writeSteps(search, result)
          await new Promise(resolve => setTimeout(resolve, 3000))
          // Exceed ten minutes in total, but only after the search result landed.
          simulatedTime = 630_000
          await new Promise(resolve => setTimeout(resolve, 2300))
          await writeSteps(search, result, result,
            { type: 'PLANNER_RESPONSE', source: 'MODEL', tool_calls: [
              { name: 'send_message', args: { Recipient: JSON.stringify(sid), Message: '"Relevant source found"' } },
            ] }, { type: 'GENERIC', source: 'MODEL', content: `Message sent to "${sid}".` })
          index.prepare("UPDATE conversation_summaries SET status='CASCADE_RUN_STATUS_RUNNING',not_fully_idle=1 WHERE conversation_id=?").run(sid)
          await new Promise(resolve => setTimeout(resolve, 2100))
          index.exec("UPDATE conversation_summaries SET status='CASCADE_RUN_STATUS_IDLE',not_fully_idle=0")
        } finally { index.close() }
      })()
    } }))
  try {
    await run
    assert.deepEqual(events.filter(event => event.type === 'text').map(event => event.value), ['reply', 'parent combined result'])
    assert.ok(events.some(event => event.type === 'tool' && event.agent?.status === 'completed' && event.agent.nativeThreadId === child))
    assert.ok(events.some(event => event.type === 'agentTranscript' &&
      event.entries.some(entry => entry.role === 'assistant' && entry.text === 'Relevant source found')))
  } finally { await archive }
})

test('ACP detects a child subagent stuck in CORTEX_STEP_STATUS_WAITING and wakes the parent to recover', mac, async t => {
  const { account, cwd, state, seen } = await setup(t)
  Object.assign(account, await adapter.detect(account))
  const directory = join(account.source, '.gemini', 'antigravity-cli')
  const blockedChild = '30c5d45d-87d9-4a85-9f51-10bcc138787b'
  const okChild = '342c8c58-7e79-4e94-a030-e0be2196ef97'
  const blockedPrompt = '检索真实面经与面试轮次'
  const okPrompt = '调研核心业务与技术栈'

  await mkdir(join(directory, 'conversations'), { recursive: true })
  for (const id of [blockedChild, okChild]) {
    await mkdir(join(directory, 'brain', id, '.system_generated', 'logs'), { recursive: true })
  }

  await state({
    modes: ['default', 'plan', 'accept-edits', 'auto'],
    recordModeChanges: true,
    batchPromptResult: true,
    recoveryReply: '主会话已终止挂起的子智能体并完成完整面试题库汇总。',
    promptUpdates: [
      {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '已派发 2 个并行子 Agent。' },
      },
      {
        sessionUpdate: 'tool_call',
        toolCallId: 'call_blocked',
        name: 'invoke_subagent',
        status: 'completed',
        args: { Role: '面经检索Agent', Prompt: blockedPrompt },
      },
      {
        sessionUpdate: 'tool_call',
        toolCallId: 'call_ok',
        name: 'invoke_subagent',
        status: 'completed',
        args: { Role: '技术栈调研Agent', Prompt: okPrompt },
      },
    ],
  })

  const events: AgentEvent[] = []
  let archive: Promise<void> | undefined
  const run = adapter.run(partial({
    account,
    cwd,
    threadId: sid,
    bot: { model: 'gemini-flash', effort: 'low' },
    prompt: '生成面经题库',
    approve: () => false,
    emit(event) {
      events.push(event)
      if (archive || event.type !== 'tool' || event.agent?.id !== `agy:${sid}:call_ok` || event.agent?.status !== 'dispatched') return
      archive = (async () => {
        await new Promise(resolve => setTimeout(resolve, 350))
        const index = new DatabaseSync(join(directory, 'conversation_summaries.db'))
        try {
          index.exec(`CREATE TABLE conversation_summaries(conversation_id TEXT,parent_conversation_id TEXT,status TEXT,
            not_fully_idle INTEGER,killed INTEGER)`)
          index.prepare("INSERT INTO conversation_summaries VALUES(?,?,'CASCADE_RUN_STATUS_IDLE',0,0)").run(blockedChild, sid)
          index.prepare("INSERT INTO conversation_summaries VALUES(?,?,'CASCADE_RUN_STATUS_IDLE',0,0)").run(okChild, sid)
          index.prepare("INSERT INTO conversation_summaries VALUES(?,NULL,'CASCADE_RUN_STATUS_IDLE',0,0)").run(sid)
        } finally { index.close() }

        // Blocked child called search_web then run_command, which entered CORTEX_STEP_STATUS_WAITING (status=9)
        await writeFile(join(directory, 'brain', blockedChild, '.system_generated', 'logs', 'transcript.jsonl'), [
          { step_index: 0, type: 'SYSTEM_MESSAGE', source: 'SYSTEM', status: 'DONE', content: blockedPrompt },
          { step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', tool_calls: [{ name: 'search_web' }] },
          { step_index: 2, type: 'GENERIC', source: 'MODEL', status: 'DONE', content: 'search summary' },
          { step_index: 3, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', tool_calls: [{ name: 'run_command', args: { CommandLine: '"mkdir -p agents/cpp && clang++ solution.cpp"' } }] },
        ].map(s => JSON.stringify(s)).join('\n'))
        const blockedDb = new DatabaseSync(join(directory, 'conversations', blockedChild + '.db'))
        try {
          blockedDb.exec('CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER)')
          blockedDb.prepare('INSERT INTO steps VALUES(3, 15, 3), (4, 132, 9)').run()
        } finally { blockedDb.close() }

        // OK child completed and sent report to parent
        await writeFile(join(directory, 'brain', okChild, '.system_generated', 'logs', 'transcript.jsonl'), [
          { step_index: 0, type: 'SYSTEM_MESSAGE', source: 'SYSTEM', status: 'DONE', content: okPrompt },
          {
            step_index: 1,
            type: 'PLANNER_RESPONSE',
            source: 'MODEL',
            status: 'DONE',
            tool_calls: [{ name: 'send_message', args: { Recipient: JSON.stringify(sid), Message: '"技术栈报告已送达"' } }],
          },
          { step_index: 2, type: 'GENERIC', source: 'MODEL', status: 'DONE', content: `Message sent to "${sid}".` },
        ].map(s => JSON.stringify(s)).join('\n'))
        const okDb = new DatabaseSync(join(directory, 'conversations', okChild + '.db'))
        try {
          okDb.exec('CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER)')
          okDb.prepare('INSERT INTO steps VALUES(2, 132, 3)').run()
        } finally { okDb.close() }
      })()
    },
  }))

  try {
    await run
    const texts = events.filter(e => e.type === 'text')
    assert.deepEqual(texts.map(e => e.value), [
      '已派发 2 个并行子 Agent。',
      '主会话已终止挂起的子智能体并完成完整面试题库汇总。',
    ])
    assert.notEqual(texts[0]!.itemId, texts[1]!.itemId)
    assert.ok(events.some(e => e.type === 'tool' && e.agent?.nativeThreadId === blockedChild && e.agent?.status === 'interrupted'))
    assert.ok(events.some(e => e.type === 'tool' && e.agent?.nativeThreadId === okChild && e.agent?.status === 'completed'))
    assert.ok(events.some(e => e.type === 'agentTranscript' &&
      e.entries.some(entry => entry.role === 'activity' && entry.text.includes('等待权限确认 · 运行命令'))))
    const recordedCalls = (await seen()).trim().split('\n').map(line => JSON.parse(line))
    const recoveryCall = recordedCalls.find(c => c.recovery)
    assert.ok(recoveryCall)
    assert.match(recoveryCall.params.prompt[0].text, new RegExp(blockedChild))
    assert.match(recoveryCall.params.prompt[0].text, /manage_subagents/)
  } finally {
    await archive
  }
})

for (const [permission, restored] of [['default','default'], ['native','accept-edits']])
test(`ACP restores the prior ${restored} mode after approving a blocked child in ${permission}`, mac, async t => {
  const { account, cwd, state, seen } = await setup(t)
  Object.assign(account, await adapter.detect(account))
  const directory = join(account.source, '.gemini', 'antigravity-cli')
  const blockedChild = 'bc65f2eb-906b-4f6d-9884-25441e01586c'
  const blockedPrompt = '写出整数划分最优雅 C++ 解法并编译运行验证 n=1..8'

  await mkdir(join(directory, 'conversations'), { recursive: true })
  await mkdir(join(directory, 'brain', blockedChild, '.system_generated', 'logs'), { recursive: true })

  await state({
    modes: ['default', 'plan', 'accept-edits', 'auto'],
    recordModeChanges: true,
    batchPromptResult: true,
    recoveryReply: '已在授权后完成全部编译验证并汇总最优雅解。',
    promptUpdates: [
      {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '已派出子智能体并行求解。' },
      },
      {
        sessionUpdate: 'tool_call',
        toolCallId: 'call_cpp',
        name: 'invoke_subagent',
        status: 'completed',
        args: { Role: 'C++ Backtracking Solver', Prompt: blockedPrompt },
      },
    ],
  })

  const approvals: { title: string; detail: string; }[] = []
  const events: AgentEvent[] = []
  let archive: Promise<void> | undefined
  const run = adapter.run(partial({
    account,
    cwd,
    threadId: sid,
    permission,
    bot: { model: 'gemini-flash', effort: 'low' },
    prompt: '派发多agent生成该题目最优雅解',
    approve: async (req) => {
      approvals.push(req)
      return true
    },
    emit(event) {
      events.push(event)
      if (archive || event.type !== 'tool' || event.agent?.id !== `agy:${sid}:call_cpp` || event.agent?.status !== 'dispatched') return
      archive = (async () => {
        await new Promise(resolve => setTimeout(resolve, 250))
        const index = new DatabaseSync(join(directory, 'conversation_summaries.db'))
        try {
          index.exec(`CREATE TABLE conversation_summaries(conversation_id TEXT,parent_conversation_id TEXT,status TEXT,
            not_fully_idle INTEGER,killed INTEGER)`)
          index.prepare("INSERT INTO conversation_summaries VALUES(?,?,'CASCADE_RUN_STATUS_IDLE',0,0)").run(blockedChild, sid)
          index.prepare("INSERT INTO conversation_summaries VALUES(?,NULL,'CASCADE_RUN_STATUS_IDLE',0,0)").run(sid)
        } finally { index.close() }

        await writeFile(join(directory, 'brain', blockedChild, '.system_generated', 'logs', 'transcript.jsonl'), [
          { step_index: 0, type: 'SYSTEM_MESSAGE', source: 'SYSTEM', status: 'DONE', content: blockedPrompt },
          {
            step_index: 1,
            type: 'PLANNER_RESPONSE',
            source: 'MODEL',
            status: 'DONE',
            tool_calls: [{ name: 'run_command', args: { CommandLine: '"mkdir -p agents/cpp && clang++ -std=c++17 -O2 -o sol solution.cpp"' } }],
          },
        ].map(s => JSON.stringify(s)).join('\n'))
        const blockedDb = new DatabaseSync(join(directory, 'conversations', blockedChild + '.db'))
        try {
          blockedDb.exec('CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER)')
          blockedDb.prepare('INSERT INTO steps VALUES(1, 15, 3), (2, 132, 9)').run()
        } finally { blockedDb.close() }
      })()
    },
  }))

  try {
    await run
    assert.equal(approvals.length, 1)
    assert.equal(approvals[0]!.title, 'Antigravity 子智能体工具授权')
    assert.match(approvals[0]!.detail, /C\+\+ Backtracking Solver · 运行命令/)
    assert.match(approvals[0]!.detail, /clang\+\+ -std=c\+\+17/)

    const recordedCalls = (await seen()).trim().split('\n').map(line => JSON.parse(line))
    const modeCalls = recordedCalls
      .filter(c => c.method === 'session/set_config_option' && c.params?.configId === 'mode')
      .map(c => c.params.value)
    assert.deepEqual(modeCalls.slice(-2), ['auto', restored])

    const recoveryCall = recordedCalls.find(c => c.recovery)
    assert.ok(recoveryCall)
    assert.match(recoveryCall.params.prompt[0].text, /允许本次操作/)
    assert.deepEqual(events.filter(e => e.type === 'text').map(e => e.value), [
      '已派出子智能体并行求解。',
      '已在授权后完成全部编译验证并汇总最优雅解。',
    ])
  } finally {
    await archive
  }
})

test('permission modes enforce distinct behavior, upgrade legacy strict settings, and contain workspace-auto writes via Seatbelt', mac, async t => {
  const { account, cwd, state, seen } = await setup(t)
  Object.assign(account, await adapter.detect(account))

  // Write legacy "toolPermission": "strict" into settings.json and verify it upgrades to "request-review"
  const settingsDir = join(account.source, '.gemini', 'antigravity-cli')
  const settingsFile = join(settingsDir, 'settings.json')
  await mkdir(settingsDir, { recursive: true })
  await writeFile(
    settingsFile,
    JSON.stringify({ auth: { type: 'oauth-personal' }, toolPermission: 'strict' }),
    { mode: 0o600 },
  )

  const homeOutsideTarget = join(
    process.env.HOME!,
    `.boteam-seatbelt-probe-${Date.now()}-${Math.random().toString(36).slice(2)}.tmp`,
  )
  t.after(() => rm(homeOutsideTarget, { force: true }))
  const workspaceInsideTarget = join(cwd, 'inside-workspace.txt')

  // 1) edits mode: auto-approves workspace edit without calling approve(), upgrades strict -> request-review
  await state({
    modes: ['default', 'plan', 'accept-edits', 'auto'],
    recordAcpArgs: true,
    toolCall: {
      title: 'Write solution.py',
      kind: 'edit',
      locations: [{ path: workspaceInsideTarget }],
    },
  })
  let approveCalls = 0
  const editEvents: AgentEvent[] = []
  await adapter.run(partial({
    account,
    cwd,
    permission: 'edits',
    prompt: 'apply edit',
    emit: (e) => void editEvents.push(e),
    approve: async () => {
      approveCalls++
      return false
    },
  }))
  assert.equal(approveCalls, 0)
  const upgradedSettings = JSON.parse(await readFile(settingsFile, 'utf8'))
  assert.equal(upgradedSettings.toolPermission, 'request-review')
  assert.ok(
    editEvents.some((e) => e.type === 'tool' && e.kind === 'meta' && e.value.includes('自动接受编辑')),
  )

  // 2) edits mode: still prompts approve() on execute command
  await state({
    modes: ['default', 'plan', 'accept-edits', 'auto'],
    toolCall: {
      title: 'python3 solution.py',
      kind: 'execute',
      locations: [{ path: cwd }],
    },
  })
  await adapter.run(partial({
    account,
    cwd,
    permission: 'edits',
    prompt: 'run script',
    emit: () => {},
    approve: async () => {
      approveCalls++
      return false
    },
  }))
  assert.equal(approveCalls, 1)

  // 3) workspace-auto mode: passes --add-dir + --dangerously-skip-permissions inside Seatbelt workspaceWriteRoot
  await rm(join(account.source, 'seen'), { force: true })
  await state({
    modes: ['default', 'plan', 'accept-edits', 'auto'],
    recordAcpArgs: true,
    sandboxProbe: {
      insideWorkspace: workspaceInsideTarget,
      outsideInUserHome: homeOutsideTarget,
    },
    toolCall: {
      title: 'python3 solution.py',
      kind: 'execute',
      locations: [{ path: workspaceInsideTarget }],
    },
  })
  approveCalls = 0
  const autoEvents: AgentEvent[] = []
  await adapter.run(partial({
    account,
    cwd,
    permission: 'workspace-auto',
    prompt: 'auto execute in workspace',
    emit: (e) => void autoEvents.push(e),
    approve: async () => {
      approveCalls++
      return false
    },
  }))
  assert.equal(approveCalls, 0)
  assert.ok(
    autoEvents.some((e) => e.type === 'tool' && e.kind === 'meta' && e.value.includes('工作区自动执行')),
  )
  const autoRecords = (await seen()).trim().split('\n').map((line) => JSON.parse(line))
  const promptRecord = autoRecords.find((r) => r.method === 'session/prompt')
  assert.ok(promptRecord.acpArgs.includes('--add-dir'))
  assert.ok(promptRecord.acpArgs.includes('--dangerously-skip-permissions'))
  const probeRecord = autoRecords.find((r) => r.sandboxProbe)
  assert.equal(probeRecord.sandboxProbe.insideWorkspace, 'written')
  assert.equal(probeRecord.sandboxProbe.outsideInUserHome, 'EPERM')
  const outcomeRecord = autoRecords.find((r) => r.outcome)
  assert.deepEqual(outcomeRecord.outcome, { outcome: 'selected', optionId: 'one' })
})


test('Antigravity discovery, quota, composer, and delegated permission keep the native configuration', mac, async t => {
  const { account, cwd, state, seen } = await setup(t)
  const dir = join(account.source, '.gemini', 'antigravity-cli')
  await mkdir(dir, { recursive: true })
  const file = join(dir, 'settings.json')
  const contents = JSON.stringify({ auth: { type:'oauth-personal' }, toolPermission:'strict' }, null, 2)
  await writeFile(file, contents)
  await state({ initialSession:{model:'gemini-pro', effort:'high', mode:'accept-edits'},
    recordModeChanges:true, recordAcpArgs:true, commands:[] })
  Object.assign(account, await adapter.detect(account))
  assert.equal(account.status, 'ready')
  const scope = { account, cwd, permission:'native' }
  for (const read of [adapter.options, adapter.composerActions, adapter.quota]) {
    await read(partial(scope))
    assert.equal(await readFile(file, 'utf8'), contents, read.name)
  }
  let approvals = 0
  await adapter.run(partial({ ...scope, prompt:'preserve native mode', emit() {}, approve() { approvals++; return false } }))
  assert.equal(approvals, 1)
  const records = (await seen()).trim().split('\n').map(line => JSON.parse(line))
  assert.equal(records.some(r => r.method === 'session/set_config_option' && r.params.configId === 'mode'), false)
  const turn = records.find(r => r.method === 'session/prompt')
  assert.equal(turn.mode, 'accept-edits')
  assert.equal(turn.acpArgs.includes('--dangerously-skip-permissions'), false)
  assert.equal(await readFile(file, 'utf8'), contents)
})

test('Antigravity full passes the native permission flag and resolves approvals without changing profile settings', mac, async t => {
  const { account, cwd, state, seen } = await setup(t)
  const dir = join(account.source, '.gemini', 'antigravity-cli')
  await mkdir(dir, {recursive:true})
  const file = join(dir, 'settings.json')
  const contents = JSON.stringify({ auth:{type:'oauth-personal'}, toolPermission:'strict' })
  await writeFile(file, contents)
  Object.assign(account, await adapter.detect(account))
  await state({recordAcpArgs:true})
  await adapter.run(partial({account,cwd,permission:'full',prompt:'full access',emit() {},approve:() => assert.fail('unexpected approval request')}))
  const records = (await seen()).trim().split('\n').map(line => JSON.parse(line))
  assert.ok(records.find(r => r.method === 'session/prompt').acpArgs.includes('--dangerously-skip-permissions'))
  assert.deepEqual(records.find(r => r.outcome).outcome, {outcome:'selected', optionId:'one'})
  assert.equal(await readFile(file, 'utf8'), contents)
})

test('Antigravity supplies the group review MCP on new and resumed writer sessions', mac, async t => {
  const { account, cwd, state, seen } = await setup(t)
  Object.assign(account, await adapter.detect(account))
  await state({traceReview:true})
  for (const threadId of [undefined, sid]) {
    const events: AgentEvent[] = [], calls: { args: Assignment; callId: string; }[] = []
    await adapter.run(partial({account, cwd, threadId, prompt:'request review', emit:e => void events.push(e),
      reviewDelegation:{members:[{id:'reviewer',name:'Codex'}], request(args, callId) {
        calls.push({args,callId})
        return {delegationId:'d-1',status:'queued'}
      }},
    }))
    assert.deepEqual(calls.map(call => call.args), [{botId:'reviewer',task:'Read pending file'}])
    assert.match(events.find(e => e.type === 'text')!.value, /d-1/)
  }
  const sessions = (await seen()).trim().split('\n').map(line => JSON.parse(line))
    .filter(r => r.review === 'http' && r.name === 'boteam' && r.worker)
  assert.deepEqual(sessions.map(s => s.method), ['session/new','session/resume'])
})

test('Antigravity scopes the Worker MCP to a single authenticated ACP prompt',mac,async t=>{
  const {account,cwd,state,seen}=await setup(t)
  Object.assign(account,await adapter.detect(account))
  const events: AgentEvent[]=[]
  await state({traceReview:true,reviewTool:'worker_report',reviewArguments:{body:'result'},probeEarlyDispatch:true})
  let received=0
  await adapter.run(partial({account,cwd,prompt:'work',workerTools:[{definition:{name:'worker_report'},
    call(input:Record<string,unknown>) {
      assert.equal(input.body,'result')
      received++
      return {accepted:true}
    }}],emit:e=>void events.push(e)}))
  assert.equal(received,1)
  assert.ok(events.some(e=>e.type==='text' && e.value.includes('accepted')))
  assert.ok((await seen()).trim().split('\n').map(line=>JSON.parse(line)).some(e=>e.dispatchBeforePromptDenied))
})

test('Antigravity runs Bot-owned MCP servers only on the configured ACP session',mac,async t=>{
  const {account,cwd,state,seen}=await setup(t)
  Object.assign(account,await adapter.detect(account))
  const ownServers=[{name:'notes',command:'fixture-notes',args:['spaces preserved']},{name:'docs',url:'http://127.0.0.1:5280/mcp'}]
  await state({traceOwnTools:true})
  const scope={account,cwd,prompt:'hello',emit(){},approve:()=>false}
  await adapter.run(partial({...scope,ownServers}))
  await adapter.run(partial(scope))
  const received=(await seen()).trim().split('\n').map(line => JSON.parse(line)).filter(record=>record.servers)
  assert.deepEqual(received.map(record=>record.servers),[
    [{...ownServers[0],env:[]},{...ownServers[1],type:'http',headers:[]}],[],
  ])
})

test('Antigravity forwards a parallel dispatch through the originating ACP session', mac, async t => {
  const { account, cwd, state, seen } = await setup(t)
  Object.assign(account, await adapter.detect(account))
  const assignments = [{botId:'worker-1', task:'write the parser'}, {botId:'worker-2', task:'write the examples'}]
  await state({traceReview:true, reviewArguments:{assignments}, probeEarlyDispatch:true})
  const batches: { input: Assignment[]; callId: string; }[] = [], events: AgentEvent[] = []
  await adapter.run(partial({account, cwd, prompt:'assign two tasks', emit:e => void events.push(e),
    reviewDelegation:{members:assignments.map(({botId}) => ({id:botId, name:botId, modes:['task']})),
      request() { assert.fail('batch split into single tasks') },
      requestBatch(input, callId) {
        batches.push({input, callId})
        return {delegationId:'batch-acp', status:'queued', count:2}
      }},
  }))
  assert.deepEqual(batches.map(b => b.input), [assignments])
  assert.match(batches[0]!.callId, /^[a-f0-9]{64}$/)
  assert.match(events.find(e => e.type === 'text')!.value, /batch-acp/)
  assert.ok((await seen()).trim().split('\n').map(line => JSON.parse(line)).some(e => e.dispatchBeforePromptDenied))
})

test('Antigravity keeps ordinary chat usable when older ACP omits HTTP MCP support', async t => {
  const {account,cwd,state} = await setup(t)
  Object.assign(account,{provider:'antigravity',managed:false,identity:'native:antigravity'})
  const previous = process.env.HOME
  process.env.HOME = account.source
  t.after(() => { if (previous == null) delete process.env.HOME; else process.env.HOME = previous })
  await state({listTitle:'Test',noHttpMcp:true,batchPromptResult:true,promptUpdates:[
    {sessionUpdate:'agent_message_chunk',content:{type:'text',text:'native reply'}}]})
  const events: AgentEvent[] = [], tool: ReviewDelegation = partial({members:[{id:'worker',name:'Worker',modes:['task']}],request:() => assert.fail('unexpected delegation')})
  await adapter.run(partial({account,cwd,prompt:'hello',reviewDelegation:{...tool,crossChat:true},emit:event => void events.push(event)}))
  assert.ok(events.some(e => e.type === 'text' && e.value === 'native reply'))
  assert.ok(events.some(e => e.type === 'tool' && e.value.includes('派工工具不可用')))
  await assert.rejects(adapter.run(partial({account,cwd,prompt:'hello',reviewDelegation:tool,emit() {}})),/不支持群任务派发工具/)
  const workerTools=[{definition:{name:'worker_plan'},call:()=>assert.fail('unexpected worker')}]
  await assert.rejects(adapter.run(partial({account,cwd,prompt:'hello',workerTools,requireWorkerTools:true,emit() {}})),/Worker/)
})

test('Antigravity system default checks its current login without a new session and accepts a free account', async t => {
  const {account,cwd,state,seen} = await setup(t)
  Object.assign(account,{provider:'antigravity',managed:false,identity:'native:antigravity'})
  const previous = process.env.HOME
  process.env.HOME = account.source
  t.after(() => { if (previous == null) delete process.env.HOME; else process.env.HOME = previous })
  await state({listTitle:'Test',listAuthRequired:true})
  assert.equal(await adapter.inspectNative(account),'signed-out')
  await state({listTitle:'Test',traceSessions:true,plan:'Free',batchPromptResult:true,promptUpdates:[
    {sessionUpdate:'agent_message_chunk',content:{type:'text',text:'native reply'}}]})
  assert.equal(await adapter.inspectNative(account),'signed-in')
  await assert.rejects(seen(),{code:'ENOENT'})
  const events: AgentEvent[] = []
  await adapter.run(partial({account,cwd,prompt:'hello',emit:event => void events.push(event)}))
  assert.ok(events.some(e => e.type === 'identity' && e.key === account.identity))
  assert.ok(events.some(e => e.type === 'text' && e.value === 'native reply'))
})

test('Antigravity rail attestation distinguishes free quota from a paid plan on the signed-in CLI', mac, async t => {
  const {account,state} = await setup(t)
  const previous = process.env.HOME
  process.env.HOME = account.source
  t.after(() => { if (previous == null) delete process.env.HOME; else process.env.HOME = previous })
  const system = {...account, provider:'antigravity',managed:false,identity:'native:antigravity'}
  await state({plan:'Free'})
  await assert.rejects(adapter.subscription(partial({account:system})),/付费/)
  await state({plan:'Google AI Ultra'})
  const result = await adapter.subscription(partial({account:system}))
  assert.deepEqual(result, {key:'google:member@example.com',email:'member@example.com',plan:'ultra'})
})

test('system usage reads the native groups directly, including a slow CLI with no ACP support or writable home', mac, async t => {
  const {account} = await setup(t)
  const previous = process.env.HOME
  process.env.HOME = account.source
  t.after(() => { if (previous == null) delete process.env.HOME; else process.env.HOME = previous })
  const system = {...account, provider:'antigravity',managed:false,identity:'native:antigravity'}
  const groups = [
    {name:'Gemini Models',description:'Models within this group: Gemini Neon, Gemini Carbon',buckets:[
      {window:'weekly',remaining_fraction:0.85}, {window:'5h',remaining_fraction:0.625},
    ]},
    {name:'Claude and GPT models',buckets:[{window:'weekly',remaining_fraction:0.12}]},
    {name:'Expired pool',buckets:[{window:'5h',remaining_fraction:0.1,reset_time:'2020-01-01T00:00:00Z'}]},
  ]
  const report = {status:'SUCCESS',num_turns:0,command:{name:'usage',data:{groups}}}
  await writeFile(account.bin,`#!/bin/sh
set -eu
case "$*" in *'-p /usage') ;; *) exit 1;; esac
if /usr/bin/touch "$HOME/should-not-be-writable" 2>/dev/null; then exit 2; fi
/bin/sleep 7
echo '${JSON.stringify(report)}'
`)
  const controller = new AbortController()
  const [all,gemini] = await Promise.all(['all','gemini'].map(modelFamily =>
    adapter.quota(partial({account:system,modelFamily,signal:controller.signal}))))
  assert.deepEqual(all?.windows.map(w=>[w.group,w.minutes,w.remainingPercent]),[
    ['Gemini Models',300,62.5],['Gemini Models',10080,85],
  ])
  assert.deepEqual(all?.related?.map(r=>r.windows[0]?.group),['Claude and GPT models'])
  assert.deepEqual(gemini?.windows,all?.windows)
  await assert.rejects(realpath(join(account.source,'should-not-be-writable')),{code:'ENOENT'})
})

test('system usage never treats text, a chat turn, or another command as an allowance', mac, async t=>{
  const {account}=await setup(t)
  const system={...account, provider:'antigravity',managed:false,identity:'native:antigravity'}
  const data={groups:[{name:'Gemini Models',buckets:[{window:'weekly',remaining_fraction:0.2}]}]}
  for(const text of ['login required', JSON.stringify({status:'SUCCESS',num_turns:1,command:{name:'usage',data}}),
    JSON.stringify({status:'SUCCESS',num_turns:0,command:{name:'help',data}})]) {
    await writeFile(account.bin,`#!/bin/sh\necho '${text}'\n`)
    assert.equal(await adapter.quota(partial({account:system,modelFamily:'all'})),undefined)
  }
})

test('Antigravity sends manager instructions as a labeled host block before user content on start and resume', mac, async t => {
  const {account, cwd, state, seen} = await setup(t)
  Object.assign(account, await adapter.detect(account))
  const task = {account, cwd, prompt:'user text', emit() {}, approve:() => false, requireWorkerTools:true,
    workerTools:[{definition:{name:'bot_list'}, call:() => ({status:'available'})}]}
  await state({traceReview:true, reviewTool:'bot_list'})
  for (const [threadId, managerInstructions] of [[undefined,'manager start'],[sid,'manager resume']] as const)
    await adapter.run(partial({...task, threadId, managerInstructions}))
  const calls = (await seen()).trim().split('\n').map(line => JSON.parse(line))
  const prompts = calls.filter(r => r.method === 'session/prompt')
  assert.deepEqual(prompts.map(r => r.params.prompt), ['manager start','manager resume'].map(text => [
    {type:'text', text:'[BoTeam 主机指令]\n' + text}, {type:'text', text:task.prompt},
  ]))
  await state({traceSessions:true, traceReview:true, ignoreToolCatalog:true, reviewTool:'bot_list'})
  await assert.rejects(adapter.run(partial({...task, managerInstructions:'must register'})), /工具/)
  const after = (await seen()).trim().split('\n').map(line => JSON.parse(line))
  assert.equal(after.filter(r => r.method === 'session/prompt').length, 2)
})
