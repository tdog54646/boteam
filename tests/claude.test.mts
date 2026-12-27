import { partial } from './fixtures/partial.mts'
import type { AgentEvent, AgentTask, Assignment, ReviewDelegation } from '../desktop/adapters/types.mts'
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile, stat, symlink } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { composerActions, detect, inspectNative, options, prepare, quota, run, subscription } from '../desktop/adapters/claude.mts'
import { Workspace } from '../desktop/workspace.mts'

const session = 'ad455e90-d911-41a1-a9f2-7c276497c548'
const email = 'member@example.com'
const oauth = {
  loggedIn: true,
  authMethod: 'claude.ai',
  apiProvider: 'firstParty',
  email,
  orgId: 'org-a',
  orgName: 'My workspace',
  subscriptionType: 'max',
}
const live = {
  email,
  subscriptionType: 'Claude Max',
  apiProvider: 'firstParty',
  organization: 'My workspace',
}
const models = [
  {
    value: 'default',
    resolvedModel: 'claude-a',
    displayName: 'Default',
    supportsEffort: true,
    supportedEffortLevels: ['low', 'high'],
  },
  {
    value: 'a',
    resolvedModel: 'claude-a',
    displayName: 'A',
    supportsEffort: true,
    supportedEffortLevels: ['low', 'high'],
  },
  { value: 'b[1m]', resolvedModel: 'claude-b', displayName: 'B' },
]

async function fixture(t: TestContext, status: { loggedIn: boolean, [key: string]: unknown } = oauth, account: object = live, resultError: string | null = null) {
  const source = await mkdtemp(path.join(os.tmpdir(), 'boteam-claude-'))
  t.after(() => rm(source, { recursive: true, force: true }))
  const bin = path.join(source, 'fake-claude.mjs')
  await writeFile(
    bin,
    `#!${process.execPath}
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const args = process.argv.slice(2)
if (args.includes('auth')) {
  console.log(JSON.stringify(${JSON.stringify(status)}))
  process.exit(${status.loggedIn ? 0 : 1})
}
const write = m => console.log(JSON.stringify(m))
const session = args[args.indexOf(args.includes('--resume') ? '--resume' : '--session-id')+1]
let model, appliedPermission, reviewServer, ownServers = {}, afterClose = []
for await (const line of createInterface({input:process.stdin})) {
  const m = JSON.parse(line)
  if (m.type === 'control_request') {
    if (m.request.subtype === 'mcp_set_servers') {
      if (existsSync(process.env.CLAUDE_CONFIG_DIR + '/old-mcp-set')) {
        write({type:'control_response',response:{subtype:'error',request_id:m.request_id,error:'Unsupported control request subtype: mcp_set_servers'}})
        continue
      }
      reviewServer = m.request.servers.boteam
      if (existsSync(process.env.CLAUDE_CONFIG_DIR + '/capture-bot-mcp')) {
        ownServers = Object.fromEntries(Object.entries(m.request.servers).filter(([name])=>name!=='boteam'))
        appendFileSync(process.env.CLAUDE_CONFIG_DIR + '/captured-bot-mcp',JSON.stringify(ownServers)+'\\n')
      }
      write({type:'control_response',response:{subtype:'success',request_id:m.request_id,response:{added:['boteam'],errors:{}}}})
      continue
    }
    if (m.request.subtype === 'mcp_status') {
      if (existsSync(process.env.CLAUDE_CONFIG_DIR + '/old-mcp-status')) {
        write({type:'control_response',response:{subtype:'error',request_id:m.request_id,error:'Unknown control request: mcp_status'}})
        continue
      }
      if (!reviewServer) {
        const mcpServers=[existsSync(process.env.CLAUDE_CONFIG_DIR + '/conflicting-mcp')?'boteam':'occupied',...Object.keys(ownServers)].map(name=>({name,status:'connected',tools:[]}))
        write({type:'control_response',response:{subtype:'success',request_id:m.request_id,response:{mcpServers}}})
        continue
      }
      const response = await fetch(reviewServer.url, {method:'POST',headers:{...reviewServer.headers,'Content-Type':'application/json'},
        body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/list'})})
      const {tools} = (await response.json()).result
      write({type:'control_response',response:{subtype:'success',request_id:m.request_id,response:{mcpServers:[{name:'boteam',status:'connected',tools}]}}})
      continue
    }
    if (m.request.subtype === 'generate_session_title') {
      appendFileSync(process.env.CLAUDE_CONFIG_DIR + '/titles', JSON.stringify(m.request)+'\\n')
      const unsupported = existsSync(process.env.CLAUDE_CONFIG_DIR + '/no-titles')
      write({type:'control_response',response:{subtype:unsupported?'error':'success', request_id:m.request_id, response:{title:'Trace subscription usage'}}})
      continue
    }
    if (m.request.subtype === 'set_model') model = m.request.model
    if (m.request.subtype === 'set_permission_mode') appliedPermission = m.request.mode
    const data = m.request.subtype === 'set_permission_mode' ? {mode:m.request.mode} : m.request.subtype === 'get_usage' ? {rate_limits_available:true,rate_limits:{five_hour:{utilization:10},seven_day:{utilization:49},seven_day_sonnet:{utilization:77}}} : m.request.subtype === 'get_context_usage' ? {totalTokens:901,maxTokens:100000,rawMaxTokens:120000,model:'claude-a'} : m.request.subtype === 'get_settings'
      ? {applied:{model:existsSync(process.env.CLAUDE_CONFIG_DIR + '/mismatch') ? 'different' : model || 'claude-a',effort:args.includes('--effort') ? args[args.indexOf('--effort')+1] : undefined}}
      : {account:${JSON.stringify(account)},models:${JSON.stringify(models)},commands:existsSync(process.env.CLAUDE_CONFIG_DIR + '/commands-removed') ? [] : [{name:'dataviz',description:'Draw a chart',argumentHint:'[table]'},{name:'clear',aliases:['new']},{name:'usage',aliases:['cost']},{name:'context'},{name:'goal'}]}
    write({ type:'control_response',response:{subtype:'success',request_id:m.request_id,response:data}})
  } else if (m.type === 'user') {
    appendFileSync(process.env.CLAUDE_CONFIG_DIR + '/submitted', JSON.stringify({args,model,appliedPermission,text:m.message.content,override:!!process.env.ANTHROPIC_API_KEY})+'\\n')
    write({type:'system',subtype:'init',session_id:session})
    if (m.message.content === 'exercise item bridge' || m.message.content === 'exercise plugin') {
      const response = await fetch(reviewServer.url,{method:'POST',headers:{...reviewServer.headers,'Content-Type':'application/json'},
        body:JSON.stringify({jsonrpc:'2.0',id:2,method:'tools/call',params:m.message.content === 'exercise plugin' ? {name:'plugin_search',arguments:{query:'orchard'}} : {name:'bot_item',arguments:{action:'list'}}})})
      write({type:'result',subtype:'success',is_error:false,result:(await response.json()).result.content[0].text,session_id:session})
      continue
    }
    if (m.message.content === 'exercise review bridge') {
      let marker = 'missing'
      if (reviewServer) {
        const post = async (id, method, params, headers = reviewServer.headers) => fetch(reviewServer.url, {
          method:'POST',headers:{...headers, 'Content-Type':'application/json',Accept:'application/json, text/event-stream'},
          body:JSON.stringify({jsonrpc:'2.0',id,method,params})
        })
        const list = (await (await post(2,'tools/list',{})).json()).result.tools
        const args = {botId:'reviewer',task:'Check the uncommitted change'}
        const rpc = (id,arguments_) => post(id, 'tools/call', {name:'delegate_to_member',arguments:arguments_})
        const denied = await post(3,'tools/call',{name:'delegate_to_member',arguments:args},{})
        const other = await (await rpc(4,{...args,botId:'private-bot'})).json()
        const first = await (await rpc(5,args)).json()
        const again = await (await rpc(5,args)).json()
        marker = JSON.stringify({url:reviewServer.url,denied:denied.status,rejected:other.result.isError,
          tool:list[0].name,info:list[0].inputSchema,first:first.result,again:again.result})
      }
      write({type:'result',subtype:'success',is_error:false,result:marker,session_id:session})
      continue
    }
    if (${JSON.stringify(resultError)} !== null) {
      write({type:'result',subtype:'error_during_execution',is_error:true,errors:[${JSON.stringify(resultError)}],session_id:session})
      continue
    }
    const scenario = process.env.CLAUDE_CONFIG_DIR + '/stream-fixture.json'
    if (existsSync(scenario)) {
      const fixture = JSON.parse(readFileSync(scenario, 'utf8'))
      for (const frame of fixture.frames) write({session_id:session,...frame})
      afterClose = fixture.afterClose
      continue
    }
    write({type:'control_request',request_id:'ask1',request:{subtype:'can_use_tool',tool_name:'Bash',input:{command:'echo sk-ant-fake-private'}}})
  } else if (m.type === 'control_response') {
    const decision = m.response.response.behavior
    write({type:'stream_event',event:{type:'content_block_delta',delta:{type:'text_delta',text:'part1'}}})
    write({type:'stream_event',event:{type:'content_block_delta',delta:{type:'text_delta',text:decision}}})
    write({type:'assistant',message:{content:[{type:'text',text:'part1'+decision}]}})
    write({type:'result',subtype:'success',is_error:false,result:'part1'+decision,session_id:session})
  }
}
for (const { delay, ...frame } of afterClose) {
  if (delay) await new Promise(resolve => setTimeout(resolve, delay))
  write({session_id:session,...frame})
}
`,
    { mode: 0o700 },
  )
  return { source, bin, managed: true }
}

