import test from 'node:test'
import assert from 'node:assert/strict'
import { action, id, invoke, managerFixture, names, rows, type Turn } from './fixtures/project-manager.mts'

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
      assert.deepEqual(qa?.actions,['question'])
      await assert.rejects(action(turn,'send',{...args,requestId:'new-id',body:' 哪些平台受影响!'}))
      await assert.rejects(action(turn,'send',{...follow,type:'handoff'}))
      await assert.rejects(action(turn,'send',{...follow,followUpTo:'not-my-question'}))
      const next={...follow,followUpTo:first,requestId:'next'}
      const receipt=await action(turn,'send',next)
      assert.equal(receipt.followUpTo,first)
      assert.deepEqual(await action(turn,'send',next),receipt)
    } else {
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
