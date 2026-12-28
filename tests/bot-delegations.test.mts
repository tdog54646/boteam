import type { AgentTask, ReviewDelegation } from '../desktop/adapters/types.mts'
import type { Payload } from '../shared/ipc.mts'
import { partial } from './fixtures/partial.mts'
import type { WorkspaceTask } from './fixtures/task.mts'
import { fixtureAdapter } from './fixtures/agent-adapter.mts'
import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Workspace} from '../desktop/workspace.mts'

test('the private owner can dispatch only to the Bot named in an explicit assignment on this turn', async t => {
  const root = await mkdtemp(join(tmpdir(),'boteam-private-mentions-'))
  const calls: ({ botId: string | undefined; chatId: string | undefined; threadId: string | null | undefined; members: string[] | undefined; })[] = []
  let cc: string, other: string, newlyAssigned
  let checkTargetRestriction = false
  const adapter = fixtureAdapter({async run({bot,account,chatId,threadId,reviewDelegation,emit}: WorkspaceTask) {
    calls.push({botId:bot.id,chatId,threadId,members:reviewDelegation?.members!.map(member => member.id)})
    emit({type:'identity',key:account.identity,value:bot.name})
    emit({type:'session',value:threadId || randomUUID()})
    // Reproduce a model that attempts to delegate whenever BoTeam exposes the tool.
    if (reviewDelegation?.crossChat) {
      if (checkTargetRestriction)
        await assert.rejects(async () => reviewDelegation.request!({botId:other,task:'不应派给这个 Bot'},'wrong-target'))
      await reviewDelegation.request!({botId:cc,task:'计算 37 × 19'},'to-cc')
      const queued = ws.snapshot()
      const [assignment] = queued.botDelegations
      newlyAssigned = [assignment!.childStatus, queued.chats.find(chat => chat.id === assignment!.childChatId)!.unread]
    }
    emit({type:'text',value:bot.id===cc ? '703' : '我是 codex'})
  }})
  const ws = new Workspace({root,adapters:{codex:adapter,claude:adapter}})
  t.after(async () => { await ws.close(); await rm(root,{recursive:true,force:true}) })
  for (const provider of ['codex','claude'])
    ws.db.run('INSERT INTO accounts(id,provider,identity,info) VALUES(?,?,?,?)',provider,provider,provider,'{"status":"ready"}')
  const owner = await ws.handle('createBot',{name:'codex',accountId:'codex'})
  cc = await ws.handle('createBot',{name:'cc',accountId:'claude'})
  other = await ws.handle('createBot',{name:'其他人',accountId:'claude'})
  const home = await ws.handle('botHome',{id:owner})
  const files = await ws.handle('botFiles',{id:owner})
  await ws.handle('botSaveFiles',{id:owner,revision:files.revision,soul:'示例：请把算术派给 @cc。',memory:''})
  const drain = async () => {
    while (ws.lanes.size) await Promise.all(ws.lanes.values())
    assert.deepEqual(ws.db.all("SELECT error FROM tasks WHERE status<>'done'"),[])
  }
  const mention = {chatId:home,recipients:[owner],mentionedBotIds:[cc],text:'@cc 你是谁'}
  const first = await ws.handle('send',mention)
  await drain()
  assert.deepEqual(calls.map(call => [call.botId,call.members]),[[owner,undefined]])
  assert.equal(ws.snapshot().botDelegations.length,0)
  assert.equal(ws.snapshot().chats.some(chat => chat.sideBotId===cc),false)
  assert.deepEqual(ws.snapshot().tasks.filter(task => task.messageId===first).map(task => task.botId),[owner])

  checkTargetRestriction = true
  await ws.handle('send',{...mention,text:'请把这道题派给 @cc：37 × 19 等于多少？'})
  await drain()
  const [assignment] = ws.snapshot().botDelegations
  assert.deepEqual(newlyAssigned, ['queued', true])
  assert.equal(ws.snapshot().botDelegations.length,1)
  assert.equal(assignment!.sourceChatId,home)
  assert.equal(assignment!.childBotId,cc)
  assert.ok(assignment!.resumeTaskId)
  // Answering, even from the recipient of a real dispatch, is not an item mutation.
  assert.deepEqual(ws.botProfiles.items.list(cc,assignment!.childChatId),[])
  assert.deepEqual(calls.slice(1).map(call => [call.chatId,call.botId,call.members]),[
    [home,owner,[cc]], [assignment!.childChatId,cc,undefined], [home,owner,undefined],
  ])
  assert.equal(calls[3]!.threadId,calls[1]!.threadId)
  await ws.handle('send',mention)
  await drain()
  assert.equal(calls.at(-1)!.members,undefined)
  assert.equal(ws.snapshot().botDelegations.length,1)

  const group = await ws.handle('botCreateGroup',{name:'牛',members:[owner,cc],replyMode:{kind:'bot',botId:owner}})
  const groupMessage = await ws.handle('send',{...mention,chatId:group,recipients:[cc]})
  await drain()
  assert.deepEqual(ws.snapshot().tasks.filter(task => task.messageId===groupMessage).map(task => task.botId),[cc])
})

