import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdtemp, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test, {type TestContext} from 'node:test'
import {Workspace} from '../desktop/workspace.mts'
import {fixtureAdapter} from './fixtures/agent-adapter.mts'
import type {WorkspaceTask} from './fixtures/task.mts'

async function setup(t: TestContext, respond: (turn: WorkspaceTask) => Promise<string> | string, keyless?: string) {
  const root = await mkdtemp(join(tmpdir(),'boteam-collab-'))
  const turns: WorkspaceTask[] = []
  const adapter = fixtureAdapter({
    permissionModes:['default','read-only','ask','full'],
    async run(turn: WorkspaceTask) {
      turns.push(turn)
      const {emit, account, threadId} = turn
      emit({type:'identity',key:keyless===turn.bot.name ? '' : account.identity,value:turn.bot.name})
      emit({type:'session',value:threadId || randomUUID()})
      const value = await respond(turn)
      if (value) emit({type:'text',value})
    },
  })
  const options = {root,adapters:{codex:adapter}}
  let ws = new Workspace(options)
  t.after(async () => {await ws.close(); await rm(root,{recursive:true,force:true})})
  ws.db.run('INSERT INTO accounts(id,provider,identity,info) VALUES(?,?,?,?)','account','codex','coordinator','{"status":"ready"}')
  const create = (name: string) => ws.handle('createBot',{name, accountId:'account'})
  const a = await create('Lead'), b = await create('QA'), c = await create('Dev')
  const home = await ws.handle('botHome',{id:a})
  const group = await ws.handle('botCreateGroup',{name:'Product',members:[a,b,c],replyMode:{kind:'bot',botId:a}})
  return {
    get ws() {return ws}, a,b,c,home,group,turns,create,
    names: () => turns.map(turn => turn.bot.name),
    send: (text: string, recipients: string[] = [], chatId = group) => ws.handle('send',{chatId,recipients,text}),
    async drain(check = true) {
      while (ws.lanes.size) await Promise.all([...ws.lanes.values()])
      if (check) assert.deepEqual(ws.db.all("SELECT error FROM tasks WHERE status<>'done'"),[])
    },
    async restart() {await ws.close(); ws = new Workspace(options)},
  }
}

test('negative instructions remove an addressed Bot from both group recipients and tool candidates', async t => {
  const f = await setup(t, () => 'ok')
  for (const text of ['@Lead 不要派给 @QA','@Lead, do not delegate to @QA']) {
    await f.ws.handle('send',{chatId:f.group,recipients:[f.a,f.b],mentionedBotIds:[f.a,f.b],text})
    await f.drain()
    assert.deepEqual(f.turns.at(-1)?.reviewDelegation?.members?.map(m=>m.id),[f.c])
  }
  assert.deepEqual(f.names(),['Lead','Lead'])
})

test('the current user can refuse all delegation without removing the group responder', async t => {
  const f = await setup(t, () => 'ok')
  for (const text of ['只许你自己处理','不要委派给任何人','Do not delegate this task.']) {
    await f.send(text)
    await f.drain()
    assert.equal(f.turns.at(-1)?.reviewDelegation, undefined)
  }
  await f.send('翻译“不要委派给任何人”')
  await f.drain()
  assert.deepEqual(f.names(),['Lead','Lead','Lead','Lead'])
  assert.equal(f.turns.at(-1)?.reviewDelegation?.members?.length,2)
})

test('an opted-in private coordinator can ask a specialist without an assignment phrase, then resumes only once', async t => {
  const f = await setup(t, async ({bot,reviewDelegation: tool}) => {
    if (bot.name==='Lead' && tool) {
      const member = tool.members?.find(m => m.name==='QA')
      assert.ok(member)
      const assignment = {botId:member.id,mode:'question' as const,task:'复现概率是多少？',reason:'负责导出质量与回归测试'}
      await tool.request!(assignment,'ask')
      await assert.rejects(async()=>tool.request!({...assignment,reason:'换个理由'},'ask'))
      return '正在咨询'
    }
    return bot.name==='QA' ? '约 30%' : '综合结果'
  })
  await f.ws.handle('botConfigure',{id:f.a,proactiveDelegation:true})
  await f.ws.handle('botConfigure',{id:f.b,publicRole:'导出质量与回归测试'})
  await f.send('能确认上次导出的问题吗？',[f.a],f.home)
  await f.drain()
  assert.deepEqual(f.names(),['Lead','QA','Lead'])
  const [initial,answer,resume] = f.turns
  assert.equal(initial?.reviewDelegation?.members?.find(m => m.id===f.b)?.publicRole,'导出质量与回归测试')
  assert.equal(answer?.permission,'read-only')
  assert.equal(answer?.reviewDelegation,undefined)
  assert.equal(resume?.reviewDelegation,undefined)
  assert.ok(resume?.prompt.includes('约 30%'))
  assert.equal(f.ws.snapshot().botDelegations.length,1)
  assert.equal(f.ws.snapshot().botDelegations[0]?.selectionReason,'负责导出质量与回归测试')
  await f.ws.handle('botConfigure',{id:f.a,proactiveDelegation:false})
  await f.send('还有问题吗？',[f.a],f.home)
  await f.drain()
  assert.equal(f.turns.at(-1)?.reviewDelegation,undefined)
})

