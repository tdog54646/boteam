import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { nextAccount, switchAfterLimit } from '../desktop/account-switch.mts'
import { agentTerminalCommand } from '../desktop/agent-terminal.mts'
import { releaseTerminalProgram } from '../desktop/panel-terminals.mts'
import { Workspace } from '../desktop/workspace.mts'
import type { AgentTask } from '../desktop/adapters/types.mts'
import { partial } from './fixtures/partial.mts'
import { fixtureAdapter } from './fixtures/agent-adapter.mts'

async function fixture(t: TestContext, run?: (task: AgentTask) => Promise<void>) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'boteam-provider-')))
  const seen: AgentTask[] = []
  const adapter = fixtureAdapter({
    inspectNative: async () => 'signed-in',
    async run(task) {
      seen.push(task)
      await task.emit({ type: 'identity', key: task.account.identity, value: task.account.email || 'system' })
      await task.emit({ type: 'session', value: task.threadId || randomUUID() })
      if (run) await run(task)
      else await task.emit({ type:'text', value:'reply from ' + task.account.id })
    },
    async terminal({account, args}) {
      return {command:account.bin, args, env:{PROFILE:account.source}}
    },
  })
  const open = () => new Workspace(partial({
    root, adapters:{codex:adapter,claude:adapter,antigravity:adapter},
    locate: async (provider, source) => ({source:source || join(root,provider),bin:'/bin/'+provider}),
  }))
  const ws = open()
  t.after(async () => {
    if (!ws.closed) await ws.close()
    await rm(root, {recursive:true,force:true})
  })
  const save = (id:string, provider = 'codex', status = 'ready', identity = id) => {
    ws.db.run('INSERT INTO accounts(id,provider,identity,info) VALUES(?,?,?,?)', id,provider,identity,
      JSON.stringify({status,managed:true,email:id+'@example.org',bin:'/bin/'+provider,source:join(root,id)}))
  }
  return { ws, save, open, seen, root, adapter }
}

test('selected login drives ordinary launches, persists per provider and never rebinds a pinned bot', async t => {
  const {ws,save,open,seen} = await fixture(t)
  const provider = 'codex'
  const system = await ws.handle('agentLaunchAccount',{provider})
  save('a')
  save('b')
  save('c','claude')
  const bot = await ws.saveBot({accountId:'a',name:'Pinned'},false)
  await ws.handle('configureProviderAccounts',{action:'select',provider,accountId:'b'})
  assert.equal(await ws.handle('agentLaunchAccount',{provider}),'b')
  assert.equal(await ws.handle('agentLaunchAccount',{provider,systemDefault:true}),system)
  assert.equal(ws.db.account(await ws.handle('agentLaunchAccount',{provider:'claude'})).identity,'native:claude')
  const chatId = await ws.handle('createAgentChat',{provider})
  assert.equal(ws.scopeActor({chatId}).accountId,'b')
  assert.equal(ws.snapshot().chats.find(c=>c.id===chatId)?.accountId,'b')
  await ws.handle('send',{chatId,text:'first'})
  await Promise.all(ws.lanes.values())
  assert.equal(seen[0]?.account.id,'b')
  assert.equal(ws.bot(bot).accountId,'a')
  await assert.rejects(ws.handle('removeAccount',{id:'a',onlyUnbound:true}),/Bot/)
  assert.equal(ws.bot(bot).accountId,'a')
  await ws.close()
  const reopened = open()
  try {
    assert.equal(await reopened.handle('agentLaunchAccount',{provider}),'b')
    await reopened.handle('configureProviderAccounts',{action:'select',provider,accountId:null})
    assert.equal(await reopened.handle('agentLaunchAccount',{provider}),system)
    assert.equal(reopened.bot(bot).accountId,'a')
  } finally { await reopened.close() }
})

test('settings reject foreign, unavailable, gateway, forged and stale selections without partial writes', async t => {
  const {ws,save} = await fixture(t)
  save('a')
  save('b','codex','login')
  save('other','claude')
  save('gateway','claude','ready','gateway:remote')
  const provider = 'codex'
  await ws.handle('configureProviderAccounts',{action:'select',provider,accountId:'a'})
  for (const accountId of ['other','b','unknown']) {
    await assert.rejects(ws.handle('configureProviderAccounts',{action:'select',provider,accountId}))
  }
  await assert.rejects(ws.handle('configureProviderAccounts',{action:'select',provider:'claude',accountId:'gateway'}))
  await assert.rejects(ws.handle('configureProviderAccounts',{action:'select',provider:'__proto__',accountId:null}))
  await assert.rejects(ws.handle('configureProviderAccounts',{action:'order',provider,accountIds:['a','a']}))
  await assert.rejects(ws.handle('configureProviderAccounts',{action:'order',provider,accountIds:['a']}))
  await assert.rejects(ws.handle('configureProviderAccounts',{action:'pause',provider,accountId:'other',paused:true}))
  await assert.rejects(ws.handle('configureProviderAccounts',{action:'automatic',enabled:'yes'} as never))
  assert.equal(await ws.handle('agentLaunchAccount',{provider}),'a')
  assert.equal(ws.snapshot().agentSettings.providerAccounts?.automatic,false)
  assert.equal(ws.snapshot().accounts.some(a=>'credentialSource' in a),false)
})