async function accountFor(f: Awaited<ReturnType<typeof fixture>>) {
  const detected = await detect(f)
  assert.ok(detected.identity)
  return { ...f, ...detected, identity: detected.identity }
}

test('Claude diagnoses an oversized prompt without exposing its error text or misclassifying token auth', async t => {
  for (const [reason, expected] of [
    ['prompt is too long: 220000 tokens > 200000 maximum private-marker', /输入.*窗口/],
    ['invalid token private-marker', /授权/],
  ] as const) {
    const f = await fixture(t, oauth, live, reason)
    const account = await accountFor(f)
    await assert.rejects(run(partial({ account, bot: {}, cwd: f.source, prompt: 'request', emit() {} })),
      error => expected.test((error as Error).message) && !(error as Error).message.includes('private-marker'))
  }
})

test('discovery returns verified subscription metadata only and preserves the native profile', async (t) => {
  const f = await fixture(t)
  const candidate = await accountFor(f)
  assert.equal(candidate.status, 'ready')
  assert.equal(candidate.email, email)
  assert.equal(candidate.plan, 'max')
  assert.ok(candidate.identity)
  assert.equal(
    (await prepare(partial({ candidate, profile: path.join(f.source, 'unused') }))).source,
    f.source,
  )
})

test('Claude print-mode skills are discovered and revalidated inside its verified process', async t => {
  const f = await fixture(t)
  const account = await accountFor(f)
  const actions = await composerActions(partial({ account, cwd: f.source }))
  assert.deepEqual(actions.extensions.map(item => item.id), ['claude:/dataviz'])
  const task = { account, cwd:f.source, prompt:'plot this', emit:()=>{}, approve:async()=>false }
  await assert.rejects(run(partial({...task,extensionIds:['claude:/clear']})),/未提供/)
  await assert.rejects(stat(path.join(f.source, 'submitted')), { code: 'ENOENT' })
  await run(partial({...task,extensionIds:['claude:/dataviz']}))
  const {args,text} = JSON.parse((await readFile(path.join(f.source,'submitted'),'utf8')).trim())
  assert.ok(args.includes('--safe-mode') && args.includes('--strict-mcp-config'))
  assert.ok(!args.includes('--disable-slash-commands'))
  assert.equal(text,'/dataviz plot this')
})

test('Claude slash commands use verified initialize metadata and preserve the selected session', async t => {
  const f = await fixture(t)
  const account = await accountFor(f)
  const { slashCommands } = await composerActions(partial({ account, cwd: f.source }))
  assert.deepEqual(slashCommands.map(c => [c.name, c.action]), [
    ['dataviz','prompt'], ['clear','unavailable'], ['usage','quota'], ['context','context'], ['goal','prompt'],
    ['new','unavailable'], ['cost','quota'],
  ])
  assert.equal(slashCommands[0]!.argumentHint, '[table]')
  const task = { account, cwd: f.source, prompt: 'plot this', emit: () => {}, approve: () => false }
  await assert.rejects(run(partial({...task, slashCommand: 'clear'})), /命令/)
  await assert.rejects(run(partial({...task, slashCommand: 'dataviz --resume'})), /命令/)
  await run(partial({...task, slashCommand: 'dataviz'}))
  await writeFile(path.join(f.source, 'commands-removed'), '')
  await assert.rejects(run(partial({...task, slashCommand: 'dataviz'})), /命令/)
  await run(partial(task))
  const sent = (await readFile(path.join(f.source,'submitted'),'utf8')).trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(sent.map(entry => entry.text), ['/dataviz plot this', 'plot this'])
  assert.deepEqual(sent.map(entry => entry.args.includes('--disable-slash-commands')), [false, true])
})

test('discovery distinguishes missing CLI, absent subscription, and credential overrides', async (t) => {
  assert.equal((await detect({ bin: null, source: '/missing' })).status, 'missing')
  const f = await fixture(t, { loggedIn: false })
  assert.equal((await detect(f)).status, 'login')
  await writeFile(
    path.join(f.source, 'settings.json'),
    JSON.stringify({
      env: { ANTHROPIC_BASE_URL: 'https://proxy.invalid', ANTHROPIC_AUTH_TOKEN: 'hidden-secret' },
    }),
  )
  const blocked = await detect(f)
  assert.equal(blocked.status, 'blocked')
  assert.ok(blocked.identity!.startsWith('source:'))
  assert.doesNotMatch(JSON.stringify(blocked), /hidden-secret|proxy\.invalid/)
})