test('group collaboration can independently enable tracked delegation and final-answer relays', async t => {
  const f = await setup(t, ({bot})=>bot.name==='Lead' ? '请 @QA 补充说明' : '收到')
  await f.ws.handle('botSetGroupReply',{id:f.group,replyMode:{kind:'bot',botId:f.a,proactiveDelegation:false,autoRelay:false}})
  await f.send('先核实')
  await f.drain()
  assert.deepEqual(f.names(),['Lead'])
  await f.ws.handle('botSetGroupReply',{id:f.group,replyMode:{kind:'bot',botId:f.a,autoRelay:true}})
  await f.send('再核实')
  await f.drain()
  assert.deepEqual(f.names(),['Lead','Lead','QA'])
  assert.equal(f.turns.at(-1)?.reviewDelegation,undefined)
  assert.equal(f.turns.at(-1)?.permission,'read-only')
  assert.ok(f.turns.at(-1)?.prompt.includes('再核实'))
  assert.ok(f.turns.at(-1)?.prompt.includes('请 @QA 补充说明'))
})

test('a stopped root cannot hand off again or publish a late relay after restart', async t => {
  const gate = Promise.withResolvers<void>()
  const f = await setup(t,async ({bot})=>{
    if (bot.name==='Lead') return '@QA 看一下'
    await gate.promise
    return '@Dev 用户已停止'
  })
  t.after(()=>gate.resolve())
  await f.ws.handle('botSetGroupReply',{id:f.group,replyMode:{kind:'bot',botId:f.a,autoRelay:true}})
  const messageId = await f.send('只检查')
  await t.waitFor(()=>assert.equal(f.turns.length,2),{timeout:1200})
  const rootTask = f.ws.snapshot().tasks.find(row=>row.messageId===messageId)!
  f.ws.cancel(rootTask.id)
  gate.resolve()
  await f.drain(false)
  assert.deepEqual(f.names(),['Lead','QA'])
  assert.equal(f.ws.snapshot().tasks.find(row=>row.botId===f.b)?.status,'interrupted')
  await f.restart()
  await f.drain(false)
  assert.deepEqual(f.names(),['Lead','QA'])
})

test('only final public prose wakes a member and the same root cannot come back to a participant', async t => {
  const f = await setup(t,({bot,emit})=>{
    if (bot.name==='Lead') {
      emit({type:'text',value:'@Dev 临时进度',itemId:'progress'})
      emit({type:'tool',value:'@Dev 工具结果',kind:'command'})
      return ['> @Dev quote','    @Dev indented','“@Dev” `@Dev`','```','@Dev','```',
        'abc@Dev.com @everyone @全体成员 @Lead @QA请复核，@QA 再确认一下'].join('\n')
    }
    if (bot.name==='QA') return '感谢 @Lead，@Dev 请补充'
    return '@QA 交还给你 @Lead'
  })
  await f.ws.handle('botSetGroupReply',{id:f.group,replyMode:{kind:'bot',botId:f.a,autoRelay:true}})
  await f.send('导出回归')
  await f.drain()
  assert.deepEqual(f.names(),['Lead','QA','Dev'])
  assert.ok(!f.turns[1]?.prompt.includes('临时进度'))
  assert.equal(f.ws.snapshot().tasks.length,3)
  await f.restart()
  await f.drain()
  assert.deepEqual(f.names(),['Lead','QA','Dev'])
})

test('two initial speakers naming the same member create one relay even when the replies race', async t => {
  const f = await setup(t,({bot}) => bot.name==='Dev' ? '@QA @Lead' : '谢谢 @Dev')
  await f.ws.handle('botSetGroupReply',{id:f.group,replyMode:{kind:'mentions',autoRelay:true}})
  await f.send('各说一句',[f.a,f.b])
  await f.drain()
  assert.deepEqual(f.names().sort(),['Dev','Lead','QA'])
  await f.send('新的请求',[f.a])
  await f.drain()
  assert.equal(f.names().filter(n=>n==='Dev').length,2)
})

test('relay excludes paused members, user exclusions, tool-only replies and malformed targets', async t => {
  const f = await setup(t,({emit,prompt})=>{
    if (prompt.includes('工具前')) {
      emit({type:'text',value:'@Dev @QA',itemId:'progress'})
      emit({type:'tool',value:'run',kind:'command'})
      return ''
    }
    return '“@QA” @Dev-tools @everyone `@Dev` @Dev @QA'
  })
  await f.ws.handle('botSetGroupReply',{id:f.group,replyMode:{kind:'bot',botId:f.a,autoRelay:true}})
  await f.send('工具前')
  await f.drain()
  await f.ws.handle('botConfigure',{id:f.c,paused:true})
  await f.send('不要找 QA')
  await f.drain()
  assert.deepEqual(f.names(),['Lead','Lead'])
})