test('ordering and pauses survive a launch, manual selection of a paused account is allowed and removal resets selection',async t=>{
  const {ws,save} = await fixture(t)
  const provider = 'codex'
  save('a')
  save('b')
  await ws.handle('configureProviderAccounts',{action:'order',provider,accountIds:['b','a']})
  await ws.handle('configureProviderAccounts',{action:'pause',provider,accountId:'b',paused:true})
  await ws.handle('configureProviderAccounts',{action:'select',provider,accountId:'b'})
  await ws.handle('note',{id:'b',note:'Work'})
  await ws.handle('configureProviderAccounts',{action:'automatic',enabled:true})
  await ws.handle('setAgentSettings',{permission:'ask'})
  const state = ws.snapshot().agentSettings.providerAccounts!
  assert.deepEqual(state.order.codex,['b','a'])
  assert.deepEqual(state.paused.codex,['b'])
  assert.equal(state.selected.codex,'b')
  assert.equal(state.automatic,true)
  assert.equal(ws.db.account(await ws.handle('agentLaunchAccount',{provider})).note,'Work')
  await ws.handle('removeAccount',{id:'b'})
  const current = ws.snapshot().agentSettings.providerAccounts!
  assert.ok(!current.selected.codex)
  assert.deepEqual(current.order.codex,['a'])
  assert.ok(!current.paused.codex?.length)
  assert.equal(ws.db.account(await ws.handle('agentLaunchAccount',{provider})).identity,'native:codex')
})

const reset = () => Date.now() + 3600_000
function limited(at: number | null = reset()) {
  return Object.assign(new Error('Subscription limit reached'),{code:'USAGE_LIMIT_REACHED',resetsAt:at})
}
async function runTurn(ws:Workspace, chatId:string, text = 'test request') {
  await ws.handle('send',{chatId,text})
  while (ws.lanes.size) await Promise.all(ws.lanes.values())
  return ws.snapshot().tasks.filter(task => task.chatId === chatId).at(-1)!
}

test('a manual selection waits for the active reply, hands its history to a fresh isolated session and reuses it later', async t=>{
  const start = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>()
  const {ws,save,seen} = await fixture(t,async task=>{
    if (task.account.id === 'old') {
      start.resolve()
      await finish.promise
    }
    await task.emit({type:'text',value:'output-' + task.account.id})
  })
  const provider = 'codex'
  save('old')
  save('new')
  await ws.handle('configureProviderAccounts',{action:'select',provider,accountId:'old'})
  const chatId = await ws.handle('createAgentChat',{provider})
  const first = runTurn(ws,chatId,'first message')
  await start.promise
  try {
    await ws.handle('configureProviderAccounts',{action:'select',provider,accountId:'new'})
    assert.equal(seen[0]?.signal.aborted,false)
    assert.equal(seen.length,1)
  } finally { finish.resolve() }
  assert.equal((await first).accountId,'old')
  const second = await runTurn(ws,chatId,'follow up')
  assert.equal(second.status,'done',second.error)
  assert.equal(second.accountId,'new')
  assert.equal(second.events.find(e=>e.label==='account-switch')?.status,'manual')
  assert.equal(seen[1]?.threadId,null)
  assert.match(seen[1]!.prompt,/first message/)
  assert.match(seen[1]!.prompt,/output-old/)
  assert.match(seen[1]!.prompt,/follow up$/)
  const id = ws.snapshot().nativeThreads.find(thread=>thread.chatId===chatId)?.threadId
  assert.ok(id)
  assert.equal((await runTurn(ws,chatId,'third')).status,'done')
  assert.equal(seen[2]?.threadId,id)
  assert.equal(seen[2]?.prompt,'third')
})

test('a verified subscription stop skips unusable accounts, prefers fresh quota, wraps in order and continues one reply', async t=>{
  const at = reset()
  const {ws,save,seen} = await fixture(t, async task=>{
    if (task.account.id === 'a') {
      await task.emit({type:'text',value:'first half'})
      throw limited(at)
    }
    await task.emit({type:'text',value:'last half'})
  })
  for (const id of ['a','b','c','d','e','f']) save(id)
  save('other','claude')
  save('expired','codex','login')
  const provider = 'codex'
  await ws.handle('configureProviderAccounts',{action:'select',provider,accountId:'a'})
  await ws.handle('configureProviderAccounts',{action:'pause',provider,accountId:'b',paused:true})
  await ws.handle('configureProviderAccounts',{action:'order',provider,accountIds:['e','f','a','expired','b','c','d']})
  await ws.handle('configureProviderAccounts',{action:'automatic',enabled:true})
  for (const id of ['b','d','e','f']) ws.composer.recordQuota(id, {scope:'account',windows:[
    {minutes:300,remainingPercent:70,resetsAt:at},
    {minutes:10080,remainingPercent:id==='d'?0:80,resetsAt:at},
  ]})
  const chatId = await ws.handle('createAgentChat',{provider})
  const done = await runTurn(ws,chatId,'a unique user request')
  assert.equal(done.status,'done',done.error)
  assert.deepEqual(seen.map(task=>task.account.id),['a','e'])
  assert.equal(done.accountId,'e')
  assert.equal(done.identity,'e@example.org')
  const notice=done.events.find(e=>e.label==='account-switch')
  assert.equal(notice?.status,'limit')
  assert.equal(notice?.kind,'meta')
  assert.ok(!JSON.stringify(notice).includes('e@example.org'))
  assert.match(seen[1]!.prompt,/a unique user request/)
  assert.match(seen[1]!.prompt,/first half/)
  assert.equal(seen[1]!.threadId,null)
  const state = ws.snapshot()
  assert.equal(state.tasks.length,1)
  assert.deepEqual(state.messages.map(m=>m.text),['a unique user request','first half\n\nlast half'])
  assert.equal(state.agentSettings.providerAccounts?.selected.codex,'e')
  assert.equal(state.agentSettings.providerAccounts?.cooldowns.find(c=>c.accountId==='a')?.until,at)
  assert.equal(ws.db.get<{accountId:string}>('SELECT accountId FROM threads WHERE chatId=?',chatId)?.accountId,'e')
})

