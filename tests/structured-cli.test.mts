import { partial } from './fixtures/partial.mts'
import type { AgentEvent } from '../desktop/adapters/types.mts'
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, realpath, rm, writeFile, readFile } from 'node:fs/promises'
import { tmpdir, homedir } from 'node:os'
import { join } from 'node:path'
import { closeChatAcpSessions, closeWorkspaceAcpSessions } from '../desktop/adapters/acp-session-pool.mts'
import { acpClientRequest } from '../desktop/adapters/structured-requests.mts'
import { agentCatalog } from '../shared/agent-catalog.mts'
import { runStructuredCli, structuredCliLaunch, structuredFollowupSuggestion } from '../desktop/adapters/structured-cli.mts'

async function fixture(t: TestContext, provider: string, permission: string, options = {}) {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'boteam-structured-')))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const bin = join(cwd, 'agent')
  const configuration = JSON.stringify(options)
  await writeFile(
    bin,
    `#!/usr/bin/env node
const readline = require('node:readline'), fs = require('node:fs');
const cfg = ${configuration}, pi = process.argv.includes('rpc');
let sessionId = 'se_123', waiting;
const send = value => console.log(JSON.stringify(value));
const notify = (text,id=sessionId) => send({jsonrpc:'2.0',method:'session/update',params:{sessionId:id,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text}}}});
readline.createInterface({input:process.stdin}).on('line', line => {
  const m = JSON.parse(line); fs.appendFileSync(${JSON.stringify(join(cwd, 'calls'))}, JSON.stringify(m)+'\\n');
  const reply = result => pi ? send({id:m.id,type:'response',command:m.type,success:true,data:result}) : send({jsonrpc:'2.0',id:m.id,result});
  switch(m.method || m.type){
    case 'initialize': fs.writeFileSync('pid',String(process.pid));return reply({protocolVersion:1,agentCapabilities:{loadSession:!cfg.noResume}});
    case 'session/new': case 'session/load':
      if(m.method==='session/load') notify('OLD');
      if(cfg.legacy) return reply({sessionId,modes:{currentModeId:'default',availableModes:[{id:'default'},{id:'dont_ask'}]}});
      return reply({sessionId,configOptions:[{id:'approval',category:'mode',currentValue:'default',options:cfg.modes?.map(value=>({value}))}]});
    case 'session/set_mode': return reply({});
    case 'session/set_config_option':return reply({configOptions:[{id:'approval',category:'mode',currentValue:cfg.refuse?'fullAccess':m.params.value}]});
    case 'session/prompt':
      if(cfg.stop) return;
      waiting=m.id;notify('A');notify('wrong','someone-else');
      if(cfg.downgrade) send({jsonrpc:'2.0',method:'session/update',params:{sessionId,update:{sessionUpdate:'current_mode_update',currentModeId:'default'}}});
      if(cfg.textOnly) {notify('B'); return reply({stopReason:'end_turn'});}
      return send({jsonrpc:'2.0',id:'approve',method:'session/request_permission',params:{sessionId,toolCall:{title:'edit main.js'},options:[{kind:'allow_once',optionId:'yes'},{kind:'reject_once',optionId:'no'}]}});
    case 'get_state':return reply({sessionId:'acbed926-5403-4ca8-8553-e9d94ac58f6f',sessionFile:process.cwd()+'/conversation.jsonl',model:{provider:'example',id:'demo'}});
    case 'prompt':if(cfg.commandOnly)return reply({disposition:'handled'});reply({});send({type:'message_update',assistantMessageEvent:{type:'text_delta',delta:'Pi text'}});return send({type:'agent_end',messages:[]});
  }
  if(m.id==='approve'){notify('B');send({jsonrpc:'2.0',id:waiting,result:{stopReason:'end_turn'}});}
});`,
    { mode: 0o700 },
  )
  const events: AgentEvent[] = [],
    approvals: {title: string, detail: string}[] = []
  const task = {
    threadId: undefined as string | undefined,
    account: { provider, identity: 'native:' + provider, bin, source: homedir() },
    bot: {},
    cwd,
    prompt: 'Hi',
    permission,
    signal: AbortSignal.timeout(20000),
    emit: (e: AgentEvent) => {
      events.push(e)
    },
    approve: async (r: (typeof approvals)[number]) => {
      approvals.push(r)
      return false
    },
  }
  return {
    task,
    events,
    approvals,
    calls: async () => (await readFile(join(cwd, 'calls'), 'utf8')).trim().split('\n').map(line => JSON.parse(line)),
  }
}