test('a group question binds the intended responder and the formal call wins over duplicate @ mentions', async t => {
  const f = await setup(t, async ({bot,reviewDelegation:tool})=>{
    if (bot.name==='Lead' && tool) {
      assert.deepEqual(tool.members?.map(m=>[m.name,m.modes]),[['QA',['question']]])
      await assert.rejects(async()=>tool.request!({botId:f.b,mode:'task',task:'wrong mode'},'wrong-mode'))
      const request = {botId:f.b,mode:'question' as const,task:'复现条件？',reason:'验证复现条件'}
      const queued = await tool.request!(request,'question')
      assert.deepEqual(await tool.request!(request,'question'),queued)
      return '已咨询 @QA'
    }
    return bot.name==='QA' ? '只在重试后复现' : '综合结论'
  })
  await f.ws.handle('botSetGroupReply',{id:f.group,replyMode:{kind:'bot',botId:f.a,proactiveDelegation:true,autoRelay:true}})
  const messageId = await f.ws.handle('send',{chatId:f.group,recipients:[f.a],mentionedBotIds:[f.a,f.b],
    text:'@Lead 请向 @QA 咨询：怎样复现？'})
  await f.drain()
  assert.deepEqual(f.names(),['Lead','QA','Lead'])
  assert.equal(f.turns[1]?.permission,'read-only')
  assert.equal(f.turns[1]?.reviewDelegation,undefined)
  assert.ok(f.turns.at(-1)?.prompt.includes('只在重试后复现'))
  assert.equal(f.ws.snapshot().groupReviews[0]?.mode,'question')
  assert.equal(f.ws.snapshot().groupReviews[0]?.selectionReason,'验证复现条件')
  assert.equal(f.ws.snapshot().tasks.filter(task=>task.messageId===messageId).length,1)
})

for (const channel of ['private','group']) test(channel+' handoffs transfer ownership once, prevent back edges and wait for the final recipient', async t => {
  const f = await setup(t,async ({bot,reviewDelegation:tool})=>{
    if (bot.name==='Dev') {
      assert.equal(tool,undefined)
      return 'Dev 工作已交付'
    }
    if (!tool) return bot.name==='QA' ? '转达 Dev 工作已交付' : '已向用户汇报'
    if (bot.name==='QA') {
      assert.deepEqual(tool.members?.map(m=>m.name),['Dev'])
      await assert.rejects(async()=>tool.request!({botId:f.a,mode:'handoff',task:'退回'},'invalid'))
    }
    const target = bot.name==='Lead' ? f.b : f.c
    await tool.request!({botId:target,mode:'handoff',task:'请接管修复'},'transfer')
    return '等待下一位交付'
  })
  if (channel==='private') {
    for (const id of [f.a,f.b,f.c]) await f.ws.handle('botConfigure',{id,proactiveDelegation:true})
    await f.send('需要导出业务的负责人处理',[f.a],f.home)
  } else {
    await f.ws.handle('botSetGroupReply',{id:f.group,replyMode:{kind:'bot',botId:f.a,proactiveDelegation:true,autoRelay:true}})
    await f.send('需要导出业务的负责人处理')
  }
  await f.drain()
  assert.deepEqual(f.names(),['Lead','QA','Dev','QA','Lead'])
  assert.ok(f.turns[4]?.prompt.includes('Dev 工作已交付'))
  assert.deepEqual(f.turns[1]?.reviewDelegation?.members?.[0]?.modes,['handoff'])
  assert.match(f.turns[1]!.prompt,/仅可.*handoff/)
  assert.doesNotMatch(f.turns[1]!.prompt,/子任务用 task/)
  assert.doesNotMatch(f.turns[4]!.prompt,/最终回复正文中写 @/)
  assert.deepEqual(f.turns.slice(3).map(turn=>turn.permission),['read-only','read-only'])
  assert.equal(f.ws.db.get('SELECT ownerId FROM collaboration_roots')?.ownerId,f.c)
  assert.equal(f.ws.db.get('SELECT handoffs FROM collaboration_roots')?.handoffs,2)
  await f.restart()
  await f.drain()
  assert.equal(f.turns.length,5)
})

test('one reply over the target limit creates no partial work, and the fourth relay is blocked', async t => {
  let bulk = true
  const f = await setup(t,({bot}) => {
    if (bulk) return '@QA @Dev @Ops @UX'
    return ({Lead:'@QA', QA:'@Dev', Dev:'@Ops', Ops:'@UX'} as Record<string,string>)[bot.name] || 'end'
  })
  const ops = await f.create('Ops'), ux = await f.create('UX')
  await f.ws.handle('editGroup',{id:f.group,members:[f.a,f.b,f.c,ops,ux],
    replyMode:{kind:'bot',botId:f.a,autoRelay:true}})
  await f.send('所有人')
  await f.drain()
  assert.deepEqual(f.names(),['Lead'])
  assert.match(String(f.ws.db.required('SELECT events FROM tasks').events),/上限.*3.*4/)
  bulk = false
  await f.send('只沿一条路径')
  await f.drain()
  assert.deepEqual(f.names(),['Lead','Lead','QA','Dev','Ops'])
  assert.equal(f.ws.db.required('SELECT max(hops) AS hops FROM collaboration_turns').hops,3)
})

test('branches share eight automatic contacts and reserve each reply as a whole', async t => {
  const f = await setup(t,({bot}) => ['Lead','QA','Dev'].includes(bot.name)
    ? ['1','2','3'].map(i=>'@'+bot.name+i).join(' ') : 'end')
  const extras = []
  for (const name of ['Lead','QA','Dev']) for (let i=1;i<=3;i++) extras.push(await f.create(name+i))
  await f.ws.handle('editGroup',{id:f.group,members:[f.a,f.b,f.c,...extras],
    replyMode:{kind:'mentions',autoRelay:true}})
  await f.send('各自说明',[f.a,f.b,f.c])
  await f.drain()
  assert.equal(f.turns.length,9)
  assert.equal(f.ws.db.required('SELECT used FROM collaboration_roots').used,6)
  for (const name of ['Lead','QA','Dev']) assert.ok([1,4].includes(f.names().filter(n=>n.startsWith(name)).length))
})