test('a private dispatch respects the source approval setting on each recipient adapter', async t => {
  const root = await mkdtemp(join(tmpdir(),'boteam-approved-dispatch-'))
  let targets: string[]
  const actual: ((string | undefined)[])[] = []
  const run = async (scope: WorkspaceTask) => {
    scope.emit({type:'identity',key:scope.account.identity,value:scope.bot.name})
    scope.emit({type:'session',value:scope.threadId || randomUUID()})
    if (scope.prompt.endsWith('请把权限核查分别派给 Worker 和 Reviewer。')) {
      await scope.reviewDelegation!.requestBatch!(targets.map(botId => ({botId,task:'record permission'})),'approval-batch')
    } else if (scope.prompt.endsWith('record permission')) actual.push([scope.account.provider,scope.permission])
    scope.emit({type:'text',value:'done'})
  }
  const ws = new Workspace({root,adapters:{
    codex:fixtureAdapter({run,permissionModes:['ask','native','default']}),
    claude:fixtureAdapter({run,permissionModes:['default','edits','plan']}),
  }})
  t.after(async () => { await ws.close(); await rm(root,{recursive:true,force:true}) })
  const make = async (provider: string,name: string,permission: string) => {
    ws.db.run('INSERT OR IGNORE INTO accounts(id,provider,identity,info) VALUES(?,?,?,?)',provider,provider,provider,'{"status":"ready"}')
    const id = await ws.handle('createBot',{name,accountId:provider})
    await ws.handle('setDefaultPermission',{botId:id,permission,expected:null})
    return id
  }
  const owner = await make('codex','Owner','ask')
  targets = [await make('codex','Worker','native'),await make('claude','Reviewer','edits')]
  const chatId = await ws.handle('botHome',{id:owner})
  await ws.handle('send',{chatId,recipients:[owner],text:'请把权限核查分别派给 Worker 和 Reviewer。'})
  while (ws.lanes.size) await Promise.all(ws.lanes.values())
  assert.deepEqual(actual.sort(),[['claude','default'],['codex','ask']])
})

