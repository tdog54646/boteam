import assert from 'node:assert/strict'
import test from 'node:test'
import { action, id, managerFixture } from './fixtures/project-manager.mts'
import { item } from './fixtures/manager-github.mts'

test('private status is a local item note, never a passive message or handoff',async t=>{
  let first='',second=''
  const f=await managerFixture(t,async turn=>{
    const status={to:'bot:QA',type:'status',body:'已收集三份样本，尚待比对'}
    await assert.rejects(action(turn,'send',status),/事项/)
    first=id((await item(turn,{action:'create',title:'收集样本'})).id)
    const delivery=await action(turn,'send',status)
    assert.equal(delivery.itemId,first)
    assert.equal(delivery.woke,false)
    assert.equal(delivery.delivered,false)
    assert.deepEqual(await action(turn,'send',status),delivery)
    second=id((await item(turn,{action:'create',title:'撰写报告'})).id)
    await assert.rejects(action(turn,'send',{...status,body:'进度'}),/itemId/)
    const another=await action(turn,'send',{...status,itemId:second,body:'正在核对附录'})
    assert.equal(another.itemId,second)
    const current=await item(turn,{action:'get',itemId:second})
    await item(turn,{action:'update',itemId:second,version:current.version,status:'done',note:'已比对附录'})
    await assert.rejects(action(turn,'send',{...status,body:'已完成',itemId:second}),/关闭|事项/)
    assert.equal(f.used(),0)
    return '已记录'
  })
  await f.send('整理样本进度')
  await f.drain()
  assert.equal(f.turns.length,1)
  const db=f.ws.db
  assert.equal(db.all('SELECT * FROM orchestration_messages').length,0)
  assert.equal(db.all("SELECT 1 FROM bot_item_events WHERE itemId=? AND kind='comment' AND text LIKE '%三份样本%'",first).length,1)
  assert.equal(db.all("SELECT 1 FROM bot_item_events WHERE itemId=? AND kind='comment' AND text LIKE '%核对附录%'",second).length,1)
})

test('a group status still uses its authorized group address without waking a recipient',async t=>{
  const f=await managerFixture(t,async turn=>{
    const result=await action(turn,'send',{type:'status',to:'bot:QA',body:'进度已核实'})
    assert.equal(result.woke,false)
    assert.ok(id(result.messageId))
    return '已记录'
  })
  await f.send('@Lead 汇报进度',f.group)
  await f.drain()
  assert.equal(f.turns.length,1)
  assert.equal(f.ws.db.required("SELECT recipient FROM orchestration_messages WHERE type='status'").recipient,f.qa)
})