test('only a saved unstarted relay is replayed, or rejected if its permission changed', async t => {
  const f = await setup(t,({bot})=>bot.name==='Lead' ? '@QA @Dev' : 'done')
  const queue = f.ws.queueTask.bind(f.ws)
  f.ws.queueTask = (task,...args) => task.bot.id===f.a ? queue(task,...args) : Promise.resolve()
  await f.ws.handle('botSetGroupReply',{id:f.group,replyMode:{kind:'bot',botId:f.a,autoRelay:true}})
  await f.send('结论')
  await f.drain(false)
  assert.deepEqual(f.names(),['Lead'])
  assert.equal(f.ws.db.required("SELECT count(*) AS n FROM tasks WHERE status='queued' AND startedAt IS NULL").n,2)
  f.ws.db.run("UPDATE tasks SET runSettings=json_set(runSettings,'$.permission','full') WHERE botId=?",f.c)
  await f.restart()
  await f.drain(false)
  assert.deepEqual(f.names(),['Lead','QA'])
  assert.equal(f.ws.db.required('SELECT status FROM tasks WHERE botId=?',f.c).status,'failed')
  assert.equal(f.turns[1]?.permission,'read-only')
  await f.restart()
  await f.drain(false)
  assert.deepEqual(f.names(),['Lead','QA'])
})

test('a scheduled run and an unbound private mention cannot initiate automatic delegation', async t => {
  const f = await setup(t,()=> '完成')
  await f.ws.handle('botConfigure',{id:f.a,proactiveDelegation:true})
  const id = await f.ws.handle('schedule:save',{name:'日报',prompt:'汇总结果',
    rule:{frequency:'daily',time:'10:15'},botId:f.a})
  await f.ws.handle('schedule:run',{id})
  await f.drain()
  await f.send('@QA 你是谁？',[f.a],f.home)
  await f.drain()
  assert.deepEqual(f.names(),['Lead','Lead'])
  assert.deepEqual(f.turns.map(turn=>!!turn.reviewDelegation),[false,false])
})

for (const scope of ['private','group']) test(scope+' recovers an unstarted intermediate report before returning to the original requester', async t => {
  const f = await setup(t,async ({bot,reviewDelegation:tool}) => {
    if (bot.name==='Dev') return '实际交付'
    if (!tool) return bot.name==='QA' ? '转达实际交付' : '已汇报'
    await tool.request!({botId:bot.name==='Lead' ? f.b : f.c,mode:'handoff',task:'负责导出'},'transfer')
    return '等待结果'
  })
  const queue = f.ws.queueTask.bind(f.ws)
  f.ws.queueTask = (task,...args) => task.bot.id===f.b && f.names().includes('Dev')
    ? Promise.resolve() : queue(task,...args)
  if (scope==='private') {
    for (const id of [f.a,f.b]) await f.ws.handle('botConfigure',{id,proactiveDelegation:true})
    await f.send('查一下',[f.a],f.home)
  } else {
    await f.ws.handle('botSetGroupReply',{id:f.group,replyMode:{kind:'bot',botId:f.a,proactiveDelegation:true}})
    await f.send('查一下')
  }
  await f.drain(false)
  assert.deepEqual(f.names(),['Lead','QA','Dev'])
  await f.restart()
  await f.drain()
  assert.deepEqual(f.names(),['Lead','QA','Dev','QA','Lead'])
  assert.ok(f.turns[4]?.prompt.includes('转达实际交付'))
  await f.restart()
  await f.drain()
  assert.equal(f.turns.length,5)
})

test('a leading group address takes priority over all-members fallback and never silently expands', async t => {
  const f = await setup(t,()=> 'ok')
  await f.ws.handle('botSetGroupReply',{id:f.group,replyMode:{kind:'all',autoRelay:true,proactiveDelegation:true}})
  for (const text of ['@Missing 请看', '@QA，@Missing 请看', '@QA-tool 请看']) {
    await assert.rejects(f.send(text),/成员|点名/)
  }
  await f.send('@QA你怎么看？')
  await f.drain()
  assert.deepEqual(f.names(),['QA'])
  await f.ws.handle('botConfigure',{id:f.b,paused:true})
  await assert.rejects(f.send('@QA 请看'),/暂停|不可用/)
  assert.equal(f.ws.snapshot().tasks.length,1)
})

test('a user veto applies to all contacts, including group relays and name variants', async t => {
  const f = await setup(t,()=> '@QA @Dev')
  await f.ws.handle('botSetGroupReply',{id:f.group,replyMode:{kind:'bot',botId:f.a,autoRelay:true,proactiveDelegation:true}})
  for (const text of ['仅你处理','请自己完成，不要找人','不委派','你自己来','不要 委派','Please handle this yourself.']) {
    await f.send(text)
    await f.drain()
  }
  assert.deepEqual(f.names(),Array(6).fill('Lead'))
  assert.ok(f.turns.every(turn=>!turn.reviewDelegation))
  await f.send('不要联系 @QA、@Dev')
  await f.drain()
  assert.equal(f.turns.length,7)
  await f.send('不要把导出窗口关掉，看看数据')
  await f.drain()
  assert.equal(f.turns.length,10)
})