test('ACP suggestions use a separate workspace and a confirmed read-only mode', async t => {
  for (const options of [
    {modes:['plan'], textOnly:true}, {modes:[], textOnly:true}, {modes:['plan'], textOnly:true, refuse:true},
    {modes:['plan']}, {modes:['plan'], textOnly:true, downgrade:true},
  ]) {
    const f = await fixture(t,'opencode','native',options)
    const text = await structuredFollowupSuggestion(partial(f.task))
    assert.equal(text, options.textOnly && options.modes.length && !options.refuse && !options.downgrade ? 'AB' : null)
    const calls = await f.calls()
    const newSession = calls.find(c => c.method === 'session/new')
    assert.notEqual(newSession.params.cwd, f.task.cwd)
    assert.deepEqual(newSession.params.mcpServers, [])
    assert.equal(calls.some(c => c.method === 'session/prompt'), Boolean(options.modes.length && !options.refuse))
    assert.ok(!calls.some(c => c.result?.outcome?.optionId === 'yes'))
    await assert.rejects(realpath(newSession.params.cwd), {code:'ENOENT'})
  }
})

test('Pi and OMP suggestions pass text through stdin with tools, sessions and extensions disabled', async t => {
  for (const provider of ['pi','omp']) {
    const {task} = await fixture(t, provider,'native')
    await writeFile(task.account.bin, `#!${process.execPath}
      const args = process.argv.slice(2)
      const text = require('node:fs').readFileSync(0, 'utf8')
      if (['--print','--no-session','--no-tools','--no-extensions','--no-skills','selected-model'].every(flag=>args.includes(flag)))
        process.stdout.write('next ' + text)`)
    assert.equal(await structuredFollowupSuggestion(partial({...task, bot:{model:'selected-model'}})), 'next Hi')
  }
})

test('ACP loads the bound thread, drops replay and unrelated sessions, and forwards approval decisions', async (t) => {
  const f = await fixture(t, 'opencode', 'ask')
  f.task.threadId = 'se_123'
  await runStructuredCli(partial(f.task))
  assert.equal((f.events[0]! as Extract<AgentEvent, { type: 'identity' }>).key, 'native:opencode')
  assert.equal(f.approvals.length, 1)
  assert.equal(
    f.events
      .filter((e) => e.type === 'text')
      .map((e) => e.value)
      .join(''),
    'AB',
  )
  const calls = await f.calls()
  assert.equal(calls.find((c) => c.method === 'session/load').params.sessionId, 'se_123')
  assert.deepEqual(calls.find((c) => c.id === 'approve').result.outcome, {
    outcome: 'selected',
    optionId: 'no',
  })
})

test('native mode mapping is confirmed before a prompt, including on resumed threads', async (t) => {
  const f = await fixture(t, 'codebuddy', 'auto', { refuse: true })
  f.task.threadId = 'se_123'
  await assert.rejects(runStructuredCli(partial(f.task)), /权限/)
  const calls = await f.calls()
  assert.equal(calls.find((c) => c.method === 'session/set_config_option').params.value, 'auto')
  assert.equal(
    calls.some((c) => c.method === 'session/prompt'),
    false,
  )
})