test('without an eligible account a stop stays resumable and does not cycle back to the system default', async t=>{
  const {ws,save,seen} = await fixture(t,async()=>{throw limited(null)})
  const provider = 'claude'
  await ws.handle('agentLaunchAccount',{provider})
  save('a',provider)
  save('b',provider)
  await ws.handle('configureProviderAccounts',{action:'select',provider,accountId:'a'})
  await ws.handle('configureProviderAccounts',{action:'automatic',enabled:true})
  const chatId = await ws.handle('createAgentChat',{provider})
  const task = await runTurn(ws,chatId)
  assert.deepEqual(seen.map(task=>task.account.id),['a','b'])
  assert.equal(task.status,'quota')
  assert.equal(task.accountId,'b')
  assert.equal(task.usageLimit?.queued,false)
  assert.ok(ws.snapshot().agentSettings.providerAccounts!.cooldowns.every(c=>c.estimated && c.until>Date.now()+4*3600_000))
})

test('ordinary throttling, disabled automation and fixed bot bindings never trigger an account switch',async t=>{
  const {ws,save,seen} = await fixture(t,async task=>{
    if(task.prompt === 'overload') throw new Error('429 server busy')
    throw limited()
  })
  const provider = 'codex'
  save('a')
  save('b')
  await ws.handle('configureProviderAccounts',{action:'select',provider,accountId:'a'})
  const chatId = await ws.handle('createAgentChat',{provider})
  assert.equal((await runTurn(ws,chatId)).status,'quota')
  await ws.handle('configureProviderAccounts',{action:'automatic',enabled:true})
  const second = await ws.handle('createAgentChat',{provider})
  assert.equal((await runTurn(ws,second,'overload')).status,'failed')
  const bot = await ws.saveBot({accountId:'a',name:'fixed'},false)
  const direct = await ws.handle('createChat',{kind:'direct',members:[bot]})
  assert.equal((await runTurn(ws,direct)).status,'quota')
  assert.equal(await ws.handle('agentLaunchAccount',{provider}),'a')
  assert.deepEqual(seen.map(t=>t.account.id),['a','a','a'])
})

test('two simultaneous limits on the same login coalesce to one choice, preserving both conversations',async t=>{
  const gate = Promise.withResolvers<void>()
  let entered = 0
  const {ws,save,seen} = await fixture(t, async task=>{
    if(task.account.id === 'a') {
      if (++entered === 2) gate.resolve()
      await gate.promise
      throw limited()
    }
    await task.emit({type:'text',value:'finished'})
  })
  const provider = 'antigravity'
  for (const id of ['a','b','c']) save(id,provider)
  await ws.handle('configureProviderAccounts',{action:'select',provider,accountId:'a'})
  await ws.handle('configureProviderAccounts',{action:'automatic',enabled:true})
  const chats = await Promise.all([1,2].map(()=>ws.handle('createAgentChat',{provider})))
  const replies = await Promise.all(chats.map(chat=>runTurn(ws,chat)))
  assert.deepEqual(replies.map(t=>[t.status,t.accountId]),[['done','b'],['done','b']])
  assert.deepEqual(seen.map(t=>t.account.id),['a','a','b','b'])
  assert.equal(await ws.handle('agentLaunchAccount',{provider}),'b')
})

test('standalone terminals keep their start profile until exit, protect it from removal and use the selection on restart',async t=>{
  const {ws,save,root} = await fixture(t)
  const provider = 'codex'
  save('one')
  save('two')
  const select = (accountId:string|null) => ws.handle('configureProviderAccounts',{action:'select',provider,accountId})
  await select('one')
  const id = await ws.handle('createLocalAgentTerminal',{provider})
  const start = () => agentTerminalCommand(ws,id,'agent:codex',()=>undefined,root)
  const first = await start()
  assert.ok('env' in first)
  assert.equal(first.env.PROFILE,join(root,'one'))
  await select('two')
  await assert.rejects(ws.handle('removeAccount',{id:'one'}))
  const retained = partial<import('../shared/panel-commands.mts').TerminalSession>({id:'running'})
  assert.deepEqual(await agentTerminalCommand(ws,id,null,()=>retained,root),{session:retained})
  await releaseTerminalProgram(first)
  await ws.handle('removeAccount',{id:'one'})
  const second = await start()
  assert.ok('env' in second)
  assert.equal(second.env.PROFILE,join(root,'two'))
  await releaseTerminalProgram(second)
  await select(null)
  const native = await start()
  assert.ok('env' in native)
  assert.equal(native.env.PROFILE,undefined)
})

test('Claude Agent Teams inherits the Claude account and keeps the teams environment', async t=>{
  const {ws,save,root} = await fixture(t)
  save('work','claude')
  await ws.handle('configureProviderAccounts',{action:'select',provider:'claude',accountId:'work'})
  const id = await ws.handle('createLocalAgentTerminal',{provider:'claude-agent-teams'})
  const command = await agentTerminalCommand(ws,id,null,()=>undefined,root)
  assert.ok('env' in command)
  assert.equal(command.env.PROFILE,join(root,'work'))
  assert.equal(command.env.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS,'1')
  assert.ok(command.args.includes('--teammate-mode'))
  await releaseTerminalProgram(command)
})

test('local logins append in authorization order, reauthentication preserves the alias and rejects another identity',async t=>{
  const {ws,adapter} = await fixture(t)
  const provider = 'codex'
  let identity = 'a'
  adapter.login = async()=>{}
  adapter.detect = async()=>({status:'ready',identity,email:identity+'@example.org'})
  adapter.prepare = async({candidate})=>({source:candidate.source,identity:candidate.identity,status:'ready',managed:true})
  const a = await ws.handle('login',{provider})
  await ws.handle('note',{id:a,note:'Personal'})
  identity = 'b'
  const b = await ws.handle('login',{provider})
  await assert.rejects(ws.handle('login',{accountId:a}))
  identity = 'a'
  assert.equal(await ws.handle('login',{accountId:a}),a)
  assert.equal(ws.db.account(a).note,'Personal')
  assert.deepEqual(ws.snapshot().agentSettings.providerAccounts?.order.codex,[a,b])
  await ws.handle('configureProviderAccounts',{action:'order',provider,accountIds:[b,a]})
  identity = 'c'
  const c = await ws.handle('login',{provider})
  assert.deepEqual(ws.snapshot().agentSettings.providerAccounts?.order.codex,[b,a,c])
})