test('a relay only uses the published member list and needs no credentials or service tools', async t => {
  const f = await setup(t,({bot})=>bot.name==='Lead' ? '感谢 @QA' : '收到')
  await f.ws.handle('botSetGroupReply',{id:f.group,replyMode:{kind:'bot',botId:f.a,autoRelay:true}})
  await f.send('群内讨论')
  await f.drain()
  assert.deepEqual(f.names(),['Lead','QA'])
  assert.equal(f.turns[1]?.itemTool,undefined)
  assert.deepEqual(f.turns[1]?.ownServers,[])
})

for (const scope of ['private','group']) test(scope+' cannot silently change the account after the model receives the catalog', async t => {
  const f = await setup(t,async({reviewDelegation:tool})=>{
    if (tool) {
      assert.ok(tool.members?.some(m=>m.id===f.b))
      assert.ok(!JSON.stringify(tool.members).includes('coordinator'))
      f.ws.db.run("UPDATE bots SET accountId='replacement' WHERE id=?",f.b)
      await assert.rejects(async()=>tool.request!({botId:f.b,task:'确认',mode:'question'},'changed'),/账号|成员/)
    }
    return 'ok'
  })
  f.ws.db.run('INSERT INTO accounts(id,provider,identity,info) VALUES(?,?,?,?)','replacement','codex','new-login','{"status":"ready"}')
  if (scope==='private') {
    await f.ws.handle('botConfigure',{id:f.a,proactiveDelegation:true})
    await f.send('需要其他意见',[f.a],f.home)
  } else {
    await f.ws.handle('botSetGroupReply',{id:f.group,replyMode:{kind:'bot',botId:f.a,proactiveDelegation:true}})
    await f.send('需要其他意见')
  }
  await f.drain()
  assert.deepEqual(f.names(),['Lead'])
})

test('an explicit no-write limit also binds the coordinator, worker and continuation', async t => {
  const f = await setup(t,async({reviewDelegation:tool})=>{
    if (tool) await tool.request!({botId:f.b,mode:'task',task:'检查原因'},'read')
    return '诊断结果'
  })
  await f.ws.handle('botSetGroupReply',{id:f.group,replyMode:{kind:'bot',botId:f.a,proactiveDelegation:true}})
  await f.send('帮我确认导出的根因，不要修改代码')
  await f.drain()
  assert.deepEqual(f.names(),['Lead','QA','Lead'])
  assert.ok(f.turns.every(turn=>turn.permission==='read-only'))
})

test('a display label alone cannot confirm a handoff or initiate a relay', async t => {
  const f = await setup(t,async ({bot,reviewDelegation:tool})=>{
    if (bot.name==='Lead' && tool) await tool.request!({botId:f.b,mode:'handoff',task:'接管'},'handoff')
    return bot.name==='QA' ? '@Dev 请接管' : '已汇报'
  },'QA')
  await f.ws.handle('botSetGroupReply',{id:f.group,replyMode:{kind:'bot',botId:f.a,proactiveDelegation:true,autoRelay:true}})
  await f.send('确认输出')
  await f.drain(false)
  const row = f.ws.snapshot().groupReviews[0]!
  assert.equal(row.childStatus,'failed')
  assert.equal(row.handoffAccepted,0)
  assert.equal(f.ws.db.required('SELECT ownerId FROM collaboration_roots').ownerId,f.a)
  assert.deepEqual(f.names(),['Lead','QA','Lead'])
  assert.match(f.turns[2]!.prompt,/未完成/)
})

test('an unverified source reply can never fan out to other members', async t => {
  const f = await setup(t,()=> '@QA', 'Lead')
  await f.ws.handle('botSetGroupReply',{id:f.group,replyMode:{kind:'bot',botId:f.a,autoRelay:true}})
  await f.send('请看')
  await f.drain(false)
  assert.deepEqual(f.names(),['Lead'])
})

test('a failed forwarding turn does not orphan the original handoff or start its own queued recipient', async t => {
  const f = await setup(t,async({bot,reviewDelegation:tool,account,emit})=>{
    if (!tool) return '已汇报'
    emit({type:'identity',key:account.identity,value:bot.name})
    await tool.request!({botId:bot.name==='Lead' ? f.b : f.c,mode:'handoff',task:'接管'},'handoff')
    if (bot.name==='QA') throw new Error('接管人本地失败')
    return '等待接管'
  })
  await f.ws.handle('botSetGroupReply',{id:f.group,replyMode:{kind:'bot',botId:f.a,proactiveDelegation:true}})
  await f.send('确认输出')
  await f.drain(false)
  assert.deepEqual(f.names(),['Lead','QA','Lead'])
  assert.match(f.turns[2]!.prompt,/接管人本地失败/)
  const root = f.ws.db.required('SELECT ownerId,handoffs FROM collaboration_roots')
  assert.equal(root.ownerId,f.b)
  assert.equal(root.handoffs,1)
  await f.restart()
  await f.drain(false)
  assert.equal(f.turns.length,3)
})