test('ACP forms cancel unsupported choices instead of sending an answer without a value', async () => {
  const task = { account: { provider: 'cursor' }, ask: () => ({ 0: { answers: ['Blue'] } }) }
  const answer = (choice: { title: string, const?: string }) => acpClientRequest(partial(task), 'elicitation/create', {
    requestedSchema: { properties: { color: { type: 'string', oneOf: [choice as {title: string, const: string}] } } },
  }, { ready: true, permission: 'ask' })
  assert.deepEqual(await answer({ title: 'Blue' }), { action: 'cancel' })
  const valid = await answer({ title: 'Blue', const: 'blue' })
  assert.ok(valid && 'action' in valid)
  assert.equal(valid.action, 'accept')
  assert.ok('content' in valid && valid.content)
  assert.equal(valid.content.color, 'blue')
})

test('full access answers an ordinary ACP approval once', async (t) => {
  const f = await fixture(t, 'opencode2', 'full')
  await runStructuredCli(partial(f.task))
  assert.equal(f.approvals.length, 0)
  assert.equal((await f.calls()).find((c) => c.id === 'approve').result.outcome.optionId, 'yes')
})

test('stopping a live turn cancels and terminates the waiting ACP child', async (t) => {
  const f = await fixture(t, 'grok', 'ask', { stop: true })
  const stop = new AbortController()
  f.task.signal = stop.signal
  f.task.emit = (e) => {
    if (e.type === 'session') setTimeout(() => stop.abort(), 75)
  }
  await assert.rejects(runStructuredCli(partial(f.task)))
  assert.ok((await f.calls()).some((c) => c.method === 'session/cancel'))
})

test('Pi RPC consumes deltas and waits for agent_end after prompt acknowledgement', async (t) => {
  const f = await fixture(t, 'pi', 'native')
  await runStructuredCli(partial(f.task))
  assert.equal(f.events.find((e) => e.type === 'text')!.value, 'Pi text')
  assert.equal((f.events.find((e) => e.type === 'session')! as Extract<AgentEvent, { type: 'text' }>).value, join(f.task.cwd, 'conversation.jsonl'))
})

test('every newly registered structured agent has the native protocol launch arguments', () => {
  const expected = {
    pi: ['--mode', 'rpc'],
    grok: ['agent', 'stdio'],
    omp: ['acp'],
    opencode: ['acp'],
    opencode2: ['acp'],
    'mimo-code': ['acp'],
    copilot: ['--acp'],
    cursor: ['--disable-auto-update', 'acp'],
    kimi: ['acp'],
    kiro: ['acp', '--agent-engine', 'v3', '--auth-method', 'cli'],
    hermes: ['acp'],
    goose: ['acp'],
    aug: ['--acp'],
    kilo: ['acp'],
    droid: ['exec', '--output-format', 'acp'],
    'qwen-code': ['--acp'],
    cline: ['--acp'],
    devin: ['acp', '--process-model', 'in-process'],
    codebuddy: ['--acp'],
  }
  const providers = agentCatalog
    .filter((p) => p.chat && !p.managedLogin)
    .map((p) => p.id)
    .sort()
  assert.deepEqual(Object.keys(expected).sort(), providers)
  for (const provider of providers)
    assert.deepEqual(structuredCliLaunch(provider, 'native').args, expected[provider as keyof typeof expected], provider)
  assert.deepEqual(structuredCliLaunch('grok', 'full').args, ['agent', '--always-approve', 'stdio'])
})

test('Hermes accepts the advertised legacy mode and stops auto-approving after a provider-side downgrade', async (t) => {
  const f = await fixture(t, 'hermes', 'full', { legacy: true, downgrade: true })
  await runStructuredCli(partial(f.task))
  assert.equal((await f.calls()).find((c) => c.method === 'session/set_mode').params.modeId, 'dont_ask')
  assert.equal(f.approvals.length, 1)
})