test('a private native turn delegates to independent Bot chats and resumes its original thread once', async t => {
  const root = await mkdtemp(join(tmpdir(),'boteam-native-dispatch-'))
  const calls: (WorkspaceTask & {session:string})[] = []
  let targets: string[], source
  const adapter = fixtureAdapter({async run(scope: WorkspaceTask) {
    const session = scope.threadId || randomUUID()
    calls.push({...scope,session})
    scope.emit({type:'identity',key:scope.account.identity,value:scope.bot.name})
    scope.emit({type:'session',value:session})
    if (scope.prompt.endsWith('dispatch two tasks')) {
      assert.ok(scope.reviewDelegation)
      const assignments = targets.map((botId: string,i: number) => ({botId,task:'assignment '+i}))
      const first = await scope.reviewDelegation.requestBatch!(assignments,'batch')
      assert.deepEqual(await scope.reviewDelegation.requestBatch!(assignments.toReversed(),'batch'),first)
      return
    }
    assert.equal(scope.reviewDelegation,undefined)
    if (scope.bot.id === targets[1]) {
      scope.emit({type:'text',value:'unfinished worker notes'})
      throw new Error('worker failed')
    }
    if (scope.bot.id === targets[0]) {
      scope.emit({type:'text',value:'Checking the assignment first.',itemId:'before-tool'})
      scope.emit({type:'tool',value:'Inspect',kind:'command'})
    }
    scope.emit({type:'text',value:'result from '+scope.bot.name,itemId:'after-tool'})
  }})
  const options = {root,adapters:{codex:adapter},locate:async () => ({bin:process.execPath,source:root})}
  let ws = new Workspace(partial(options))
  t.after(async () => { await ws.close(); await rm(root,{recursive:true,force:true}) })
  const accountId = await ws.handle('agentLaunchAccount',{provider:'codex'})
  targets = await Promise.all(['Fern','Pine'].map(name => ws.handle('createBot',{name,accountId})))
  source = await ws.handle('createChat',{kind:'agent',provider:'codex'})
  const queue = ws.queueTask.bind(ws)
  ws.queueTask = async (task,...args) => {
    if (task.chatId!==source || !ws.botDelegations.relation(task.id)?.resumeTaskId) return queue(task,...args)
  }
  await ws.handle('send',{chatId:source,text:'dispatch two tasks'})
  while (ws.lanes.size) await Promise.all([...ws.lanes.values()])
  assert.equal(calls.length,3)
  const resumeId = ws.snapshot().botDelegations[0]!.resumeTaskId
  assert.equal(ws.snapshot().tasks.find(task => task.id===resumeId)!.status,'queued')
  await ws.close()
  ws = new Workspace(partial(options))
  while (ws.lanes.size) await Promise.all([...ws.lanes.values()])
  assert.equal(calls.length,4)
  const [parent,...rest] = calls
  const continuation = rest.pop()
  assert.ok(parent && continuation)
  assert.equal(parent.bot.id,'agent:codex')
  assert.equal(continuation.bot.id,parent.bot.id)
  assert.equal(continuation.threadId,parent.session)
  assert.equal(continuation.chatId,source)
  assert.match(continuation.prompt,/result from Fern/)
  assert.match(continuation.prompt,/worker failed/)
  const deliveries: {botId: string; assignment: string; result: string}[] = JSON.parse(continuation.prompt.split('\n').at(-1)!)
  assert.deepEqual(deliveries.map(({botId,assignment}) => [botId,assignment]),
    targets.map((botId,i) => [botId,'assignment '+i]))
  assert.equal(deliveries[0]!.result,'result from Fern')
  assert.doesNotMatch(continuation.prompt,/unfinished worker notes|Checking the assignment first/)
  const workerMessage = ws.snapshot().messages.find(m => m.botId === targets[0] && m.taskId)!
  assert.match(workerMessage.text,/Checking the assignment first/)
  assert.equal(new Set(rest.map(turn => turn.chatId)).size,2)
  const state = ws.snapshot()
  for (const turn of rest) {
    assert.notEqual(turn.chatId,source)
    const destination = state.chats.find(chat => chat.id === turn.chatId)!
    assert.equal(destination.sideBotId,turn.bot.id)
    assert.match(destination.name,/派工 · assignment/)
    const instruction = state.messages.find(message => message.chatId===turn.chatId && message.text.startsWith('assignment'))!
    assert.deepEqual([instruction.author,instruction.botId,instruction.name],['system',null,'Codex'])
  }
  assert.ok(state.botDelegations.every(row => row.resumeTaskId===resumeId))
  await ws.close()
  ws = new Workspace(partial(options))
  while (ws.lanes.size) await Promise.all([...ws.lanes.values()])
  assert.equal(calls.length,4)
})