test('an automatic batch exceeding the whole root budget leaves no partial chats or visits', async t => {
  const f = await setup(t,async({reviewDelegation:tool})=>{
    if (tool) {
      const batch = tool.members!.map(m=>({botId:m.id,task:'核实'}))
      assert.equal(batch.length,9)
      await assert.rejects(async()=>tool.requestBatch!(batch,'over'),/上限/)
      await tool.requestBatch!(batch.slice(0,8),'within')
    }
    return '交付'
  })
  await f.ws.handle('botConfigure',{id:f.a,proactiveDelegation:true})
  for (let i=0;i<7;i++) await f.create('Peer'+i)
  const count = f.ws.snapshot().chats.length
  await f.send('并行核对',[f.a],f.home)
  await f.drain()
  assert.equal(f.ws.snapshot().botDelegations.length,8)
  assert.equal(f.ws.snapshot().chats.length,count+8)
  assert.equal(f.ws.db.required('SELECT used FROM collaboration_roots').used,8)
  assert.equal(f.turns.length,10)
})

test('a quota pause after the group dispatch resumes the same request without reoffering the tool', async t => {
  let count = 0
  const f = await setup(t,async ({bot,reviewDelegation:tool})=>{
    if (bot.name==='QA') return '核实完毕'
    if (!count++) {
      await tool!.request!({botId:f.b,task:'核实',mode:'question'},'once')
      throw Object.assign(new Error('额度暂停'),{code:'USAGE_LIMIT_REACHED',resetsAt:Date.now()+3600_000})
    }
    assert.equal(tool,undefined)
    return 'ok'
  })
  await f.ws.handle('botSetGroupReply',{id:f.group,replyMode:{kind:'bot',botId:f.a,proactiveDelegation:true,autoRelay:true}})
  await f.ws.handle('send',{chatId:f.group,recipients:[f.a],mentionedBotIds:[f.a,f.b],text:'@Lead 请向 @QA 咨询：如何验证？'})
  await f.drain(false)
  const before = f.ws.snapshot().groupReviews[0]!
  assert.equal(before.childStatus,'waiting_parent')
  assert.deepEqual(f.names(),['Lead'])
  await f.restart()
  await f.ws.handle('continueUsageLimit',{taskId:before.parentTaskId})
  await f.drain()
  assert.deepEqual(f.names(),['Lead','Lead','QA','Lead'])
  assert.equal(f.ws.snapshot().groupReviews[0]?.reviewTaskId,before.reviewTaskId)
  assert.equal(f.ws.db.required('SELECT count(*) AS n FROM collaboration_roots').n,1)
})

test('disabling collaboration while the model is choosing members closes both paths', async t => {
  const f = await setup(t,async ({reviewDelegation:tool})=>{
    assert.ok(tool)
    await f.ws.handle('botSetGroupReply',{id:f.group,replyMode:{kind:'bot',botId:f.a,proactiveDelegation:false,autoRelay:false}})
    await assert.rejects(async()=>tool.request!({botId:f.b,mode:'question',task:'核实'},'stale'),/已关闭/)
    return '@QA'
  })
  await f.ws.handle('botSetGroupReply',{id:f.group,replyMode:{kind:'bot',botId:f.a,proactiveDelegation:true,autoRelay:true}})
  await f.send('核实一次')
  await f.drain()
  assert.deepEqual(f.names(),['Lead'])
  assert.equal(f.ws.snapshot().groupReviews.length,0)
})

test('the catalog reports availability without sharing private chat details and prefers a free member', async t => {
  const release = Promise.withResolvers<void>()
  const entered = Promise.withResolvers<void>()
  const f = await setup(t,async ({bot})=>{
    if (bot.name==='QA') {entered.resolve(); await release.promise}
    return 'ok'
  })
  await f.ws.handle('botConfigure',{id:f.a,proactiveDelegation:true})
  await f.ws.handle('botConfigure',{id:f.b,publicRole:'文档审查'})
  const otherHome = await f.ws.handle('botHome',{id:f.b})
  await f.send('私聊内容不可见',[f.b],otherHome)
  await entered.promise
  try {
    await f.send('请问谁有空复核？',[f.a],f.home)
    await t.waitFor(()=>assert.equal(f.turns.length,2),{timeout:2500})
    const catalog = f.turns[1]!.reviewDelegation!.members!
    assert.deepEqual(catalog.map(m=>[m.name,m.busy]),[['Dev',false],['QA',true]])
    assert.equal(catalog[1]!.publicRole,'文档审查')
    assert.doesNotMatch(JSON.stringify(catalog),/私聊内容不可见|accountId|threadId|identity|credential|cwd/)
  } finally {release.resolve()}
  await f.drain()
})

test('a handoff may not turn a read-only request into editable work in any member chat', async t => {
  const f = await setup(t,async({bot,reviewDelegation:tool})=>{
    if (tool) await tool.request!({botId:bot.name==='Lead' ? f.b : f.c,mode:'handoff',task:'追踪只读问题'},'take')
    return '已查证'
  })
  for (const id of [f.a,f.b,f.c]) await f.ws.handle('botConfigure',{id,proactiveDelegation:true})
  await f.send('不要修改代码，确认输出',[f.a],f.home)
  await f.drain()
  assert.deepEqual(f.names(),['Lead','QA','Dev','QA','Lead'])
  assert.ok(f.turns.every(turn=>turn.permission==='read-only'))
})