test('Pi extension commands can finish locally without an agent_end event', async (t) => {
  const f = await fixture(t, 'pi', 'native', { commandOnly: true })
  await runStructuredCli(partial(f.task))
  assert.ok((await f.calls()).some((c) => c.type === 'prompt'))
})

test('non-reloadable ACP sessions reuse the original child and apply the next turn’s approval choice', async (t) => {
  const f = await fixture(t, 'opencode', 'full', { noResume: true }),
    lifetime = new AbortController()
  Object.assign(f.task, { chatId: 'room', bot: { id: 'bot' }, sessionLifetime: lifetime.signal })
  t.after(async () => {
    lifetime.abort()
    await closeWorkspaceAcpSessions(lifetime.signal)
  })
  await runStructuredCli(partial(f.task))
  const pid = Number(await readFile(join(f.task.cwd, 'pid'), 'utf8'))
  process.kill(pid, 0)
  const threadId = (f.events.find((e) => e.type === 'session')! as Extract<AgentEvent, { type: 'text' }>).value
  await runStructuredCli(partial({ ...f.task, permission: 'ask', threadId }))
  const calls = await f.calls()
  assert.equal(calls.filter((c) => c.method === 'initialize').length, 1)
  assert.equal(calls.filter((c) => c.method === 'session/new').length, 1)
  assert.equal(calls.filter((c) => c.method === 'session/load').length, 0)
  assert.deepEqual(
    calls.filter((c) => c.id === 'approve').map((c) => c.result.outcome.optionId),
    ['yes', 'no'],
  )
  const closed = closeWorkspaceAcpSessions(lifetime.signal)
  lifetime.abort()
  await closed
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
})

test('stopping a kept agent revokes the pending turn and a different chat cannot claim its session', async (t) => {
  const f = await fixture(t, 'opencode', 'ask', { noResume: true }),
    lifetime = new AbortController()
  Object.assign(f.task, { chatId: 'original', bot: { id: 'bot' }, sessionLifetime: lifetime.signal })
  t.after(async () => {
    lifetime.abort()
    await closeWorkspaceAcpSessions(lifetime.signal)
  })
  await runStructuredCli(partial(f.task))
  const threadId = (f.events.find((e) => e.type === 'session')! as Extract<AgentEvent, { type: 'text' }>).value
  const pid = Number(await readFile(join(f.task.cwd, 'pid'), 'utf8'))
  await assert.rejects(runStructuredCli(partial({ ...f.task, chatId: 'another', threadId })), /原进程/)
  process.kill(pid, 0)
  const stop = new AbortController()
  await assert.rejects(
    runStructuredCli(partial({
      ...f.task,
      threadId,
      signal: stop.signal,
      approve: () => {
        stop.abort()
        return false
      },
    })),
    /停止/,
  )
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
  await assert.rejects(runStructuredCli(partial({ ...f.task, threadId })), /原进程/)
})

test('deleting a chat releases just its idle non-reloadable ACP child', async (t) => {
  const f = await fixture(t, 'opencode', 'ask', { noResume: true }),
    lifetime = new AbortController()
  t.after(async () => {
    lifetime.abort()
    await closeWorkspaceAcpSessions(lifetime.signal)
  })
  Object.assign(f.task, { chatId: 'one', bot: { id: 'bot' }, sessionLifetime: lifetime.signal })
  await runStructuredCli(partial(f.task))
  const one = Number(await readFile(join(f.task.cwd, 'pid'), 'utf8'))
  await runStructuredCli(partial({ ...f.task, chatId: 'two' }))
  const two = Number(await readFile(join(f.task.cwd, 'pid'), 'utf8'))
  await closeChatAcpSessions(lifetime.signal, 'one')
  assert.throws(() => process.kill(one, 0), { code: 'ESRCH' })
  process.kill(two, 0)
  assert.equal(closeChatAcpSessions(lifetime.signal, 'one'), null)
})
