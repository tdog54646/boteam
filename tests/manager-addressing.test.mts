import assert from 'node:assert/strict'
import test from 'node:test'
import { messageInput } from '../desktop/turns/message-input.mts'
import { action, done, id, invoke, managerFixture, names, rows, worker } from './fixtures/project-manager.mts'

test('open choices reach the manager while explicit vetoes in the same message still win',async t=>{
  const f=await managerFixture(t,()=>'decided')
  for (const question of ['你决定要不要委派','评估一下需不需要委派','能不能委派你来决定','看看要不要用 Worker','你决定用不用 Worker','要不要并行由你判断']) {
    await f.send('@Lead '+question,f.group)
    await f.drain()
    const turn=f.turns.at(-1)!
    for (const tool of ['bot_list','orchestration_send','orchestration_worker_start'])
      assert.ok(names(turn).includes(tool),question+' missing '+tool)
    assert.equal(messageInput(f.ws,{chatId:f.group,text:question},{}).limits?.worker?.concurrency,undefined)
  }
  for (const text of ['你决定要不要委派，但不要委派','不要委派，判断要不要用 Worker','请你自己处理','不要联系其他人']) {
    await f.send('@Lead '+text,f.group)
    await f.drain()
    assert.ok(!names(f.turns.at(-1)!).includes('orchestration_send'),text)
  }
  await f.send('@Lead 要不要委派由你决定，但禁止使用 Worker',f.group)
  await f.drain()
  assert.ok(names(f.turns.at(-1)!).includes('orchestration_send'))
  assert.ok(!names(f.turns.at(-1)!).includes('orchestration_worker_start'))
})

test('a reference in the brief leaves one lead who can later request a named, read-only review',async t=>{
  const f=await managerFixture(t,async turn=>{
    if (turn.bot.id===f.qa) {
      assert.equal(turn.permission,'read-only')
      const [q]=rows((await action(turn,'inbox',{pending:true})).messages)
      await action(turn,'reply',{messageId:q!.messageId,body:'已复核'})
      return '已读'
    }
    assert.equal(turn.bot.id,f.lead)
    if (turn.threadId) return '完成'
    assert.ok(names(turn).includes('orchestration_worker_start'))
    assert.equal(f.turns.length,1)
    const bot=rows((await invoke(turn,'bot_list')).bots).find(b=>b.id===f.qa)
    assert.deepEqual(bot?.actions,['question','status'])
    await action(turn,'send',{to:'bot:'+f.qa,type:'question',body:'请只读复核结果'})
    return '已请同事复核'
  })
  await f.send('@Lead 先修好，再让 @QA 只读复核',f.group)
  await f.drain()
  assert.deepEqual(f.turns.map(turn=>turn.bot.id),[f.lead,f.qa,f.lead])
  assert.equal(f.used(),1)
})

test('a leading address block, picker and explicit broadcast remain distinct from later references',async t=>{
  const f=await managerFixture(t,()=>'ok')
  const first=(text:string,recipients:string[]=[])=>messageInput(f.ws,{chatId:f.group,text,recipients},{}).bots.map(b=>b.id)
  assert.deepEqual(first('@Lead fix the bug and ask @QA to verify'),[f.lead])
  assert.deepEqual(first('@Lead 和 @QA 各自判断'),[f.lead,f.qa])
  assert.deepEqual(first('@Lead, @QA 请讨论 @Dev 的报告'),[f.lead,f.qa])
  assert.deepEqual(first('请让 @QA 核实'),[f.qa])
  assert.deepEqual(first('@everyone 请提交意见'),[f.lead,f.qa,f.dev])
  assert.deepEqual(first('@Lead consult @QA',[f.lead,f.qa]),[f.lead,f.qa])
  assert.throws(()=>messageInput(f.ws,{chatId:f.group,text:'@Lead consult @QA',recipients:[],
    mentionedBotIds:[f.lead,f.qa],expectedGroupRecipients:[f.lead,f.qa]},{}),/首轮接收人/)
})

test('a question about options confers no write grant, executor lock or isolation requirement',async t=>{
  const f=await managerFixture(t,()=>'ok')
  const limits=(text:string)=>messageInput(f.ws,{chatId:f.home,text,recipients:[f.lead]},{}).limits
  for (const text of ['请你评估要不要改代码','你决定是否新开一个 Worker','需不需要换个人来做','要不要用 Codex，你判断']) {
    const scope=limits(text)
    assert.equal(!!scope?.readOnly,false,text)
    assert.equal(scope?.worker?.write,false,text)
    assert.equal(scope?.worker?.provider,undefined,text)
    assert.equal(scope?.worker?.fresh,false,text)
  }
  const hard=limits('你决定要不要委派。但不要改代码，请另开一个 Worker。')
  assert.equal(hard?.readOnly,true)
  assert.equal(hard?.worker?.fresh,true)
  assert.equal(limits('看看是否需要协作，但不要使用 Worker')?.worker?.disabled,true)
})

test('a polite address keeps one lead and a separate read-only reviewer without relying on punctuation',async t=>{
  const f=await managerFixture(t,()=>'ok')
  for (const text of ['请 @Lead 先修复，再让 @QA 只读复核','@Lead 先修复再让 @QA 只读复核',
    '请 @Lead 修复，完事请 @QA 只读复核','Please @Lead fix it, then ask @QA for a read only review.']) {
    const route=messageInput(f.ws,{chatId:f.group,text},{})
    assert.deepEqual(route.bots.map(x=>x.id),[f.lead],text)
    assert.equal(route.limits?.readOnly,false,text)
    assert.deepEqual(route.limits?.reviewers,[f.qa],text)
  }
  assert.throws(()=>messageInput(f.ws,{chatId:f.group,text:'请 @Missing，稍后 @QA 复核'},{}),/点名/)
})