test('a Bot home dispatch resumes a queued child on restart and cancellation ignores a late sibling result', async t => {
  const root = await mkdtemp(join(tmpdir(),'boteam-dispatch-restart-'))
  const gate = Promise.withResolvers<void>()
  const started = Promise.withResolvers<AgentTask>()
  const calls: (WorkspaceTask & {session:string})[] = []
  let owner: string, target: string, stopTarget: string, home
  const adapter = fixtureAdapter({async run(scope: WorkspaceTask) {
    const session = scope.threadId || randomUUID()
    calls.push({...scope,session})
    scope.emit({type:'identity',key:scope.account.identity,value:scope.bot.name})
    scope.emit({type:'session',value:session})
    if (scope.prompt.endsWith('请把两个核算任务分别派给 Quick 和 Slow。')) {
      assert.equal(scope.reviewDelegation!.members!.some(member => member.id===owner),false)
      await scope.reviewDelegation!.requestBatch!([
        {botId:target,task:'completed assignment'},{botId:stopTarget,task:'blocked assignment'},
      ],'private-home')
    } else if (scope.bot.id===stopTarget) {
      started.resolve(scope)
      await gate.promise
      scope.emit({type:'text',value:'late result'})
    } else if (scope.bot.id===target) {
      scope.emit({type:'text',value:'saved result'})
    }
  }})
  const options = {root,adapters:{codex:adapter},locate:async () => ({bin:process.execPath,source:root})}
  let ws = new Workspace(partial(options))
  t.after(async () => { gate.resolve(); await ws.close(); await rm(root,{recursive:true,force:true}) })
  const accountId = await ws.handle('agentLaunchAccount',{provider:'codex'})
  owner = await ws.handle('createBot',{name:'Owner',accountId})
  target = await ws.handle('createBot',{name:'Quick',accountId})
  stopTarget = await ws.handle('createBot',{name:'Slow',accountId})
  home = await ws.handle('botHome',{id:owner})
  const queue = ws.queueTask.bind(ws)
  ws.queueTask = async (task,...args) => {
    if (task.bot.id!==stopTarget) return queue(task,...args)
  }
  await ws.handle('send',{chatId:home,recipients:[owner],text:'请把两个核算任务分别派给 Quick 和 Slow。'})
  while (ws.lanes.size) await Promise.all([...ws.lanes.values()])
  const rows = () => ws.snapshot().botDelegations
  assert.deepEqual(rows().map(row => row.childStatus),['done','queued'])
  assert.equal(rows()[0]!.resumeTaskId,null)
  await ws.close()
  ws = new Workspace(partial(options))
  const slow = await started.promise
  assert.equal(calls.filter(call => call.bot.id===target).length,1)
  await ws.handle('cancel',{taskId:rows()[0]!.parentTaskId})
  assert.equal(slow.signal.aborted,true)
  gate.resolve()
  while (ws.lanes.size) await Promise.all([...ws.lanes.values()])
  assert.deepEqual(rows().map(row => row.childStatus),['done','interrupted'])
  assert.equal(rows().every(row => row.stopped && !row.resumeTaskId),true)
  assert.equal(ws.snapshot().messages.some(message => message.text==='late result'),false)
  await ws.close()
  ws = new Workspace(partial(options))
  assert.equal(ws.lanes.size,0)
  assert.equal(calls.filter(call => call.bot.id===owner).length,1)
})

test('restart fails a queued child missing run settings and recovers the remaining assignments', async t => {
  const root = await mkdtemp(join(tmpdir(),'boteam-dispatch-legacy-settings-'))
  const calls: (string | undefined)[] = []
  const adapter = fixtureAdapter({async run({bot,account,threadId,prompt,reviewDelegation,emit}: WorkspaceTask) {
    calls.push(bot.id)
    emit({type:'identity',key:account.identity,value:bot.name})
    emit({type:'session',value:threadId || randomUUID()})
    if (prompt.endsWith('dispatch two tasks'))
      await reviewDelegation!.requestBatch!(targets.map(botId => ({botId,task:'check assignment'})),'batch')
    emit({type:'text',value:'done'})
  }})
  const options = {root,adapters:{codex:adapter},locate:async () => ({bin:process.execPath,source:root})}
  let ws = new Workspace(partial(options))
  t.after(async () => { await ws.close(); await rm(root,{recursive:true,force:true}) })
  const accountId = await ws.handle('agentLaunchAccount',{provider:'codex'})
  const targets = await Promise.all(['Fern','Pine'].map(name => ws.handle('createBot',{name,accountId})))
  const chatId = await ws.handle('createChat',{kind:'agent',provider:'codex'})
  const queue = ws.queueTask.bind(ws)
  ws.queueTask = async (task,...args) => {
    if (!targets.includes(task.bot.id)) return queue(task,...args)
  }
  await ws.handle('send',{chatId,text:'dispatch two tasks'})
  while (ws.lanes.size) await Promise.all(ws.lanes.values())
  const rows = ws.snapshot().botDelegations
  assert.deepEqual(rows.map(row => row.childStatus),['queued','queued'])
  ws.db.run("UPDATE tasks SET runSettings='{}' WHERE id=?",rows[0]!.childTaskId)
  await ws.close()
  ws = new Workspace(partial(options))
  while (ws.lanes.size) await Promise.all(ws.lanes.values())
  assert.deepEqual(ws.snapshot().botDelegations.map(row => row.childStatus),['failed','done'])
  const failed = ws.db.get('SELECT error,startedAt,completedAt FROM tasks WHERE id=?',rows[0]!.childTaskId)!
  assert.ok(typeof failed.error === 'string')
  assert.match(failed.error,/运行设置/)
  assert.equal(failed.startedAt,null)
  assert.ok(failed.completedAt)
  assert.deepEqual(calls,['agent:codex',targets[1],'agent:codex'])
})

