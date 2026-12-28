import test from 'node:test'
import assert from 'node:assert/strict'
import { action, id, invoke, managerFixture, names, rows, worker, type Turn } from './fixtures/project-manager.mts'

async function reply(turn: Turn) {
  const [mail]=rows((await action(turn,'inbox',{pending:true})).messages)
  assert.ok(mail)
  await action(turn,'reply',{messageId:mail.messageId,body:'已按当前问题核对'})
  return '具体意见已提交'
}

for (const group of [false,true]) test((group?'group':'private')+' only allows a new bounded follow-up after an authenticated answer',async t=>{
  let count=0, first=''
  const f=await managerFixture(t,async turn=>{
    if (turn.bot.id===f.qa) return reply(turn)
    const args={to:'bot:QA',type:'question',body:'哪些平台受影响？'}
    const follow={...args,body:'受影响平台的版本范围是什么？'}
    count++
    if (count===1) {
      first=id((await action(turn,'send',args)).messageId)
      await assert.rejects(action(turn,'send',follow))
    } else if (count===2) {
      const qa=rows((await invoke(turn,'bot_list')).bots).find(b=>b.id===f.qa)
      assert.equal(qa?.followUpTo,first)
      assert.ok(turn.managerInstructions?.includes('"answeredQuestions":1'))
      assert.ok(!turn.managerInstructions?.includes(args.body))
      const [answer]=rows((await action(turn,'inbox')).messages)
      assert.equal(answer?.question,args.body)
      assert.equal(answer?.replyTo,first)
      assert.equal(answer?.needsReply,false)
      assert.deepEqual(qa?.actions,['question'])
      await assert.rejects(action(turn,'send',{...args,requestId:'new-id',body:' 哪些平台受影响!'}))
      await assert.rejects(action(turn,'send',{...follow,type:'handoff'}))
      await assert.rejects(action(turn,'send',{...follow,followUpTo:'not-my-question'}))
      const next={...follow,followUpTo:first,requestId:'next'}
      const receipt=await action(turn,'send',next)
      assert.equal(receipt.followUpTo,first)
      assert.deepEqual(await action(turn,'send',next),receipt)
    } else {
      // Both formal answers are still available without granting a third
      // contact or sending the coordinator to another Bot's chat history.
      const replies=rows((await action(turn,'inbox')).messages).filter(m=>m.type==='reply')
      assert.equal(replies.length,2)
      assert.ok(turn.managerInstructions?.includes('"answeredQuestions":2'))
      assert.deepEqual(replies.map(m=>m.question),[follow.body,args.body])
      assert.ok(replies.every(m=>m.body==='已按当前问题核对'))
      await assert.rejects(invoke(turn,'bot_chats',{bot:f.qa}))
      assert.match(turn.managerInstructions ?? '',/追问.*orchestration_inbox/)
      const address=turn.workerTools?.find(tool=>tool.definition.name==='bot_chats')
      assert.match(address?.definition.description ?? '',/orchestration_inbox/)
      await assert.rejects(action(turn,'send',{...args,body:'第三个问题'}))
      return '结论 @QA'
    }
    return '已咨询'
  })
  await f.send('核对影响',group?f.group:f.home)
  await f.drain()
  assert.equal(count,3)
  assert.equal(f.used(),2)
  assert.equal(f.turns.filter(turn=>turn.bot.id===f.qa).length,2)
})

for (const mode of ['question','handoff']) test('a public participant may request a tracked '+mode+' without taking worker or ancestor privileges',async t=>{
  const f=await managerFixture(t,async turn=>{
    if (turn.bot.id===f.dev) {
      if (mode==='question') return reply(turn)
      assert.equal(f.ws.db.required('SELECT ownerId FROM collaboration_roots').ownerId,f.dev)
      await assert.rejects(action(turn,'send',{to:'bot:Lead',type:'handoff',body:'back'}))
      return '已接管并完成'
    }
    assert.ok(!names(turn).includes('orchestration_worker_start'))
    if (turn.bot.id===f.lead && !turn.threadId) {
      await assert.rejects(action(turn,'send',{to:'bot:QA',type:'question',body:'duplicate'}))
      await action(turn,'send',{to:'bot:Dev',type:mode,body:'检查变更'})
      return '请 @Dev 跟进'
    }
    return '已答复'
  })
  await f.send('@Lead 和 @QA 分别评估',f.group)
  await f.drain()
  assert.equal(f.turns.filter(t=>t.bot.id===f.dev).length,1)
  assert.equal(f.turns.filter(t=>t.bot.id===f.lead).length,2)
  assert.equal(f.used(),1)
})

test('public relay can consult a fresh peer read-only without granting access to handoff, workers or an ancestor',async t=>{
  const f=await managerFixture(t,async turn=>{
    if (turn.bot.id===f.lead) return '请 @QA 评估'
    if (turn.bot.id===f.dev) return reply(turn)
    assert.equal(turn.permission,'read-only')
    assert.ok(!names(turn).includes('orchestration_worker_start'))
    if (!turn.threadId) {
      await assert.rejects(action(turn,'send',{to:'bot:Dev',type:'handoff',body:'接管'}))
      await assert.rejects(action(turn,'send',{to:'bot:Lead',type:'question',body:'回到上级'}))
      await assert.rejects(action(turn,'send',{to:'dispatch:invalid',body:'扩大权限'}))
      await action(turn,'send',{to:'bot:Dev',type:'question',body:'只给意见'})
    }
    return '谢谢 @Lead'
  })
  await f.send('@Lead 看一下',f.group)
  await f.drain()
  assert.equal(f.used(),2)
  assert.deepEqual(f.turns.map(t=>t.bot.name),['Lead','QA','Dev','QA'])
})

test('identical follow-ups with unchanged evidence cannot spin on a Worker alias, distinct work and later requests remain possible',async t=>{
  let phase=0,latest=''
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) {
      await action(turn,'send',{type:'worker_done',to:'coordinator',body:'重复游标',outcome:'succeeded',evidence:['export:27']})
      return '已回报'
    }
    phase++
    const ask=(body:string)=>action(turn,'send',{to:'dispatch:'+latest,body,requestId:'request-'+phase+'-'+body})
    if (phase===1) latest=id((await action(turn,'worker_start',{spec:'调查'})).dispatchId)
    if (phase===2 || phase===3 || phase===6) latest=id((await ask('补查游标')).dispatchId)
    if (phase===4) {
      assert.match(turn.managerInstructions ?? '',/相同证据/)
      await assert.rejects(ask('补查游标'),/连续.*相同/)
      latest=id((await ask('补查游标在旧版本的变化')).dispatchId)
    }
    return 'ok'
  })
  await f.send()
  await f.drain()
  assert.equal(f.used(),4)
  await f.send('新输入，继续')
  await f.drain()
  assert.equal(f.used(),1)
  assert.equal(phase,7)
})

test('changed evidence in the same thread permits another check without resetting the root budget',async t=>{
  let latest='',count=0
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) {
      await action(turn,'send',{type:'worker_done',to:'coordinator',body:'进度已更新',outcome:'succeeded',
        evidence:['第 '+(++count)+' 批记录']})
    } else if (!latest) latest=id((await action(turn,'worker_start',{spec:'核对下一批'})).dispatchId)
    else if (count<3) latest=id((await action(turn,'send',{to:'dispatch:'+latest,body:'核对下一批'})).dispatchId)
    return 'ok'
  })
  await f.send()
  await f.drain()
  assert.equal(count,3)
  assert.equal(f.used(),3)
  assert.equal(new Set(f.turns.filter(worker).map(turn=>turn.bot.id)).size,1)
})