test('rejects an API key or unverifiable OAuth identity', async (t) => {
  for (const status of [
    { ...oauth, authMethod: 'api_key' },
    { ...oauth, email: null },
    { ...oauth, subscriptionType: 'free' },
  ]) {
    const f = await fixture(t, status)
    assert.equal((await detect(f)).status, 'blocked')
  }
})

test('only the active first-party paid Claude login is rail-eligible', async t => {
  for (const patch of [{}, {loggedIn:false}, {authMethod:'api_key'}, {apiProvider:'bedrock'}, {subscriptionType:'free'}]) {
    const f = await fixture(t,{...oauth,...patch})
    const account = {...f, provider:'claude', identity:'native:claude', managed:false}
    const evidence = await subscription(partial({account}))
    if (Object.keys(patch).length) assert.equal(evidence,null)
    else {
      assert.deepEqual(evidence, {email, plan:'max', key:JSON.stringify([email,'org-a'])})
      assert.deepEqual(await subscription(partial({account:{...account,managed:true,identity:evidence.key}})),evidence)
      await writeFile(path.join(f.source,'settings.json'),JSON.stringify({apiKeyHelper:'custom helper'}))
      assert.equal(await subscription(partial({account})),null)
    }
  }
})

test('same-process account verification rejects a changed login before submitting the prompt', async (t) => {
  const f = await fixture(t, oauth, { ...live, email: 'other@example.com' })
  const account = await accountFor(f)
  await assert.rejects(
    run(partial({
      account,
      cwd: f.source,
      prompt: 'secret prompt',
      emit: () => {},
      approve: async () => true,
    })),
    /身份|账号/,
  )
  await assert.rejects(stat(path.join(f.source, 'submitted')), { code: 'ENOENT' })
})

test('resumes exact native UUID, waits for approvals, emits only text deltas', async (t) => {
  const f = await fixture(t)
  const account = await accountFor(f)
  for (const allowed of [true, false]) {
    const events: AgentEvent[] = []
    const approvals: { title: string; detail: string; }[] = []
    await run(partial({
      account,
      cwd: f.source,
      threadId: session,
      prompt: 'hello',
      emit: (e) => { events.push(e) },
      approve: async (e) => {
        approvals.push(e)
        return allowed
      },
    }))
    assert.equal(events[0]!.type, 'identity')
    assert.ok(events.some((e) => e.type === 'session' && e.value === session))
    assert.equal(
      events
        .filter((e) => e.type === 'text')
        .map((e) => e.value)
        .join(''),
      'part1' + (allowed ? 'allow' : 'deny'),
    )
    assert.equal(approvals.length, 1)
    assert.doesNotMatch(JSON.stringify([...events, ...approvals]), /sk-ant-fake-private/)
  }
  const submissions = (await readFile(path.join(f.source, 'submitted'), 'utf8'))
    .trim()
    .split('\n')
    .map(line => JSON.parse(line))
  for (const { args, text } of submissions) {
    assert.equal(args[args.indexOf('--resume') + 1], session)
    assert.equal(args[args.indexOf('--permission-prompt-tool') + 1], 'stdio')
    assert.equal(text, 'hello')
  }
})

const nativeText = (text: string) => ({ type: 'text', text })
const nativeAssistant = (content: unknown, parent_tool_use_id: string | null = null, uuid?: string) => ({
  type: 'assistant', parent_tool_use_id, uuid, message: { role: 'assistant', content },
})
const nativeUser = (content: unknown, parent_tool_use_id: string | null, uuid?: string) => ({
  type: 'user', parent_tool_use_id, uuid, message: { role: 'user', content },
})
const agentTool = (id: string, description: string, name = 'Agent') => ({
  type: 'tool_use', id, name, input: { description } as { description: string, prompt?: string, run_in_background?: boolean },
})
const started = (task_id: string, tool_use_id: string, description?: string) => ({
  type: 'system', subtype: 'task_started', task_type: 'local_agent', task_id, tool_use_id, description,
})
const finished = (task_id: string, output_file?: string) => ({
  type: 'system', subtype: 'task_notification', status: 'completed', task_id, output_file,
})

type StreamFrame = { type: string, [key: string]: unknown }
type PrepareStream = (source: string) => Promise<void | Pick<AgentTask, 'cwd' | 'legacyBotCwd'>>

async function observeAgents(t: TestContext, frames: StreamFrame[], prepare?: PrepareStream | null,
    afterClose: StreamFrame[] = [], { signal, onEvent }: { signal?: AbortSignal, onEvent?: (event: AgentEvent) => void } = {}) {
  const f = await fixture(t)
  const account = await accountFor(f)
  const location = await prepare?.(f.source)
  await writeFile(path.join(f.source, 'stream-fixture.json'), JSON.stringify({
    frames: frames.at(-1)?.type === 'result' ? frames
      : [...frames, { type: 'result', subtype: 'success', is_error: false, result: 'Main reply' }],
    afterClose,
  }))
  const events: AgentEvent[] = []
  await run(partial({ account, cwd: f.source, ...(location || {}), threadId: session, prompt: 'request', signal, emit(e) {
    events.push(e)
    onEvent?.(e)
  } }))
  return events
}

test('Claude can finish turns that invoke a generic built-in or an unfamiliar tool', async t => {
  const events = await observeAgents(t, [
    nativeAssistant([agentTool('generic', 'Choose an option', 'AskUserQuestion')]),
    nativeAssistant([agentTool('custom', 'Record a task', 'TodoWrite')]),
  ])
  assert.deepEqual(events.filter(e => e.type === 'tool').filter(e => e.callId && e.status === 'running').map(e => e.label), ['AskUserQuestion', '原生工具'])
})

test('Claude reports native model, model time, steps and cost even without token counts', async t => {
  const events = await observeAgents(t, [
    { type: 'assistant', message: { model: 'served-model', content: [nativeText('Answer')] } },
    { type: 'result', subtype: 'success', result: 'Answer', duration_ms: 9000,
      duration_api_ms: 3400, num_turns: 3, total_cost_usd: 0 },
  ])
  assert.deepEqual(events.findLast(e => e.type === 'turnStats')?.value, {
    model: 'served-model', modelTimeMs: 3400, steps: 3, costUsd: 0,
  })
})