test('a queued dispatch refuses a rebound target and reports the failure to a legacy private owner', async t => {
  const root = await mkdtemp(join(tmpdir(),'boteam-dispatch-rebound-'))
  const calls: AgentTask[] = []
  let target: string
  const adapter = fixtureAdapter({async run(scope: WorkspaceTask) {
    calls.push(scope)
    scope.emit({type:'identity',key:scope.account.identity,value:scope.bot.name})
    scope.emit({type:'session',value:scope.threadId || randomUUID()})
    if (scope.prompt.endsWith('请把核对清单的任务交给 Target。')) {
      await scope.reviewDelegation!.request!({botId:target,task:'assignment'},'binding-check')
      scope.emit({type:'text',value:'Queued'})
    }
  }})
  const options = {root,adapters:{codex:adapter},locate:async () => ({bin:process.execPath,source:root})}
  let ws = new Workspace(partial(options))
  t.after(async () => { await ws.close(); await rm(root,{recursive:true,force:true}) })
  const accountId = await ws.handle('agentLaunchAccount',{provider:'codex'})
  const sourceBot = await ws.handle('createBot',{name:'Owner',accountId})
  target = await ws.handle('createBot',{name:'Target',accountId})
  const chatId = await ws.handle('createChat',{kind:'direct',members:[sourceBot]})
  const queue = ws.queueTask.bind(ws)
  ws.queueTask = async (task,...args) => {
    if (task.bot.id!==target) return queue(task,...args)
  }
  await ws.handle('send',{chatId,recipients:[sourceBot],text:'请把核对清单的任务交给 Target。'})
  while (ws.lanes.size) await Promise.all([...ws.lanes.values()])
  const child = ws.snapshot().botDelegations[0]!
  assert.equal(child.childStatus,'queued')
  // Simulate a restored workspace whose queued task still points at the old binding.
  ws.db.run('INSERT INTO accounts(id,provider,identity,info) VALUES(?,?,?,?)',
    'rebound','codex','new-identity',JSON.stringify({status:'ready'}))
  ws.db.run('UPDATE bots SET accountId=? WHERE id=?','rebound',target)
  await ws.close()
  ws = new Workspace(partial(options))
  while (ws.lanes.size) await Promise.all([...ws.lanes.values()])
  assert.equal(calls.length,2)
  assert.equal(calls[1]!.bot.id,sourceBot)
  assert.match(calls[1]!.prompt,/接单 Bot 的账号已变更/)
  assert.equal(ws.snapshot().botDelegations[0]!.childStatus,'failed')
})