test('plain prohibitions cap both the manager and the list of writable executors',async t=>{
  const f=await managerFixture(t,async turn=>{
    assert.equal(turn.permission,'read-only')
    assert.equal(rows((await invoke(turn,'agent_list')).agents)[0]?.writeWithApproval,false)
    return 'ok'
  })
  for (const text of ['先给出分析，不修改代码','请勿修改代码','先别动源码','不要改仓库，再请 QA 只读复核']) {
    await f.send(text)
    await f.drain()
  }
  assert.equal(f.turns.length,4)
})

test('declining new workers keeps the original thread reachable without authorizing a new launch',async t=>{
  let stage=0,dispatch=''
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) {
      if (dispatch && stage>1) assert.ok(turn.threadId)
      await done(turn)
    } else if (++stage===1) dispatch=id((await action(turn,'worker_start',{spec:'调查旧记录'})).dispatchId)
    else if ([3,5,7,9].includes(stage)) {
      assert.ok(!names(turn).includes('orchestration_worker_start'))
      assert.ok(!names(turn).includes('orchestration_run_start'))
      assert.equal(rows((await invoke(turn,'bot_work_list')).work)[0]?.canContinue,true)
      const next=await action(turn,'send',{to:'dispatch:'+dispatch,body:'核实第 '+stage+' 份材料'})
      assert.equal(next.priorDispatchId,dispatch)
      dispatch=id(next.dispatchId)
    }
    return '已处理'
  })
  for (const input of ['调查 issue #79','不要新开 Worker，继续原会话 issue #79',
    'Do not start a new worker. Continue on issue #79.',
    '不要新开一个 Worker，继续原来的 Issue #79','请勿另开个只读 Worker，继续 Issue #79']) {
    await f.send(input)
    await f.drain()
  }
  assert.equal(f.jobs().length,5)
  assert.equal(new Set(f.turns.filter(worker).map(turn=>turn.bot.id)).size,1)
})

test('open questions about a new session do not force one or hide a separate veto',async t=>{
  const f=await managerFixture(t,()=>'ok')
  const policy=(text:string)=>messageInput(f.ws,{chatId:f.group,text},{}).limits?.worker
  for (const choice of ['是否要新开 Worker？','要不要新开 Worker','Should we open a fresh session?']) {
    assert.equal(policy(choice)?.fresh,false)
    assert.equal(policy(choice+' 但不要使用 Worker')?.disabled,true)
  }
  for (const choice of ['不要另开 Worker','不要新建 Worker','Don’t start a fresh worker',
    '不要重新开一个 Worker','别新建一位子代理','Do not open a new Worker','不要新开 一个 Worker']) {
    assert.equal(policy(choice)?.reuseOnly,true,choice)
    assert.equal(policy(choice)?.fresh,false,choice)
  }
  assert.equal(policy('请你用 Claude 检查')?.provider,'claude')
  assert.equal(policy('不要新开 Worker，禁止使用任何 Worker')?.disabled,true)
  for (const name of ['Codex','Claude','Antigravity']) {
    assert.equal(policy('Do not use '+name)?.disabled,true,name)
    assert.equal(policy('不要新开一个 '+name+' Worker')?.reuseOnly,true,name)
  }
})

test('a group can opt in to the Orca audience of all direct mentions without duplicate relays',async t=>{
  const f=await managerFixture(t,turn=>turn.bot.id===f.lead?'请 @QA 和 @Dev 补充':turn.bot.id===f.qa?'@Lead 已核对':'@Lead @QA 收到')
  const first=(text:string)=>messageInput(f.ws,{chatId:f.group,text},{}).bots.map(b=>b.id)
  const text='@Lead 先看日志，然后请 @QA 验证'
  assert.deepEqual(first(text),[f.lead])
  await f.ws.handle('botSetGroupReply',{id:f.group,replyMode:{kind:'bot',botId:f.lead,allMentions:true}})
  await f.ws.handle('botSetGroupReply',{id:f.group,replyMode:{kind:'mentions'}})
  await f.restart()
  assert.equal(f.ws.botProfiles.groupMode(f.group)?.allMentions,true)
  assert.deepEqual(first(text),[f.lead,f.qa])
  assert.deepEqual(first('@Lead 先看日志，参考 @QA 的报告，不要联系 QA'),[f.lead])
  assert.deepEqual(first('@Lead 请说明 `@QA` 的用法\n> @Dev 不在本轮'),[f.lead])
  assert.throws(()=>messageInput(f.ws,{chatId:f.group,text,expectedGroupRecipients:[f.lead]},{}),/首轮接收人/)
  await f.send(text,f.group)
  await f.drain()
  assert.deepEqual(f.turns.map(x=>x.bot.id).sort(),[f.lead,f.qa,f.dev].sort())
  assert.equal(f.turns.find(x=>x.bot.id===f.dev)?.permission,'read-only')
  await f.ws.handle('botSetGroupReply',{id:f.group,replyMode:{kind:'mentions',allMentions:false}})
  assert.deepEqual(first(text),[f.lead])
})
