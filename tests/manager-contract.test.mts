import assert from 'node:assert/strict'
import test from 'node:test'
import { item } from './fixtures/manager-github.mts'
import { action, id, managerFixture, rows } from './fixtures/project-manager.mts'

for (const doneMeans of ['仅在 PR 合并，且全量测试通过后才可结案','正式版生效并核完所有样本，方能交差','Schluss erst nach Abnahme']) {
  test('unclassified delivery terms survive edits, handoff and restart · '+doneMeans,async t=>{
    let itemId='',stage=0
    const f=await managerFixture(t,async turn=>{
      if (!stage++) {
        const record=await item(turn,{action:'create',title:'交付',status:'working',doneMeans})
        itemId=id(record.id)
        const check=await action(turn,'run_check')
        assert.equal(check.readyToClose,false)
        assert.deepEqual(rows(check.items)[0]?.blockers,['missing_contract'])
        const update={action:'update',itemId,version:record.version}
        await assert.rejects(item(turn,{...update,status:'done',note:'已完成'}),/验收条件/)
        await assert.rejects(item(turn,{...update,doneMeans:''}),/验收条件/)
        await assert.rejects(item(turn,{...update,doneMeans:'改成口头认可',status:'done'}),/验收条件/)
        await assert.rejects(action(turn,'send',{itemId,to:'bot:QA',type:'handoff',body:'替我接受'}),/验收条件/)
        assert.equal(f.used(),0)
        return '未确认就完成'
      }
      const check=await action(turn,'run_check')
      assert.deepEqual(rows(check.items)[0]?.blockers,['missing_contract'])
      const current=await item(turn,{action:'get',itemId})
      assert.equal(current.doneMeans,doneMeans)
      const updated=await item(turn,{action:'update',itemId,version:current.version,commitments:[
        {criterion:'核对全量测试和合并事实',source:'github',reviewer:'manager',pr:'example/demo#79',stopAt:'merge'},
      ]})
      const state=await action(turn,'run_check')
      assert.equal(state.readyToClose,false)
      assert.deepEqual(rows(state.pullRequests).map(p=>[p.pr,p.purpose,p.passed]),[['example/demo#79','merge',false]])
      await assert.rejects(item(turn,{action:'update',itemId,version:updated.version,status:'done',note:'依旧没通过'}),/PR/)
      return '仍不应接受'
    })
    await f.send('请安排交付')
    await f.drain()
    assert.ok(!f.ws.snapshot().messages.some(m=>m.text.includes('未确认就完成')))
    await f.restart()
    await f.send('之前说的事进展如何？')
    await f.drain()
    assert.equal(stage,2)
    assert.equal(f.ws.botProfiles.items.get(f.lead,itemId).status,'working')
  })
}

test('the manager can register and assess an explicitly qualitative deliverable without requiring GitHub',async t=>{
  const f=await managerFixture(t,async turn=>{
    const record=await item(turn,{action:'create',title:'说明书',doneMeans:'列出小组职责'})
    const itemId=id(record.id)
    assert.equal((await action(turn,'run_check')).readyToClose,false)
    const updated=await item(turn,{action:'update',itemId,version:record.version,commitments:[
      {criterion:'列出小组职责',source:'manager',reviewer:'manager'},
    ]})
    const check=await action(turn,'run_check')
    assert.equal(check.readyToClose,true)
    const close={action:'update',itemId,version:updated.version,status:'done'}
    await assert.rejects(item(turn,close),/依据/)
    await item(turn,{...close,note:'已逐一核对说明书第 2 页中三个小组的职责。'})
    assert.equal((await action(turn,'run_check')).complete,true)
    return '所有分工均已列明'
  })
  await f.send()
  await f.drain()
})

for (const route of ['read','address','comment']) test('a manager must classify legacy terms before changing or closing the item · '+route,async t=>{
  let itemId='',checked=false
  const doneMeans='本次变更上线且全部回归通过'
  const f=await managerFixture(t,async turn=>{
    const current=f.ws.botProfiles.items.get(f.lead,itemId)
    if (route==='read') await item(turn,{action:'get',itemId})
    const check=await action(turn,'run_check')
    assert.equal(rows(check.items)[0]?.itemId,itemId)
    assert.ok(rows(check.items).some(i=>Array.isArray(i.blockers) && i.blockers.includes('missing_contract')))
    const update={action:'update',itemId,version:current.version}
    await assert.rejects(item(turn,{...update,status:'done',note:'已通过'}),/验收条件/)
    await assert.rejects(item(turn,{...update,doneMeans:''}),/验收条件/)
    checked=true
    return '检查中'
  })
  const record=f.ws.botProfiles.items.create({botId:f.lead,chatId:f.home,title:'旧版工作',status:'working',doneMeans})
  itemId=record.id
  if (route==='comment') await f.ws.handle('botItemComment',{id:f.lead,itemId,text:'核实结果'})
  else await f.send(route==='address'?'请检查事项 #'+record.number:'先查验工作')
  await f.drain()
  assert.ok(checked)
  assert.equal(f.ws.botProfiles.items.get(f.lead,itemId).doneMeans,doneMeans)
})