test('explicit collaboration in an ordinary draft and an existing Bot chat reaches the source actor, with one scoped mode', async t => {
  const root = await mkdtemp(join(tmpdir(),'boteam-collaboration-routing-'))
  const calls: ({ bot: string; chatId: string | undefined; permission: string | undefined; tool: ReviewDelegation | undefined; prompt: string; })[] = []
  const adapter = fixtureAdapter({
    permissionModes:['default','ask','read-only'],
    async run({bot,chatId,account,threadId,prompt,reviewDelegation,permission,emit}: WorkspaceTask) {
      emit({type:'identity',key:account.identity,value:bot.name})
      emit({type:'session',value:threadId || randomUUID()})
      calls.push({bot:bot.id,chatId,permission,tool:reviewDelegation,prompt})
      if (reviewDelegation && ['agent:codex',owner].includes(bot.id) && !prompt.includes('skip-tool-marker')) {
        // Exercise the native default when the model omits mode.
        await reviewDelegation.request!({botId:worker,task:'Return a verdict on the supplied proposal.'},randomUUID())
      }
      emit({type:'text',value:'Delivery by '+bot.name})
    },
  })
  const ws = new Workspace(partial({root,adapters:{codex:adapter},locate:async () => ({bin:process.execPath,source:root})}))
  t.after(async () => {await ws.close(); await rm(root,{recursive:true,force:true})})
  const accountId = await ws.handle('agentLaunchAccount',{provider:'codex'})
  const owner = await ws.handle('createBot',{name:'Owner',accountId})
  await ws.handle('botConfigure',{id:owner,proactiveDelegation:false})
  const worker = await ws.handle('createBot',{name:'Fern',accountId})
  const home = await ws.handle('botHome',{id:owner})
  const draft = {id:randomUUID(),kind:'agent',provider:'codex',members:[]}
  const drain = async () => {
    while (ws.lanes.size) await Promise.all(ws.lanes.values())
    assert.deepEqual(ws.db.all("SELECT error FROM tasks WHERE status<>'done'"),[])
  }

  await ws.handle('sendDraft',{draft,recipients:[worker],mentionedBotIds:[worker],text:'请让 @Fern 审查以下成果：候选方案 Q7'} as Payload<'sendDraft'>)
  await drain()
  assert.deepEqual(calls.map(entry=>entry.bot),['agent:codex',worker,'agent:codex'])
  assert.deepEqual(calls[0]!.tool!.members!.map(bot=>[bot.id,bot.modes]),[[worker,['review']]])
  assert.equal(calls[1]!.permission,'read-only')
  assert.match(calls[1]!.prompt,/候选方案 Q7/)
  const [review] = ws.snapshot().botDelegations
  assert.equal(review!.mode,'review')
  assert.equal(review!.sourceChatId,draft.id)
  assert.equal(review!.childChatId,calls[1]!.chatId)

  await ws.handle('send',{chatId:home,recipients:[owner],text:'请自行选择合适的 Bot 接管当前任务：准备报价 M8'})
  await drain()
  assert.deepEqual(calls.slice(3).map(entry=>entry.bot),[owner,worker,owner])
  assert.deepEqual(calls[3]!.tool!.members!.map(bot=>[bot.id,bot.modes]),[[worker,['handoff']]])
  assert.match(calls[4]!.prompt,/准备报价 M8/)
  assert.equal(ws.snapshot().botDelegations.at(-1)!.mode,'handoff')

  await ws.handle('send',{chatId:home,recipients:[owner],mentionedBotIds:[worker],text:'@Fern 你是谁'})
  await drain()
  assert.equal(calls.at(-1)!.bot,owner)
  assert.equal(calls.at(-1)!.tool,undefined)
  await ws.handle('send',{chatId:draft.id,recipients:[worker],mentionedBotIds:[worker],text:'@Fern 你是谁'})
  await drain()
  assert.equal(calls.at(-1)!.bot,worker)
  assert.equal(calls.at(-1)!.chatId,draft.id)
  assert.equal(ws.snapshot().botDelegations.length,2)

  const missing = await ws.handle('send',{chatId:home,text:'请让 Fern 接管当前任务：skip-tool-marker'})
  while (ws.lanes.size) await Promise.all(ws.lanes.values())
  const missingTask = ws.snapshot().tasks.find(task => task.messageId===missing)!
  assert.equal(missingTask.status,'failed')
  assert.match(missingTask.error,/派工未送达/)
  assert.equal(ws.snapshot().botDelegations.length,2)
})