test('turning off Claude usage cancels background probes, guards pending results and leaves session reports available',async t=>{
  const {ws,save,adapter} = await fixture(t)
  save('a','claude')
  const start = Promise.withResolvers<AbortSignal>(), done = Promise.withResolvers<void>()
  let probes = 0
  adapter.quota = async ({signal})=>{
    probes++
    start.resolve(signal)
    await done.promise
    return {scope:'account',windows:[{minutes:300,remainingPercent:20,resetsAt:reset()}]}
  }
  const read = ()=>ws.handle('settingsAccountQuota',{accountId:'a',force:true})
  const pending = read()
  const signal = await start.promise
  await ws.handle('configureProviderAccounts',{action:'claudeUsage',enabled:false})
  done.resolve()
  assert.equal(signal.aborted,true)
  assert.equal(await pending,null)
  assert.equal(await read(),null)
  assert.equal(probes,1)
  assert.equal(ws.snapshot().quotas.length,0)
  ws.composer.recordQuota('a',{scope:'account',windows:[{minutes:300,remainingPercent:12,resetsAt:reset()}]})
  assert.equal(ws.snapshot().quotas.length,1)
  await ws.handle('configureProviderAccounts',{action:'claudeUsage',enabled:true})
  assert.equal((await read())?.windows[0]?.remainingPercent,20)
})

test('a queued follow-up starts on the login selected by the previous turn, with no extra hop',async t=>{
  const start = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
  const {ws,save,seen} = await fixture(t,async task=>{
    if (task.account.id==='one') {start.resolve(); await release.promise; throw limited()}
    await task.emit({type:'text',value:'done'})
  })
  const provider = 'codex'
  for (const id of ['one','two','three']) save(id)
  await ws.handle('configureProviderAccounts',{action:'order',provider,accountIds:['one','two','three']})
  await ws.handle('configureProviderAccounts',{action:'select',provider,accountId:'one'})
  await ws.handle('configureProviderAccounts',{action:'automatic',enabled:true})
  const chatId = await ws.handle('createAgentChat',{provider})
  await ws.handle('send',{chatId,text:'initial'})
  await start.promise
  try { await ws.handle('send',{chatId,text:'queued follow-up'}) } finally {release.resolve()}
  while (ws.lanes.size) await Promise.all(ws.lanes.values())
  assert.deepEqual(seen.map(task=>task.account.id),['one','two','two'])
  assert.deepEqual(ws.snapshot().tasks.map(task=>[task.status,task.accountId]),[['done','two'],['done','two']])
  assert.equal(seen[2]?.prompt,'queued follow-up')
  assert.ok(seen[2]?.threadId)
})

for (const backup of [true,false]) test('a signed-out destination before execution '+(backup?'is skipped':'leaves the original wait intact'),async t=>{
  const {ws,save,adapter} = await fixture(t)
  const provider='claude'
  const ids = backup?['a','b','c']:['a','b']
  for (const id of ids) save(id,provider)
  await ws.handle('configureProviderAccounts',{action:'select',provider,accountId:'a'})
  await ws.handle('configureProviderAccounts',{action:'automatic',enabled:true})
  const attempts:string[] = []
  adapter.run = async task=>{
    const id = task.account.id
    attempts.push(id)
    if (id==='b') throw Object.assign(new Error('Token expired'),{authExpired:true})
    await task.emit({type:'identity',key:id,value:id+'@example.org'})
    await task.emit({type:'session',value:task.threadId || 'thread-'+id})
    if (id==='a' && !task.threadId) throw limited()
    await task.emit({type:'text',value:'ok'})
  }
  const chatId = await ws.handle('createAgentChat',{provider})
  const task = await runTurn(ws,chatId)
  assert.deepEqual(attempts,ids)
  assert.equal(task.status,backup?'done':'quota')
  assert.equal(task.accountId,backup?'c':'a')
  assert.equal(ws.snapshot().agentSettings.providerAccounts?.selected[provider],task.accountId)
  assert.equal(ws.db.account('b').status,'login')
  if (!backup) {
    await ws.handle('continueUsageLimit',{taskId:task.id,endedAt:task.usageLimit!.endedAt})
    await Promise.all(ws.lanes.values())
    assert.equal(ws.snapshot().tasks[0]?.status,'done')
    assert.deepEqual(attempts,['a','b','a'])
  }
})

test('an explicit manual choice wins over a delayed usage stop, even when automation is on',async t=>{
  const start = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
  const {ws,save,seen} = await fixture(t,async()=>{
    start.resolve(); await release.promise; throw limited()
  })
  const provider = 'codex'
  for (const id of ['a','b','c']) save(id)
  await ws.handle('configureProviderAccounts',{action:'select',provider,accountId:'a'})
  await ws.handle('configureProviderAccounts',{action:'automatic',enabled:true})
  const chatId = await ws.handle('createAgentChat',{provider})
  const result = runTurn(ws,chatId)
  await start.promise
  try {await ws.handle('configureProviderAccounts',{action:'select',provider,accountId:'c'})}
  finally {release.resolve()}
  assert.equal((await result).status,'quota')
  assert.equal(seen.length,1)
  assert.equal(await ws.handle('agentLaunchAccount',{provider}),'c')
})