test('mixed local and invited responders do not acquire an implicit group coordinator or bypass a veto', async t => {
  const f = await setup(t,()=> '收到')
  const guest = await f.create('Outside')
  await f.ws.handle('botSetGroupReply',{id:f.group,replyMode:{kind:'all',proactiveDelegation:true,autoRelay:true}})
  for (const text of ['@Lead @Outside 帮我看一眼','@Lead @Outside 不要委派']) {
    await f.ws.handle('send',{chatId:f.group,recipients:[f.a,guest],mentionedBotIds:[f.a,guest],text})
    await f.drain()
    assert.ok(f.turns.every(turn=>!turn.reviewDelegation))
  }
  assert.equal(f.turns.length,4)
  assert.equal(f.ws.db.required('SELECT count(*) AS n FROM collaboration_roots WHERE ownerId IS NULL').n,2)
  await assert.rejects(f.send('仅你处理'),/一位|单独/)
  assert.equal(f.ws.snapshot().tasks.length,4)
})

test('an untagged exclusion applies to all-members fallback and a colon cannot discard a user restriction', async t => {
  const f = await setup(t,()=> '请 @QA 补充')
  await f.ws.handle('botSetGroupReply',{id:f.group,replyMode:{kind:'all',proactiveDelegation:true,autoRelay:true}})
  await f.send('不要让 QA 审查，请给我意见')
  await f.drain()
  assert.deepEqual(f.names().sort(),['Dev','Lead'])
  await f.send('@Lead：不要找 QA，不要修改代码')
  await f.drain()
  assert.equal(f.turns.length,3)
  assert.equal(f.turns[2]?.permission,'read-only')
  assert.deepEqual(f.turns[2]?.reviewDelegation?.members?.map(m=>m.id),[f.c])
})

test('a read-only group assignment stays a review and cannot obtain the item write exception', async t => {
  const f = await setup(t,async ({reviewDelegation:tool})=>{
    if (tool) {
      assert.deepEqual(tool.members?.map(m=>[m.name,m.modes]),[['QA',['review']]])
      await tool.request!({botId:f.b,task:'核对这份补丁',mode:'review'},'review')
    }
    return '已核对'
  })
  await f.ws.handle('botSetGroupReply',{id:f.group,replyMode:{kind:'mentions',proactiveDelegation:true}})
  await f.send('@Lead 请让 @QA 独立只读复核这份补丁')
  await f.drain()
  assert.deepEqual(f.names(),['Lead','QA','Lead'])
  assert.ok(f.turns.every(turn=>turn.permission==='read-only'))
  assert.equal(f.ws.snapshot().groupReviews[0]?.mode,'review')
  assert.equal(f.ws.db.get("SELECT 1 FROM tasks WHERE json_extract(runSettings,'$.reviewItemWrites')=1"),undefined)
})

test('a restarted read-only coordinator cannot consume a receipt with widened settings', async t => {
  const f = await setup(t,async ({reviewDelegation:tool})=>{
    if (tool) await tool.request!({botId:f.b,mode:'question',task:'意见？'},'check')
    return '收到'
  })
  await f.ws.handle('botConfigure',{id:f.a,proactiveDelegation:true})
  const queue = f.ws.queueTask.bind(f.ws)
  f.ws.queueTask = (task,...args) => task.bot.id===f.a && f.turns.length>0 ? Promise.resolve() : queue(task,...args)
  await f.send('请分析，不要写文件',[f.a],f.home)
  await f.drain(false)
  assert.deepEqual(f.names(),['Lead','QA'])
  const resume = f.ws.db.required<{id:string}>("SELECT taskId AS id FROM collaboration_turns WHERE kind='return'")
  f.ws.db.run("UPDATE tasks SET runSettings=json_set(runSettings,'$.permission','full') WHERE id=?",resume.id)
  await f.restart()
  await f.drain(false)
  assert.deepEqual(f.names(),['Lead','QA'])
  assert.equal(f.ws.db.required("SELECT status FROM tasks WHERE id=?",resume.id).status,'failed')
})

test('a long final answer preserves separate requests to the same member in one bounded read-only relay', async t => {
  const f = await setup(t,({bot})=>bot.name==='Lead' ?
    '@QA 请确认复现步骤。\n'+'说明'.repeat(6000)+'\n@QA 请补充另一种格式的边界条件。' : '收到')
  await f.ws.handle('botSetGroupReply',{id:f.group,replyMode:{kind:'bot',botId:f.a,autoRelay:true}})
  await f.send('核验兼容性')
  await f.drain()
  assert.deepEqual(f.names(),['Lead','QA'])
  const prompt = f.turns[1]!.prompt
  assert.match(prompt,/请确认复现步骤/)
  assert.match(prompt,/请补充另一种格式的边界条件/)
  assert.ok(!prompt.includes('说明'.repeat(4000)))
  assert.equal(f.turns[1]?.permission,'read-only')
})