test('Claude forwards visible child messages from Agent and nested Task without duplicating parent streaming', async t => {
  const userId = '12ffa329-fcd8-42c4-926b-4d57fc8bde06'
  const answerId = '22ffa329-fcd8-42c4-926b-4d57fc8bde06'
  const nestedId = '32ffa329-fcd8-42c4-926b-4d57fc8bde06'
  const events = await observeAgents(t, [
    nativeAssistant([agentTool('tool-root', 'Inspect fixture')]),
    started('agent-root', 'tool-root', 'Inspect fixture'),
    nativeUser([nativeText('Check fixture'), { type: 'tool_result', content: 'raw user tool result' }], 'tool-root', userId),
    nativeAssistant([agentTool('tool-nested', 'Double check', 'Task')], 'tool-root'),
    started('agent-nested', 'tool-nested', 'Double check'),
    { type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Main reply' } } },
    nativeAssistant([{ type: 'thinking', thinking: 'hidden thinking' }, nativeText('Inspecting fixture')], 'tool-root', answerId),
    nativeAssistant([nativeText('Nested result')], 'tool-nested', nestedId),
    nativeAssistant([nativeText('Unknown child content')], 'unregistered-tool'),
    nativeAssistant([nativeText('Main reply')]),
    finished('agent-nested'),
    finished('agent-root'),
  ])
  assert.deepEqual(events.filter(e => e.type === 'text').map(e => e.value), ['Main reply'])
  assert.deepEqual(events.flatMap(e => e.type === 'tool' && e.agent?.status ? [[e.agent.id, e.agent.status]] : []), [
    ['tool-root', 'running'], ['tool-nested', 'running'], ['tool-nested', 'completed'], ['tool-root', 'completed'],
  ])
  assert.deepEqual(events.filter(e => e.type === 'agentTranscript').map(e => [e.agent.id, e.entries.map(row => [row.role, row.text])]), [
    ['tool-root', [['user', 'Check fixture']]],
    ['tool-root', [['assistant', 'Inspecting fixture']]],
    ['tool-nested', [['assistant', 'Nested result']]],
  ])
  assert.doesNotMatch(JSON.stringify(events), /hidden thinking|raw user tool result|Unknown child content/)
})

test('Claude reads only the announced managed session transcript and falls back to the typed Agent result', async t => {
  const rowId = '42ffa329-fcd8-42c4-926b-4d57fc8bde06'
  const row = (agentId: string, text: string, sessionId = session) => JSON.stringify({
    isSidechain: true, type: 'assistant', agentId, sessionId, uuid: rowId,
    message: { role: 'assistant', content: [{ type: 'redacted_thinking', data: 'hidden persisted data' }, nativeText(text)] },
  })
  const events = await observeAgents(t, [
    nativeAssistant([agentTool('tool-real', 'Background work'), agentTool('tool-link', 'Foreground work')]),
    started('agent-real', 'tool-real'),
    started('agent-link', 'tool-link'),
    finished('agent-real'),
    finished('agent-link', '/another-profile/agent-link.jsonl'),
    {
      ...nativeUser([{ type: 'tool_result', tool_use_id: 'tool-real', content: [] }], null, rowId),
      tool_use_result: { status: 'completed', agentId: 'agent-real', content: [nativeText('Same result in another frame')] },
    },
    {
      ...nativeUser([{ type: 'tool_result', tool_use_id: 'tool-link', content: [nativeText('raw tool metadata')] }], null, rowId),
      tool_use_result: { status: 'completed', agentId: 'agent-link', content: [nativeText('Verified final result')] },
    },
  ], async (source: string) => {
    const project = (await realpath(source)).replace(/[^a-zA-Z0-9]/g, '-')
    const nativeDir = path.join(source, 'projects', project, session, 'subagents')
    await mkdir(nativeDir, { recursive: true })
    await writeFile(path.join(nativeDir, 'agent-agent-real.jsonl'), [
      row('agent-real', 'wrong native session', 'another-session'),
      row('agent-unknown', 'wrong native agent'),
      row('agent-real', 'Verified persisted text'),
    ].join('\n'))
    const outside = path.join(source, 'outside.jsonl')
    await writeFile(outside, row('agent-link', 'linked private content'))
    await symlink(outside, path.join(nativeDir, 'agent-agent-link.jsonl'))
  })
  assert.deepEqual(events.filter(e => e.type === 'agentTranscript').map(e => [e.agent.id, e.entries.map(row => row.text)]), [
    ['tool-real', ['Verified persisted text']], ['tool-link', ['Verified final result']],
  ])
  assert.doesNotMatch(JSON.stringify(events), /wrong native|linked private|raw tool metadata|hidden persisted/)
})

test('resumed Claude child transcripts follow only the migrated Bot’s verified former working directory', async t => {
  for (const correctTarget of [true, false]) {
    const events = await observeAgents(t, [
      nativeAssistant([agentTool('call-one', 'Review fixture')]), started('agent-one','call-one'), finished('agent-one'),
    ], async (source: string) => {
      const root = await realpath(source)
      const cwd = path.join(root,'new-home'), other = path.join(root,'other-home')
      const legacyBotCwd = path.join(root,'old-home')
      await mkdir(cwd)
      await mkdir(other)
      await symlink(correctTarget ? cwd : other,legacyBotCwd,'dir')
      const oldProject = legacyBotCwd.replace(/[^a-zA-Z0-9]/g, '-')
      const directory = path.join(root,'projects',oldProject,session,'subagents')
      await mkdir(directory,{recursive:true})
      await writeFile(path.join(directory,'agent-agent-one.jsonl'),JSON.stringify({
        isSidechain:true, type:'assistant', sessionId:session, agentId:'agent-one', uuid:'persisted-message',
        message:{ role:'assistant', content:[nativeText('Persisted child result')] },
      }))
      return {cwd,legacyBotCwd}
    })
    const texts = events.filter(e => e.type === 'agentTranscript').flatMap(e => e.entries.map(row => row.text))
    assert.deepEqual(texts,correctTarget ? ['Persisted child result'] : [])
  }
})

test('Claude announces an older Task before its result when the CLI omits task_started', async t => {
  const events = await observeAgents(t, [
    nativeAssistant([agentTool('tool-legacy', 'Review legacy fixture', 'Task')]),
    nativeAssistant([nativeText('Main reply')]),
    nativeUser([{ type: 'tool_result', tool_use_id: 'tool-legacy', content: [] }], null),
  ])
  assert.deepEqual(events.flatMap(e => e.type === 'tool' && e.agent?.status ? [e.agent.status] : e.type === 'text' ? [e.value] : []),
    ['running', 'Main reply', 'completed'])
})

test('Claude leaves an asynchronously launched Agent running until its native completion notification', async t => {
  const events = await observeAgents(t, [
    nativeAssistant([agentTool('tool-background', 'Run in background')]),
    started('agent-background', 'tool-background'),
    {
      ...nativeUser([{ type: 'tool_result', tool_use_id: 'tool-background', content: [] }], null),
      tool_use_result: { status: 'async_launched', agentId: 'agent-background' },
    },
    nativeAssistant([nativeText('Main reply')]),
    { type: 'result', subtype: 'success', is_error: false, result: 'Main reply' },
    finished('agent-background'),
  ])
  assert.deepEqual(events.flatMap<string | string[]>(e => e.type === 'tool' && e.agent?.status ? [[e.agent.id, e.agent.status]] : e.type === 'text' ? [e.value] : []),
    [['tool-background', 'running'], 'Main reply', ['tool-background', 'completed']])
})

test('Claude displays the confirmed background delegation when the CLI omits or repeats the child user frame', async t => {
  const tool = agentTool('tool-background', 'Review fixture')
  tool.input.prompt = 'Check the fixture'
  tool.input.run_in_background = true
  const linked = nativeUser([nativeText(tool.input.prompt)], tool.id, 'typed-user')
  for (const forwardUser of [false, true]) {
    const events = await observeAgents(t, [
      nativeAssistant([tool]),
      { ...started('agent-background', tool.id), prompt: forwardUser ? 'Internal wakeup' : tool.input.prompt },
      {
        ...nativeUser([{ type: 'tool_result', tool_use_id: tool.id, content: [] }], null),
        tool_use_result: { status: 'async_launched', agentId: 'agent-background', prompt: tool.input.prompt },
      },
      ...(forwardUser ? [linked] : []),
      nativeAssistant([nativeText('Child reports success')], tool.id, 'child-answer'),
      finished('agent-background'),
    ])
    assert.deepEqual(events.filter(e => e.type === 'agentTranscript').flatMap(e => e.entries).map(row => [row.role, row.text]), [
      ['user', 'Check the fixture'],
      ['assistant', 'Child reports success'],
    ])
  }
})

test('Claude retains late child output during native shutdown when the parent reply is already done', async t => {
  const id = '52ffa329-fcd8-42c4-926b-4d57fc8bde06'
  const events = await observeAgents(t, [
    nativeAssistant([agentTool('tool-late', 'Finishing in background')]),
    started('agent-late', 'tool-late'),
    nativeAssistant([nativeText('Main reply')]),
  ], null, [
    nativeAssistant([nativeText('Child finished during shutdown')], 'tool-late', id),
    finished('agent-late'),
    nativeAssistant([nativeText('Later native parent reply')]),
  ])
  assert.deepEqual(events.filter(e => e.type === 'text').map(e => e.value), ['Main reply'])
  assert.deepEqual(events.filter(e => e.type === 'agentTranscript').flatMap(e => e.entries), [
    { id, role: 'assistant', text: 'Child finished during shutdown' },
  ])
  assert.deepEqual(events.flatMap(e => e.type === 'tool' && e.agent?.status ? [e.agent.status] : []), ['running', 'completed'])
})

test('Claude waits past the normal shutdown grace for a confirmed background Agent', async t => {
  const tool = agentTool('tool-background', 'Finish the background fixture')
  const events = await observeAgents(t, [
    nativeAssistant([tool]),
    started('agent-background', tool.id),
    {
      ...nativeUser([{ type: 'tool_result', tool_use_id: tool.id, content: [] }], null),
      tool_use_result: { status: 'async_launched', agentId: 'agent-background' },
    },
    nativeAssistant([nativeText('Main reply')]),
  ], null, [
    { ...nativeAssistant([nativeText('Completed after the original grace')], tool.id, 'late-child-answer'), delay: 1800 },
    finished('agent-background'),
  ])
  assert.deepEqual(events.flatMap(e => e.type === 'tool' && e.agent?.status ? [e.agent.status] : []), ['running', 'completed'])
  assert.deepEqual(events.filter(e => e.type === 'agentTranscript').flatMap(e => e.entries).map(e => e.text),
    ['Completed after the original grace'])
})

test('Claude can cancel the wait for a confirmed background Agent after the parent reply', async t => {
  const controller = new AbortController()
  const tool = agentTool('tool-background', 'Waiting for cancellation')
  tool.input.run_in_background = true
  const events = await observeAgents(t, [
    nativeAssistant([tool]),
    started('agent-background', tool.id),
    nativeAssistant([nativeText('Main reply')]),
  ], null, [
    nativeAssistant([nativeText('Background Agent is still working')], tool.id, 'before-cancel'),
    { ...nativeAssistant([nativeText('Too late')], tool.id, 'late-child-answer'), delay: 1800 },
    finished('agent-background'),
  ], {
    signal: controller.signal,
    onEvent(event: AgentEvent) {
      if (event.type === 'agentTranscript') controller.abort()
    },
  })
  assert.deepEqual(events.filter(e => e.type === 'agentTranscript').flatMap(e => e.entries).map(e => e.text),
    ['Background Agent is still working'])
  assert.deepEqual(events.flatMap(e => e.type === 'tool' && e.agent?.status ? [e.agent.status] : []), ['running', 'interrupted'])
})

test('reauthorization transfers only app-owned sessions to the permanent new login directory', async (t) => {
  const a = await fixture(t),
    b = await fixture(t)
  const existing = await accountFor(a),
    candidate = await accountFor(b)
  const dir = path.join('projects', '-example-project')
  await mkdir(path.join(a.source, dir), { recursive: true })
  await writeFile(path.join(a.source, dir, session + '.jsonl'), 'example transcript')
  await writeFile(path.join(a.source, dir, 'other.jsonl'), 'external transcript')
  const next = await prepare(partial({
    existing,
    candidate,
    isLogin: true,
    threadIds: [session],
    profile: b.source,
  }))
  assert.equal(next.source, b.source)
  assert.equal(
    await readFile(path.join(b.source, dir, session + '.jsonl'), 'utf8'),
    'example transcript',
  )
  await assert.rejects(stat(path.join(b.source, dir, 'other.jsonl')), { code: 'ENOENT' })
})

test('native account model choices and effort apply before submission for new and resumed conversations', async (t) => {
  const f = await fixture(t)
  const account = await accountFor(f)
  const catalog = await options(partial({ account }))
  assert.equal(catalog.defaultModel, 'claude-a')
  assert.deepEqual(
    catalog.models.map((m) => [m.id, ...m.efforts.map((e) => e.id)]),
    [['claude-a', 'low', 'high'], ['claude-b']],
  )
  const events: AgentEvent[] = []
  const task = {
    account,
    cwd: f.source,
    prompt: 'hello',
    emit(e: AgentEvent) {
      events.push(e)
    },
    approve: async () => false,
  }
  for (const bot of [{ model: 'unknown' }, { model: 'claude-b', effort: 'low' }])
    await assert.rejects(run(partial({ ...task, bot })), /模型|推理/)
  await assert.rejects(stat(path.join(f.source, 'submitted')), { code: 'ENOENT' })
  await run(partial({ ...task, bot: { model: 'claude-b' } }))
  await run(partial({ ...task, bot: { model: 'claude-a', effort: 'high' }, threadId: session }))
  const [first, next] = (await readFile(path.join(f.source, 'submitted'), 'utf8'))
    .trim()
    .split('\n')
    .map(line => JSON.parse(line))
  assert.equal(first.model, 'claude-b')
  assert.equal(first.args.includes('--effort'), false)
  assert.equal(next.model, 'claude-a')
  assert.equal(next.args[next.args.indexOf('--effort') + 1], 'high')
  assert.equal(next.args[next.args.indexOf('--resume') + 1], session)
  assert.ok(events.some((e) => e.type === 'tool' && e.value === '模型 claude-a · 思考强度 high'))
  await writeFile(path.join(f.source, 'mismatch'), '')
  await assert.rejects(run(partial({ ...task, bot: { model: 'claude-b' } })), /未确认/)
  assert.equal(
    (await readFile(path.join(f.source, 'submitted'), 'utf8')).trim().split('\n').length,
    2,
  )
})

test('Claude rereads a changed profile model with a native context-window suffix', async (t) => {
  const f = await fixture(t)
  const account = await accountFor(f)
  assert.equal((await options(partial({ account }))).defaultModel, 'claude-a')
  await writeFile(path.join(f.source, 'settings.json'), JSON.stringify({ model: 'b[1m]' }))
  assert.equal((await options(partial({ account }))).defaultModel, 'claude-b')
})

test('verified external profile retains stable identity but needs a private login before dispatch', async (t) => {
  const f = await fixture(t)
  const external = { ...f, managed: false }
  const observed = await detect(external)
  assert.equal(observed.status, 'blocked')
  assert.equal(observed.loginState, 'signed-in')
  assert.equal(observed.identity, (await detect(f)).identity)
  await assert.rejects(run(partial({ account: { ...external, ...observed, identity: observed.identity! } })), /独立/)
})

test('rediscovery preserves prior managed transcripts even after its login expires', async (t) => {
  const a = await fixture(t, { loggedIn: false })
  const b = await fixture(t)
  const candidate = await accountFor({ ...b, managed: false })
  const existing = { ...a, identity: candidate.identity, managed: true }
  const kept = await prepare(partial({ existing, candidate, threadIds: [session] }))
  assert.equal(kept.source, a.source)
  assert.equal(kept.managed, true)
  assert.equal(kept.status, 'blocked')
})

test(
  'macOS detection keeps external profile files read-only to the client',
  { skip: process.platform !== 'darwin' },
  async (t) => {
    const source = await mkdtemp(path.join(os.tmpdir(), 'boteam-claude-external-'))
    t.after(() => rm(source, { recursive: true, force: true }))
    const bin = path.join(source, 'readonly-probe.mjs')
    await writeFile(
      bin,
      `#!${process.execPath}
import {writeFileSync} from 'node:fs'
try {writeFileSync(process.env.CLAUDE_CONFIG_DIR + '/migration','unwanted')} catch {}
console.log(JSON.stringify({loggedIn:false}))
`,
      { mode: 0o700 },
    )
    assert.equal((await detect({ source, bin })).status, 'login')
    await assert.rejects(stat(path.join(source, 'migration')), { code: 'ENOENT' })
  },
)

test('official browser login uses app profile, confirms the subscription, and excludes inherited credentials', async (t) => {
  const { login } = await import('../desktop/adapters/claude.mts')
  const source = await mkdtemp(path.join(os.tmpdir(), 'boteam-claude-login-'))
  t.after(() => rm(source, { recursive: true, force: true }))
  const bin = path.join(source, 'fake-authorize.mjs')
  await writeFile(
    bin,
    `#!${process.execPath}
import {writeFileSync,existsSync} from 'node:fs'
const p=process.env.CLAUDE_CONFIG_DIR+'/authorized'
if(process.argv.includes('login')){
 if(!process.argv.includes('--claudeai')||process.env.ANTHROPIC_API_KEY)process.exit(2)
 process.stderr.write('Visit https://claude.ai/oauth/autho')
 process.stderr.write('rize?response_type=code&client_id=cli&redirect_uri=http%3A%2F%2Flocalhost%3A4100%2Fcallback&state=fixture&code_challenge=challenge&code_challenge_method=S256\\n')
 writeFileSync(p,'native login finished')
} else console.log(JSON.stringify(existsSync(p)?${JSON.stringify(oauth)}:{loggedIn:false}))
`,
    { mode: 0o700 },
  )
  const links:string[]=[]
  const result = await login(partial({ source, bin, offerLink:link=>{links.push(link)} }))
  assert.equal(links.length,1)
  assert.match(links[0]!,/^https:\/\/claude\.ai\/oauth\/authorize\?response_type=code/)
  assert.equal(result.status, 'ready')
  assert.equal(result.email, email)
  assert.equal(await readFile(path.join(source, 'authorized'), 'utf8'), 'native login finished')
})

test('cancelling Claude login waits for the native callback process to exit', async t => {
  const { login } = await import('../desktop/adapters/claude.mts')
  const source = await mkdtemp(path.join(os.tmpdir(), 'boteam-claude-cancel-'))
  const bin = path.join(source,'auth.mjs')
  const controller = new AbortController()
  t.after(async () => { controller.abort(); await rm(source,{recursive:true,force:true}) })
  await writeFile(bin, `#!${process.execPath}
import { writeFileSync } from 'node:fs'
process.on('SIGTERM', () => setTimeout(() => process.exit(1), 120))
writeFileSync('listener.pid', String(process.pid))
setTimeout(() => process.exit(1), 5000)
`, { mode:0o700 })
  const cancelled = assert.rejects(login(partial({ source, bin, signal:controller.signal })), /取消|授权/)
  const deadline = Date.now() + 3000
  let pid
  while (!pid && Date.now() < deadline) {
    pid = Number(await readFile(path.join(source,'listener.pid'),'utf8').catch(() => 0))
    if (!pid) await new Promise(done => setTimeout(done,10))
  }
  assert.ok(pid)
  controller.abort()
  await cancelled
  assert.throws(() => process.kill(pid,0), { code:'ESRCH' })
})

test('native plan, scoped context and verified subscription usage use controls on the same process', async (t) => {
  const f = await fixture(t)
  const account = await accountFor(f)
  const events: AgentEvent[] = [],
    image = path.join(f.source, 'image.png')
  await writeFile(image, 'snapshot')
  const task = {
    account,
    cwd: f.source,
    prompt: 'file',
    permission: 'plan',
    attachments: [{ path: image, mimeType: 'image/png', size: 8 }],
    emit: (e: AgentEvent) => { events.push(e) },
    approve: () => false,
  }
  await run(partial(task))
  const send = JSON.parse((await readFile(path.join(f.source, 'submitted'), 'utf8')).trim())
  assert.equal(send.args[send.args.indexOf('--permission-mode') + 1], 'plan')
  assert.equal(
    send.text.find((i: {type: string}) => i.type === 'image').source.data,
    Buffer.from('snapshot').toString('base64'),
  )
  assert.deepEqual(events.find((e) => e.type === 'context')?.value, {
    used: 901,
    limit: 120000,
    model: 'claude-a',
  })
  const { quota } = await import('../desktop/adapters/claude.mts')
  assert.deepEqual(
    (await quota(partial({ account, model: 'claude-sonnet-4' })))!.windows.map((w) => w.remainingPercent),
    [90, 23],
  )
  await assert.rejects(run(partial({ ...task, permission: 'invalid' })), /权限/)
})

test('a group reply and its follow-up reach the Claude CLI as one user message per request', async t => {
  const f = await fixture(t)
  const claude = await accountFor(f)
  const options = { root: path.join(f.source, 'workspace'), adapters: {
    claude: { run: (scope: AgentTask) => run({ ...scope, approve: async () => false }) },
    codex: { async run({ emit }: AgentTask) {
      emit({ type: 'identity', value: 'fixture' })
      emit({ type: 'text', value: '定稿 K9-37：错误率超过 2% 持续五分钟。' })
    } },
  } }
  let ws = new Workspace(partial(options))
  t.after(() => ws.close())
  for (const [tool, metadata] of Object.entries({ claude, codex: { status: 'ready', identity: 'fixture' } })) {
    ws.db.run('INSERT INTO accounts(id,provider,identity,info) VALUES(?,?,?,?)', tool, tool, metadata.identity, JSON.stringify(metadata))
  }
  const writer = await ws.handle('createBot', { accountId: 'codex', name: '作者' })
  const reviewer = await ws.handle('createBot', { accountId: 'claude', name: '评审员' })
  const chatId = await ws.handle('createChat', { kind: 'group', name: '验收群', members: [writer, reviewer] })
  async function send(recipient: string, text: string) {
    const id = await ws.handle('send', { chatId, recipients: [recipient], text })
    await Promise.all(ws.lanes.values())
    const task = ws.db.get('SELECT id,status,error FROM tasks WHERE messageId=?', id)!
    assert.equal(task.status, 'done', String(task.error))
    return ws.db.get('SELECT * FROM messages WHERE taskId=?', task.id!)
  }
  const original = await send(writer, '请制定一条规则')
  await send(reviewer, '评审这条规则')
  await ws.close()
  ws = new Workspace(partial(options))
  await send(reviewer, '将阈值降低一半')
  const frames = (await readFile(path.join(f.source, 'submitted'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
  assert.equal(frames.length, 2)
  assert.ok(frames[0].text.includes(original!.text) && frames[0].text.includes('作者'))
  assert.ok(frames[1].text.endsWith('将阈值降低一半'))
  assert.equal(frames[1].args[frames[1].args.indexOf('--resume') + 1], frames[0].args[frames[0].args.indexOf('--session-id') + 1])
})

test('Claude generates the first title through a native control and tolerates an older CLI', async t => {
  const f = await fixture(t)
  const account = await accountFor(f)
  const description = 'Review subscription usage across two accounts and compare the reset times.'
  for (const supported of [true, false]) {
    if (!supported) await writeFile(path.join(f.source, 'no-titles'), '')
    const events: AgentEvent[] = []
    await run(partial({ account, cwd: f.source, prompt: 'request', titleRequest: () => description,
      emit: event => { events.push(event) }, approve: () => false }))
    assert.deepEqual(events.flatMap(e => e.type === 'title' ? [e.value] : []), supported ? ['Trace subscription usage'] : [])
    assert.ok(events.some(e => e.type === 'text'))
  }
  const sent = (await readFile(path.join(f.source, 'titles'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(sent, Array(2).fill({ subtype: 'generate_session_title', description, persist: false }))
})

test('Claude edits mode auto-approves workspace file edits while guarding secrets, outside paths, and plan mode', async t => {
  const f = await fixture(t)
  const account = await accountFor(f)
  const workspaceDir = path.join(f.source, 'work')
  await mkdir(workspaceDir, { recursive: true })

  const runToolCheck = async (permission: string, tool_name: string, input: { file_path: string; }) => {
    await writeFile(
      path.join(f.source, 'stream-fixture.json'),
      JSON.stringify({
        frames: [
          {
            type: 'control_request',
            request_id: 'ask-edit',
            request: { subtype: 'can_use_tool', tool_name, input },
          },
        ],
        afterClose: [],
      }),
    )
    let approvals = 0
    const events: AgentEvent[] = []
    await run(partial({
      account,
      cwd: workspaceDir,
      permission,
      prompt: 'edit test',
      emit: (e) => { events.push(e) },
      approve: async () => {
        approvals++
        return false
      },
    }))
    const text = events
      .filter((e) => e.type === 'text')
      .map((e) => e.value)
      .join('')
    return { approvals, text }
  }

  // Workspace file edit in edits mode -> auto-allowed without approve()
  const safeEdit = await runToolCheck('edits', 'Edit', {
    file_path: path.join(workspaceDir, 'app.js'),
  })
  assert.equal(safeEdit.approvals, 0)
  assert.equal(safeEdit.text, 'part1allow')

  // .env secret file in edits mode -> still prompts approve()
  const envEdit = await runToolCheck('edits', 'Write', {
    file_path: path.join(workspaceDir, '.env.local'),
  })
  assert.equal(envEdit.approvals, 1)
  assert.equal(envEdit.text, 'part1deny')

  // Outside workspace file in edits mode -> still prompts approve()
  const outsideEdit = await runToolCheck('edits', 'Edit', {
    file_path: path.join(f.source, 'outside.js'),
  })
  assert.equal(outsideEdit.approvals, 1)
  assert.equal(outsideEdit.text, 'part1deny')

  // Plan mode -> auto-denies without prompting approve()
  const planEdit = await runToolCheck('plan', 'Edit', {
    file_path: path.join(workspaceDir, 'app.js'),
  })
  assert.equal(planEdit.approvals, 0)
  assert.equal(planEdit.text, 'part1deny')
})


test('Claude full, auto and native settings reach the CLI and preserve the profile permission', async t => {
  const f = await fixture(t)
  const file = path.join(f.source, 'settings.json')
  const contents = JSON.stringify({ permissions: { defaultMode: 'acceptEdits', deny: ['Bash(secret)'] } }, null, 2)
  await writeFile(file, contents)
  const account = await accountFor(f)
  const scope = { account, cwd: f.source, permission: 'native' }
  for (const read of [options, quota, composerActions]) {
    await read(partial(scope))
    assert.equal(await readFile(file, 'utf8'), contents, read.name)
  }
  for (const [permission, expectedMode, approvals] of [
    ['full', 'bypassPermissions', 0], ['auto', 'auto', 1], ['native', undefined, 1],
  ] as const) {
    let asked = 0
    const events: AgentEvent[] = []
    await run(partial({ ...scope, permission, prompt: permission, emit: event => { events.push(event) },
      approve() { asked++; return false } }))
    const { args, appliedPermission } = JSON.parse((await readFile(path.join(f.source, 'submitted'), 'utf8')).trim().split('\n').at(-1)!)
    assert.equal(appliedPermission, expectedMode)
    assert.equal(asked, approvals)
    assert.ok(events.some(event => event.type === 'text' && event.value === (approvals ? 'deny' : 'allow')))
    assert.equal(args.includes('--dangerously-skip-permissions'), permission === 'full')
    assert.equal(args.includes('--permission-mode'), permission === 'auto')
    if (permission === 'auto') assert.equal(args[args.indexOf('--permission-mode') + 1], 'auto')
    if (permission === 'native') {
      assert.equal(args.includes('--safe-mode'), false)
      assert.equal(args[args.indexOf('--setting-sources') + 1], 'user')
    }
    assert.equal(await readFile(file, 'utf8'), contents)
  }
})

test('Claude exposes review only for its verified task and addresses members by stable id', async t => {
  const f = await fixture(t)
  const account = await accountFor(f)
  const invoke = async (reviewDelegation?: ReviewDelegation) => {
    const events: AgentEvent[] = []
    await run(partial({account, cwd:f.source, prompt:'exercise review bridge', reviewDelegation, emit:e => { events.push(e) }}))
    return events.find(e => e.type === 'text')!.value
  }
  assert.equal(await invoke(), 'missing')
  const calls: {args: Assignment, callId: string}[] = []
  const result = await invoke({members:[{id:'reviewer',name:'Codex 评审',provider:'codex'}], async request(args, callId) {
    calls.push({args,callId})
    return {delegationId:'review-1', status:'queued'}
  }})
  assert.notEqual(result, 'missing', 'eligible group turn must install the native review tool')
  const actual = JSON.parse(result)
  assert.equal(actual.tool, 'delegate_to_member')
  assert.match(JSON.stringify(actual.info), /Codex 评审/)
  assert.equal(actual.denied, 403)
  assert.equal(actual.rejected, true)
  assert.deepEqual(calls.map(call => call.args), [{botId:'reviewer',task:'Check the uncommitted change'}])
  assert.equal(typeof calls[0]!.callId, 'string')
  assert.match(actual.first.content[0].text, /review-1/)
  assert.deepEqual(actual.again, actual.first)
  await assert.rejects(fetch(actual.url))
})

test('Claude adds Bot-owned MCP through its verified process without replacing inherited entries',async t=>{
  const f=await fixture(t)
  const account=await accountFor(f)
  const events: AgentEvent[]=[]
  const scope={account,cwd:f.source,prompt:'hello',emit:(event: AgentEvent)=> { events.push(event) },approve:()=>false}
  await writeFile(path.join(f.source,'capture-bot-mcp'),'')
  await run(partial({...scope,ownServers:[{name:'notes',command:'fixture-notes',args:[]},{name:'occupied',url:'http://127.0.0.1:5280/mcp'}]}))
  await run(partial(scope))
  const received=(await readFile(path.join(f.source,'captured-bot-mcp'),'utf8')).trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(received,[{notes:{type:'stdio',command:'fixture-notes',args:[]}}])
  assert.ok(events.some(event => event.type === 'tool' && event.value.includes('同名原生 MCP')))
})

test('Claude preserves normal replies with optional cross-chat dispatch on older native MCP controls', async t => {
  const f = await fixture(t)
  const account = await accountFor(f)
  const tool = {members:[{id:'worker',name:'Worker',modes:['task'] as const}],request: () => assert.fail('unexpected delegation')}
  for (const marker of ['old-mcp-set','old-mcp-status']) {
    const file = path.join(f.source,marker)
    await writeFile(file,'')
    try {
      const events: AgentEvent[] = []
      await run(partial({account,cwd:f.source,prompt:'hello',reviewDelegation:{...tool,crossChat:true},emit:e => { events.push(e) },approve:() => false}))
      assert.ok(events.some(e => e.type === 'text'))
      assert.ok(events.some(e => e.type === 'tool' && e.value.includes('派工工具不可用')))
      await assert.rejects(run(partial({account,cwd:f.source,prompt:'hello',reviewDelegation:tool,emit() {}})),/派发工具/)
    } finally { await rm(file) }
  }
})

test('Claude system default runs the configured API provider through stream-json without subscription attestation', async t => {
  const f = await fixture(t,{loggedIn:true,authMethod:'api_key'},{apiProvider:'custom',apiKeySource:'environment'})
  const old = process.env.ANTHROPIC_API_KEY
  process.env.ANTHROPIC_API_KEY = 'local-fixture'
  t.after(() => { if (old == null) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = old })
  const account = {...f,provider:'claude',managed:false,status:'ready' as const,identity:'native:claude'}
  assert.equal(await inspectNative(account),'signed-in')
  const events: AgentEvent[] = []
  await run(partial({account,cwd:f.source,prompt:'hello',emit:event => { events.push(event) },approve:() => false}))
  const submission = JSON.parse(await readFile(path.join(f.source,'submitted'),'utf8'))
  assert.equal(submission.override,true)
  assert.ok(!submission.args.includes('--safe-mode'))
  assert.ok(events.some(e => e.type === 'identity' && e.key === 'native:claude'))
  assert.ok(events.some(e => e.type === 'text'))
})

test('Claude invokes the native item tool on a Bot turn without other Bot recipients', async t => {
  const f = await fixture(t)
  const account = await accountFor(f)
  const events: AgentEvent[] = [], calls: Record<string, unknown>[] = []
  await run(partial({account, cwd:f.source, prompt:'exercise item bridge', emit:e=> { events.push(e) },
    itemTool:{definition:{name:'bot_item',description:'Read items',inputSchema:{type:'object'}},
      call(args) { calls.push(args); return 'item receipt' }}}))
  assert.deepEqual(calls,[{action:'list'}])
  assert.ok(events.some(e=>e.type==='text' && e.value.includes('item receipt')))
})

test('Claude subscription rejection travels through its native stream with the last blocking reset',async t=>{
  const reset = Math.floor(Date.now()/1000)+3600
  await assert.rejects(observeAgents(t,[
    {type:'rate_limit_event',rate_limit_info:{status:'rejected',rateLimitType:'five_hour',resetsAt:reset}},
    {type:'assistant',error:'rate_limit',api_error:'usage_limit_reached',message:{content:[]}},
    {type:'result',is_error:true,subtype:'error_during_execution',api_error_status:429,result:'request failed'},
  ]),error=>(error as NodeJS.ErrnoException & { code?: unknown }).code==='USAGE_LIMIT_REACHED' && (error as NodeJS.ErrnoException & { resetsAt?: unknown }).resetsAt===reset*1000)
})

test('Claude refuses unconfirmed and occupied plugin servers before submitting, then calls the local proxy',async t=>{
  const f=await fixture(t)
  const account=await accountFor(f)
  const calls:Record<string,unknown>[]=[]
  const invoke=()=>run(partial({account,cwd:f.source,prompt:'exercise plugin',emit:()=>{},
    pluginTool:{definition:{name:'plugin_search',description:'Search',inputSchema:{type:'object'}},
      call(args){calls.push(args);return 'item receipt'}}}))
  for(const marker of ['old-mcp-status','conflicting-mcp','old-mcp-set']){
    const file=path.join(f.source,marker)
    await writeFile(file,'yes')
    await assert.rejects(invoke())
    await rm(file)
    await assert.rejects(stat(path.join(f.source,'submitted')),{code:'ENOENT'})
  }
  await invoke()
  assert.deepEqual(calls,[{query:'orchard'}])
})

test('Claude applies manager instructions once as a system append on new and resumed runs', async t => {
  const f = await fixture(t)
  const account = await accountFor(f)
  const task = {account, cwd:f.source, prompt:'user text', emit() {}, approve:() => false,
    requireWorkerTools:true, workerTools:[{definition:{name:'bot_list'}, call:() => []}],
    reviewDelegation:{members:[], crossChat:true},
  }
  for (const [threadId, managerInstructions] of [[undefined,'manager start'],[session,'manager resume']] as const)
    await run(partial({...task, threadId, managerInstructions}))
  const file = path.join(f.source,'submitted')
  const submitted = await readFile(file,'utf8')
  const calls = submitted.trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(calls.map(r => r.args[r.args.indexOf('--append-system-prompt') + 1]), ['manager start','manager resume'])
  for (const r of calls) {
    assert.equal(r.args.filter((arg: string) => arg === '--append-system-prompt').length, 1)
    assert.equal(r.text, task.prompt)
  }
  assert.ok(calls[1].args.includes('--resume'))
  await writeFile(path.join(f.source,'old-mcp-set'), '')
  await assert.rejects(run(partial({...task, managerInstructions:'must register'})), /Worker/)
  assert.equal(await readFile(file,'utf8'), submitted)
})