test('a confirmed one-time switch can continue a saved wait after restart, with the original prompt and attachment',async t=>{
  const {ws,save,open,seen} = await fixture(t,async task=>{
    if (task.account.id==='a') { await task.emit({type:'text',value:'part one'}); throw limited() }
    await task.emit({type:'text',value:'part two'})
  })
  const provider='codex'
  for (const id of ['a','b','c']) save(id)
  await ws.handle('configureProviderAccounts',{action:'select',provider,accountId:'a'})
  const chatId = await ws.handle('createAgentChat',{provider})
  const added = await ws.attachments.add(chatId,[{name:'notes.txt',text:'test attachment contents'}])
  await ws.handle('send',{chatId,text:'read the notes',attachmentIds:added.map(entry=>entry.id)})
  await Promise.all(ws.lanes.values())
  const task = ws.snapshot().tasks[0]!
  assert.equal(task.status,'quota')
  assert.equal(task.usageLimit?.next?.id,'b')
  const payload = {taskId:task.id,endedAt:task.usageLimit!.endedAt,switchTo:'b'}
  await ws.close()
  const reopened = open()
  try {
    await assert.rejects(reopened.handle('continueUsageLimit',{...payload,endedAt:0}))
    await assert.rejects(reopened.handle('continueUsageLimit',{...payload,switchTo:'c'}))
    await reopened.handle('configureProviderAccounts',{action:'pause',provider,accountId:'b',paused:true})
    await assert.rejects(reopened.handle('continueUsageLimit',payload))
    await reopened.handle('configureProviderAccounts',{action:'pause',provider,accountId:'b',paused:false})
    assert.equal(await reopened.handle('agentLaunchAccount',{provider}),'a')
    await reopened.handle('continueUsageLimit',payload)
    await Promise.all(reopened.lanes.values())
    const snapshot = reopened.snapshot()
    assert.equal(snapshot.tasks[0]?.status,'done',snapshot.tasks[0]?.error)
    assert.deepEqual(seen.map(task=>task.account.id),['a','b'])
    assert.match(seen[1]!.prompt,/read the notes/)
    assert.match(seen[1]!.prompt,/test attachment contents/)
    assert.match(seen[1]!.prompt,/part one/)
    assert.ok(seen[1]!.attachments?.[0]?.path.endsWith('notes.txt'))
    assert.equal(snapshot.messages.at(-1)!.text,'part one\n\npart two')
    assert.equal(snapshot.agentSettings.providerAccounts?.automatic,false)
    assert.equal(snapshot.agentSettings.providerAccounts?.selected.codex,'b')
  } finally {await reopened.close()}
})

test('terminal switching policies affect only matching standalone CLIs and require explicit consent to interrupt active work',async t=>{
  const {ws,save,root} = await fixture(t)
  const provider = 'claude'
  for (const id of ['a','b']) save(id,provider)
  const configure = (p:import('../shared/provider-accounts.mts').ProviderAccountChange)=>ws.handle('configureProviderAccounts',p)
  await configure({action:'select',provider,accountId:'a'})
  await assert.rejects(configure({action:'running',provider:'codex',mode:'restart'}))
  await assert.rejects(configure({action:'running',provider,mode:'invalid'} as never))
  const chatId = await ws.handle('createLocalAgentTerminal',{provider})
  const launch = await agentTerminalCommand(ws,chatId,null,()=>undefined,root)
  assert.ok('env' in launch)
  let restarted=0
  launch.onReady?.(()=>{restarted++},()=>{})
  assert.equal(ws.snapshot().agentSettings.providerAccounts?.terminals?.[0]?.chatId,chatId)
  assert.equal(ws.snapshot().agentSettings.providerAccounts?.running.claude,'ask')
  await configure({action:'select',provider,accountId:'b',terminals:'keep'})
  assert.equal(restarted,0)
  await configure({action:'select',provider,accountId:'a'})
  await configure({action:'running',provider,mode:'restart'})
  await configure({action:'select',provider,accountId:'b'})
  assert.equal(restarted,0,'without a confirmed idle session, wait for explicit confirmation')
  await configure({action:'select',provider,accountId:'a'})
  await configure({action:'select',provider,accountId:'b',terminals:'restart'})
  assert.equal(restarted,1)
  await releaseTerminalProgram(launch)
  assert.equal(ws.snapshot().agentSettings.providerAccounts?.terminals?.length,0)
})

test('a PTY message cannot switch by itself, a fresh exhausted window selects the next login, and no tool input is replayed',async t=>{
  const {ws,save,adapter,root} = await fixture(t)
  const provider='codex'
  for (const id of ['a','b']) save(id)
  await ws.handle('configureProviderAccounts',{action:'select',provider,accountId:'a'})
  await ws.handle('configureProviderAccounts',{action:'automatic',enabled:true})
  let probes=0
  adapter.quota = async ()=>({scope:'account',windows:[{minutes:300,remainingPercent:++probes===1?40:0,resetsAt:reset()}]})
  const chatId = await ws.handle('createLocalAgentTerminal',{provider})
  const notices:string[]=[]
  const run = async()=>{
    const launch = await agentTerminalCommand(ws,chatId,null,()=>undefined,root)
    assert.ok('env' in launch)
    launch.onReady!(()=>assert.fail('Unverified conversation cannot restart'),note=>notices.push(note))
    launch.onOutput!('429 server busy')
    await delay(440)
    const paused = probes
    launch.onOutput!("You've hit your usa")
    launch.onOutput!("ge limit")
    await delay(525)
    assert.equal(probes,paused+1)
    await releaseTerminalProgram(launch)
  }
  await run()
  assert.equal(probes,1)
  assert.equal(await ws.handle('agentLaunchAccount',{provider}),'a')
  await run()
  assert.equal(await ws.handle('agentLaunchAccount',{provider}),'b')
  assert.equal(notices.length,1)
})