test('a proactive review without an explicit read-only directive still has no writable item tools', async t => {
  const f = await setup(t,async ({reviewDelegation:tool})=>{
    if (tool) await tool.request!({botId:f.b,mode:'review',task:'独立复核'},'review')
    return '已复核'
  })
  await f.ws.handle('botSetGroupReply',{id:f.group,replyMode:{kind:'bot',botId:f.a,proactiveDelegation:true}})
  await f.send('核对这份修改')
  await f.drain()
  assert.deepEqual(f.names(),['Lead','QA','Lead'])
  assert.equal(f.turns[1]?.permission,'read-only')
  assert.equal(f.ws.db.get("SELECT 1 FROM tasks WHERE json_extract(runSettings,'$.reviewItemWrites')=1"),undefined)
})

test('a requested provider must match the assigned Bot before a private or group turn is sent', async t => {
  const f = await setup(t,()=> 'ok')
  await f.ws.handle('botSetGroupReply',{id:f.group,replyMode:{kind:'bot',botId:f.a,proactiveDelegation:true}})
  await f.ws.handle('botConfigure',{id:f.a,proactiveDelegation:true})
  for (const chatId of [f.home,f.group]) {
    await assert.rejects(f.send('请让 @QA 用 Claude 复核未提交改动',[f.a],chatId),/指定.*智能体/)
  }
  assert.deepEqual(f.names(),[])
  assert.equal(f.ws.snapshot().tasks.length,0)
})

test('a stale picker cannot redirect a named recipient and a longer coordinator name wins', async t => {
  const f = await setup(t,async ({reviewDelegation:tool})=>{
    if (tool) await tool.request!({botId:f.b,mode:'question',task:'确认输出'},'ask')
    return '收到'
  })
  const extra = await f.create('Lead One')
  await f.ws.handle('editGroup',{id:f.group,members:[f.a,f.b,f.c,extra],
    replyMode:{kind:'all',proactiveDelegation:true}})
  await assert.rejects(f.ws.handle('send',{chatId:f.group,recipients:[f.a],mentionedBotIds:[f.a],text:'@QA 你好'}),/点名|接收人/)
  await f.send('@Lead One 请向 @QA 咨询')
  await f.drain()
  assert.deepEqual(f.names(),['Lead One','QA','Lead One'])
})

test('a private inline name followed by CJK prose is a reference, even without a picker binding', async t => {
  const f = await setup(t,()=> 'ok')
  await f.ws.handle('botConfigure',{id:f.a,proactiveDelegation:true})
  await f.send('@QA是谁？',[f.a],f.home)
  await f.drain()
  assert.deepEqual(f.names(),['Lead'])
  assert.equal(f.turns[0]?.reviewDelegation,undefined)
})

test('an automatic group task preserves manual approval instead of inheriting a more permissive setting', async t => {
  const f = await setup(t,async ({reviewDelegation:tool})=>{
    if (tool) await tool.request!({botId:f.b,mode:'task',task:'检查输出'},'check')
    return '收到'
  })
  await f.ws.handle('botSetGroupReply',{id:f.group,replyMode:{kind:'bot',botId:f.a,proactiveDelegation:true}})
  f.ws.db.run('INSERT INTO composer_settings(chatId,botId,permission) VALUES(?,?,?),(?,?,?)',
    f.group,f.a,'ask',f.group,f.b,'full')
  await f.send('请检查导出模块')
  await f.drain()
  assert.deepEqual(f.names(),['Lead','QA','Lead'])
  assert.deepEqual(f.turns.map(turn=>turn.permission),['ask','ask','ask'])
})

test('revoking a queued member’s write permission prevents the earlier writable task from entering its adapter', async t => {
  const f = await setup(t,async ({reviewDelegation:tool})=>{
    if (tool) {
      await tool.request!({botId:f.b,mode:'task',task:'检查输出'},'check')
      f.ws.db.run("UPDATE composer_settings SET permission='read-only' WHERE chatId=? AND botId=?",f.group,f.b)
    }
    return '收到'
  })
  await f.ws.handle('botSetGroupReply',{id:f.group,replyMode:{kind:'bot',botId:f.a,proactiveDelegation:true}})
  f.ws.db.run('INSERT INTO composer_settings(chatId,botId,permission) VALUES(?,?,?)',f.group,f.b,'ask')
  await f.send('检查导出模块')
  await f.drain(false)
  assert.deepEqual(f.names(),['Lead','Lead'])
  assert.equal(f.ws.snapshot().groupReviews[0]?.childStatus,'failed')
  assert.match(f.turns.at(-1)!.prompt,/权限/)
})

test('a missing group policy never falls back to the source Bot’s private delegation preference', async t => {
  const f = await setup(t,async ({reviewDelegation:tool})=>{
    assert.ok(tool)
    f.ws.db.run('DELETE FROM bot_groups WHERE chatId=?',f.group)
    await assert.rejects(async()=>tool.request!({botId:f.b,mode:'task',task:'执行'},'stale'),/关闭/)
    return 'ok'
  })
  await f.ws.handle('botConfigure',{id:f.a,proactiveDelegation:true})
  await f.ws.handle('botSetGroupReply',{id:f.group,replyMode:{kind:'bot',botId:f.a,proactiveDelegation:true}})
  await f.send('检查')
  await f.drain()
  assert.deepEqual(f.names(),['Lead'])
  assert.equal(f.ws.snapshot().groupReviews.length,0)
})