test('a known idle Claude terminal forks the exact project transcript onto the chosen login, never an arbitrary file',async t=>{
  const {ws,save,root} = await fixture(t)
  const provider='claude'
  for (const id of ['a','b']) save(id,provider)
  await ws.handle('configureProviderAccounts',{action:'select',provider,accountId:'a'})
  const chatId=await ws.handle('createLocalAgentTerminal',{provider})
  const command=await agentTerminalCommand(ws,chatId,null,()=>undefined,root)
  assert.ok('env' in command)
  const sessionId=command.args[command.args.indexOf('--session-id')+1]
  assert.ok(sessionId)
  const directory=join(root,'a','projects',root.replace(/[^a-zA-Z0-9]/g,'-'))
  await mkdir(directory,{recursive:true})
  const path=join(directory,sessionId+'.jsonl')
  await writeFile(path,JSON.stringify({type:'assistant',sessionId,cwd:root,message:{stop_reason:'end_turn'}})+'\n')
  let resume:import('../desktop/panel-terminals.mts').TerminalContinuation|undefined
  command.onReady!(value=>{resume=value},()=>{})
  await ws.handle('configureProviderAccounts',{action:'running',provider,mode:'restart'})
  await ws.handle('configureProviderAccounts',{action:'select',provider,accountId:'b'})
  assert.equal(resume?.session,sessionId)
  await releaseTerminalProgram(command)
  const next=await agentTerminalCommand(ws,chatId,null,()=>undefined,root,resume)
  assert.ok('env' in next)
  assert.equal(next.env.PROFILE,join(root,'b'))
  assert.ok(next.args.includes('--fork-session'))
  assert.equal(next.args[next.args.indexOf('--resume')+1],path)
  assert.notEqual(next.args[next.args.indexOf('--session-id')+1],sessionId)
  await releaseTerminalProgram(next)
  await writeFile(path,JSON.stringify({type:'assistant',sessionId:randomUUID(),cwd:root,message:{stop_reason:'end_turn'}})+'\n')
  await assert.rejects(agentTerminalCommand(ws,chatId,null,()=>undefined,root,resume),/不可用/)
})

test('a custom system connection that reports a limit cannot hand off to subscription accounts, even after restart',async t=>{
  const {ws,open,save,adapter}=await fixture(t)
  save('backup')
  const started:string[]=[]
  adapter.run=async task=>{
    started.push(task.account.id)
    await task.emit({type:'identity',key:task.account.identity,value:'API',skipAccountSwitch:true})
    await task.emit({type:'session',value:'thread-id'})
    throw limited()
  }
  await ws.handle('configureProviderAccounts',{action:'automatic',enabled:true})
  const chatId=await ws.handle('createAgentChat',{provider:'codex'})
  const stopped=await runTurn(ws,chatId)
  assert.equal(stopped.status,'quota')
  assert.equal(started.length,1)
  assert.equal(stopped.usageLimit?.next,undefined)
  await ws.close()
  const reopened=open()
  try {
    await assert.rejects(reopened.handle('continueUsageLimit',{taskId:stopped.id,endedAt:stopped.usageLimit!.endedAt,switchTo:'backup'}))
    assert.equal(reopened.snapshot().agentSettings.providerAccounts?.selected.codex,undefined)
  } finally {await reopened.close()}
})

test('a stopped chat distinguishes missing, paused, signed out and spent backups',async t=>{
  const {ws,save}=await fixture(t,async()=>{throw limited()})
  const provider='codex'
  save('a')
  const change=(accountId:string,paused:boolean)=>ws.handle('configureProviderAccounts',{action:'pause',provider,accountId,paused})
  await ws.handle('configureProviderAccounts',{action:'select',provider,accountId:'a'})
  await ws.handle('configureProviderAccounts',{action:'automatic',enabled:true})
  const chatId=await ws.handle('createAgentChat',{provider})
  await runTurn(ws,chatId)
  const stopped=()=>ws.snapshot().tasks.at(-1)?.usageLimit
  assert.equal(stopped()?.reason,'only')
  save('b')
  await change('b',true)
  assert.equal(stopped()?.reason,'paused')
  save('c',provider,'login')
  assert.equal(stopped()?.reason,'sign-in')
  await change('b',false)
  ws.composer.recordQuota('b',{scope:'account',windows:[{minutes:300,remainingPercent:0,resetsAt:reset()}]})
  assert.equal(stopped()?.reason,'spent')
  ws.composer.recordQuota('b',{scope:'account',windows:[{minutes:300,remainingPercent:52,resetsAt:reset()}]})
  assert.equal(stopped()?.next?.id,'b')
  assert.ok(!stopped()?.reason)
})

for (const changed of [false,true]) test('a saved account resets earlier than the stopped login, '+
  (changed?'a later pause cancels the handoff':'the correct turn continues after restart'),async t=>{
  const now=Date.now(),first=now+120_000,last=now+3600_000
  t.mock.timers.enable({apis:['Date'],now})
  const {ws,save,seen,open}=await fixture(t,async task=>{
    if (Date.now()<first) throw limited(task.account.id==='a'?first:last)
    await task.emit({type:'text',value:'continued'})
  })
  const provider='codex'
  save('a')
  save('b')
  await ws.handle('configureProviderAccounts',{action:'select',provider,accountId:'a'})
  await ws.handle('configureProviderAccounts',{action:'automatic',enabled:true})
  const chatId=await ws.handle('createAgentChat',{provider})
  const task=await runTurn(ws,chatId,'recover this exact request')
  assert.equal(task.status,'quota')
  assert.deepEqual(seen.map(a=>a.account.id),['a','b'])
  assert.equal(task.usageLimit?.resetsAt,first)
  assert.equal(task.usageLimit?.automatic,true)
  await ws.close()
  const reopened=open()
  try {
    assert.equal(reopened.snapshot().tasks.at(-1)?.usageLimit?.resetsAt,first)
    if (changed) await reopened.handle('configureProviderAccounts',{action:'pause',provider,accountId:'a',paused:true})
    t.mock.timers.setTime(first+20_000)
    await reopened.usageLimits.tick()
    while (reopened.lanes.size) await Promise.all(reopened.lanes.values())
    const state=reopened.snapshot()
    assert.equal(state.tasks.length,1)
    const latest=state.tasks.at(-1)!
    if (changed) {
      assert.equal(latest.usageLimit?.resetsAt,last)
      assert.equal(latest.status,'quota')
      assert.equal(seen.length,2)
    } else {
      assert.equal(latest.status,'done',latest.error)
      assert.equal(latest.accountId,'a')
      assert.deepEqual(seen.map(a=>a.account.id),['a','b','a'])
      assert.match(seen.at(-1)!.prompt,/recover this exact request/)
    }
  } finally {await reopened.close()}
})

test('a same-account retry that hits a limit again restores the request, task progress and attachments before switching',async t=>{
  const {ws,save,seen}=await fixture(t,async task=>{
    if (task.account.id==='one') {
      if (!task.threadId) {
        await task.emit({type:'text',value:'first response'})
        await task.emit({type:'tool',kind:'command',value:'existing side effect completed'})
      }
      throw limited()
    }
    await task.emit({type:'text',value:'continued once'})
  })
  const provider='codex'
  save('one')
  await ws.handle('configureProviderAccounts',{action:'select',provider,accountId:'one'})
  await ws.handle('configureProviderAccounts',{action:'automatic',enabled:true})
  const chatId=await ws.handle('createAgentChat',{provider})
  const files=await ws.attachments.add(chatId,[{name:'user-data.txt',text:'required attachment'}])
  await ws.handle('send',{chatId,text:'required user prompt',attachmentIds:files.map(f=>f.id)})
  await Promise.all(ws.lanes.values())
  const stopped=ws.snapshot().tasks.at(-1)!
  assert.equal(stopped.status,'quota')
  save('two')
  await ws.handle('continueUsageLimit',{taskId:stopped.id,endedAt:stopped.usageLimit!.endedAt})
  while (ws.lanes.size) await Promise.all(ws.lanes.values())
  assert.deepEqual(seen.map(s=>s.account.id),['one','one','two'])
  assert.equal(seen[1]!.prompt,'Continue where you left off.')
  for (const phrase of ['required user prompt','required attachment','first response','existing side effect completed'])
    assert.ok(seen.at(-1)!.prompt.includes(phrase),phrase)
  assert.equal(seen.at(-1)!.attachments?.length,seen[0]!.attachments?.length)
  assert.equal(ws.snapshot().tasks.length,1)
  assert.equal(ws.snapshot().messages.at(-1)?.text,'first response\n\ncontinued once')
})

test('a system login cannot rotate to an alias unless a different workspace was established',async t=>{
  const {ws,save}=await fixture(t)
  const provider='codex'
  const id=await ws.handle('agentLaunchAccount',{provider,systemDefault:true})
  save('mirror')
  save('other')
  const account=ws.db.account(id)
  const email='MIRROR@example.org'
  const proofs=new Map([[id,{key:'payer1',email}]])
  const source={account,model:'gpt-5',identity:email,subscription:(key:string)=>proofs.get(key)}
  await ws.handle('configureProviderAccounts',{action:'order',provider,accountIds:['mirror','other']})
  assert.equal(nextAccount(ws.db,source)?.id,'other','an unprobed copy must not consume a retry')
  assert.equal(nextAccount(ws.db,{...source,identity:'Codex · 本机 CLI'})?.id,'other','PTY identity can come from the subscription')
  proofs.set('mirror',{key:'payer2',email})
  assert.equal(nextAccount(ws.db,source)?.id,'mirror','two verified workspaces under one email are distinct')
  proofs.set('mirror',{key:'payer1',email})
  const settings=await ws.handle('configureProviderAccounts',{action:'automatic',enabled:true})
  const at=reset()
  assert.equal(switchAfterLimit(ws.db,source,at,settings.revision)?.id,'other')
  const cooldown=ws.snapshot().agentSettings.providerAccounts?.cooldowns.find(c=>c.accountId==='mirror')
  assert.equal(cooldown?.until,at,'a verified alias shares the exhausted payer’s cooldown after a restart')
  assert.equal(nextAccount(ws.db,{account:ws.db.account('other'),model:'gpt-5'}),undefined)
})

test('automatic terminal restart uses only an adapter-confirmed destination and stops if the user types',async t=>{
  const {ws,save,adapter,root}=await fixture(t)
  const provider='codex'
  save('a')
  save('b')
  await ws.handle('configureProviderAccounts',{action:'automatic',enabled:true})
  adapter.quota=async()=>({scope:'account',windows:[{minutes:300,remainingPercent:0,resetsAt:reset()}]})
  const chatId=await ws.handle('createLocalAgentTerminal',{provider})
  const resume={source:join(root,'b'),session:randomUUID(),turn:randomUUID()}
  const received:unknown[]=[]
  const moves:string[]=[]
  const restarts:import('../desktop/panel-terminals.mts').TerminalContinuation[]=[]
  let enter:()=>void
  adapter.terminal=async({account,args,resumeLimit,trackUsage})=>{
    assert.ok(trackUsage)
    received.push(resumeLimit)
    return {command:account.bin,args,env:{},handoff:async(target,current)=>{
      moves.push(target.id)
      if (moves.length===1) enter()
      return current()?resume:undefined
    }}
  }
  for (const expected of [0,1]) {
    await ws.handle('configureProviderAccounts',{action:'select',provider,accountId:'a'})
    const terminal=await agentTerminalCommand(ws,chatId,null,()=>undefined,root)
    assert.ok('env' in terminal)
    enter=()=>terminal.onInput!()
    terminal.onReady?.(binding=>{if(binding) restarts.push(binding)},()=>{})
    terminal.onOutput?.('You’ve hit your usage limit.')
    for (let i=0;i<50 && moves.length<=expected;i++) await delay(20)
    assert.equal(restarts.length,expected)
    await releaseTerminalProgram(terminal)
  }
  assert.deepEqual(moves,['b','b'])
  assert.equal(restarts[0]?.accountId,'b')
  assert.equal(restarts[0]?.session,resume.session)
  const moved=await agentTerminalCommand(ws,chatId,null,()=>undefined,root,restarts[0])
  assert.ok('env' in moved)
  assert.deepEqual(received,[undefined,undefined,resume])
  await releaseTerminalProgram(moved)
  await ws.handle('configureProviderAccounts',{action:'select',provider,accountId:'a'})
  await assert.rejects(agentTerminalCommand(ws,chatId,null,()=>undefined,root,restarts[0]),/终端账户/)
})

test('Antigravity keeps shared Gemini windows separate from third-party model quotas',async t=>{
  const {ws,save,adapter}=await fixture(t)
  const provider='antigravity'
  for (const id of ['a','b','c']) save(id,provider)
  const spent={minutes:300,remainingPercent:0,resetsAt:reset(),group:'Gemini Models',shared:true,modelFamily:'gemini'}
  const room={minutes:10080,remainingPercent:79,resetsAt:reset(),group:'Third Party Models',shared:true,modelFamily:'other'}
  adapter.quota=async()=>({scope:'model',model:'opaque-1',windows:[spent],
    related:[{scope:'model',model:'opaque-2',windows:[room]}]})
  await ws.handle('configureProviderAccounts',{action:'order',provider,accountIds:['a','b','c']})
  await ws.handle('settingsAccountQuota',{accountId:'b',modelFamily:'all'})
  assert.equal(ws.snapshot().quotas.filter(q=>q.accountId==='b').length,2)
  const account=ws.db.account('a')
  assert.equal(nextAccount(ws.db,{account,model:'claude-opus'})?.id,'b')
  assert.equal(nextAccount(ws.db,{account,model:'gemini-flash'})?.id,'c')
  assert.equal(nextAccount(ws.db,{account,model:'opaque-2'})?.id,'b')
  assert.equal(nextAccount(ws.db,{account,model:'opaque-1'})?.id,'c')
})

test('a monthly Codex window blocks the payer and keeps its own reset time',async t=>{
  const {ws,save}=await fixture(t)
  save('a')
  save('b')
  const at=reset()
  ws.composer.recordQuota('b',{scope:'account',windows:[{minutes:43200,remainingPercent:0,resetsAt:at}]})
  const source={account:ws.db.account('a'),model:'gpt-5'}
  assert.equal(nextAccount(ws.db,source),undefined)
  assert.equal(ws.snapshot().quotas.find(q=>q.accountId==='b')?.windows[0]?.resetsAt,at)
})

test('Claude Fable has a separate weekly limit and a shared five-hour window',async t=>{
  const {rateLimits}=await import('../services/claude-gateway/rate-limits.mts')
  const {ws,save}=await fixture(t)
  const provider='claude'
  const report={rate_limits_available:true,rate_limits:{
    seven_day:{utilization:18},five_hour:{utilization:3},seven_day_fable:{utilization:100},
  }}
  save('a',provider);save('b',provider)
  const model='claude-fable-5'
  const account=ws.db.account('a')
  const fable=rateLimits(report,model)
  assert.equal(fable?.scope,'model')
  assert.equal(fable?.windows.at(-1)?.remainingPercent,0)
  ws.composer.recordQuota('b',fable)
  assert.equal(nextAccount(ws.db,{account,model:'claude-opus'})?.id,'b')
  assert.equal(nextAccount(ws.db,{account,model:'fable-5'}),undefined)
  report.rate_limits.five_hour.utilization=100
  ws.composer.recordQuota('b',rateLimits(report,model))
  assert.equal(nextAccount(ws.db,{account,model:'claude-sonnet'}),undefined)
})

test('official sign-in links stay in the initiating window and expire on cancel without entering a snapshot',async t=>{
  const {ws,adapter}=await fixture(t)
  const owner=partial<Electron.BrowserWindow>({isDestroyed:()=>false})
  const other=partial<Electron.BrowserWindow>({isDestroyed:()=>false})
  const opened:string[]=[],copied:string[]=[]
  Object.assign(ws.accounts,{openUrl:async (url:string)=>{opened.push(url)}})
  const grant='https://auth.openai.com/oauth/authorize?response_type=code&client_id=cli&redirect_uri='+
    encodeURIComponent('http://localhost:8999/auth/callback')+'&state=unique-fixture&code_challenge=challenge&code_challenge_method=S256'
  const start=Promise.withResolvers<void>()
  const requestId=randomUUID()
  const copy=async (value:string)=>!!copied.push(value)
  const link=(owner:Electron.BrowserWindow,action:'copy'|'open'|'ready')=>ws.accounts.loginLink({requestId,action},owner,copy)
  adapter.login=async({signal,openUrl,offerLink})=>{
    for(const invalid of [grant.replace('openai.com','openai.com.example.org'),grant.replace('localhost','example.org'),
      grant+'&access_token=not-a-link',grant+'&redirect_uri=https://example.org',grant.replace('https://','http://')]) {
      offerLink?.(invalid)
      assert.equal(await link(owner,'ready'),false)
    }
    await openUrl(grant)
    start.resolve()
    await new Promise<void>((_,reject)=>signal!.addEventListener('abort',()=>reject(Error('cancelled')),{once:true}))
  }
  const login=ws.accounts.login({requestId,provider:'codex'},owner)
  const stop=assert.rejects(login)
  await Promise.race([start.promise,login.then(()=>assert.fail('login should be waiting'))])
  assert.equal(await link(owner,'ready'),true)
  assert.equal(await link(other,'copy'),false)
  assert.equal(await link(other,'open'),false)
  assert.equal(await link(owner,'copy'),true)
  assert.equal(await link(owner,'open'),true)
  assert.deepEqual(opened,[grant,grant])
  assert.deepEqual(copied,[grant])
  assert.doesNotMatch(JSON.stringify(ws.snapshot()),/unique-fixture|code_challenge/)
  assert.ok(ws.accounts.cancelLogin({requestId},owner))
  assert.equal(await link(owner,'copy'),false)
  await stop
  assert.equal(await link(owner,'ready'),false)
})
