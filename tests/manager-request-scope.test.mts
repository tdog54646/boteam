import assert from 'node:assert/strict'
import test from 'node:test'
import { action, done, id, managerFixture, names, rows, worker } from './fixtures/project-manager.mts'
import { item } from './fixtures/manager-github.mts'

for (const group of [false,true]) test('a natural follow-up retains the originating responsibility after restart · group='+group,async t=>{
  let goal='',source='',stage=0
  const f=await managerFixture(t,async turn=>{
    if (turn.bot.id===f.qa) return '还在等材料'
    if (!goal) {
      const send=await action(turn,'send',{type:'handoff',to:'bot:QA',body:'核对导出',requireReport:true})
      goal=id(send.goalId)
      source=id(send.itemId)
    } else if (stage===1) {
      const result=await action(turn,'run_check')
      assert.equal(result.goalId,goal)
      assert.equal(result.complete,false)
      assert.equal(rows(result.items)[0]?.itemId,source)
    }
    return '并未核对就声称交付成功'
  })
  const chat=group?f.group:f.home
  await f.send('请 QA 接管导出',chat)
  await f.drain()
  await f.restart()
  stage=1
  await f.send('QA 接手的那个现在怎样？',chat)
  await f.drain()
  stage=2
  await f.send('上次那个完成了吗？',chat)
  await f.drain()
  assert.equal(f.ws.botProfiles.items.get(f.lead,source).status,'working')
  assert.ok(!f.ws.snapshot().messages.some(m=>m.text.includes('并未核对')))
  assert.equal(f.jobs().length,0)
})

test('a same-worker reference carries the item into review without resuming it or refreshing authorization',async t=>{
  let stage=0,source=''
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) { await done(turn); return '' }
    if (!source) {
      source=id((await item(turn,{action:'create',title:'修复导出',status:'working'})).id)
      await action(turn,'worker_start',{spec:'查看导出',itemId:source})
    } else if (stage) {
      assert.ok(!names(turn).includes('orchestration_worker_start'))
      const result=await action(turn,'run_check')
      assert.deepEqual(rows(result.items).map(i=>i.itemId),[source])
      assert.equal(result.complete,false)
      assert.equal((await action(turn,'run_current')).runId,null)
      await assert.rejects(action(turn,'request_scope',{relation:'separate',reason:'不处理原任务'}))
      return '原问题已全部修复'
    }
    return '安排中'
  })
  await f.send('调查 issue #79')
  await f.drain()
  await f.restart()
  stage=1
  await f.send('请用同一个 Worker 继续处理 issue #79')
  await f.drain()
  assert.equal(f.jobs().length,1)
  assert.ok(!f.ws.snapshot().messages.some(m=>m.text.includes('已全部修复')))
})

test('the manager can choose a prior item or a separate topic without silently merging obligations',async t=>{
  let first='',second='',stage=0
  const f=await managerFixture(t,async turn=>{
    if (!stage) {
      first=id((await item(turn,{action:'create',title:'导出',status:'working'})).id)
      second=id((await item(turn,{action:'create',title:'账单',status:'working'})).id)
    } else if (stage===1) {
      const before=await action(turn,'run_check')
      assert.equal(before.needsSelection,true)
      assert.deepEqual(new Set(rows(before.items).map(i=>i.itemId)),new Set([first,second]))
      await assert.rejects(action(turn,'request_scope',{relation:'continue',itemId:'missing'}))
      await action(turn,'request_scope',{relation:'continue',itemId:first})
      assert.deepEqual(rows((await action(turn,'run_check')).items).map(i=>i.itemId),[first])
      await assert.rejects(action(turn,'request_scope',{relation:'separate',reason:'覆盖已选旧工作'}))
    } else {
      await action(turn,'request_scope',{relation:'separate',reason:'独立解释名词'})
      assert.deepEqual((await action(turn,'run_check')).items,[])
      return '名词解释，与在办目标无关'
    }
    return '不应宣布工作完成'
  })
  await f.send()
  await f.drain()
  stage=1
  await f.send('只看导出那件事')
  await f.drain()
  stage=2
  await f.send('单独介绍一下 API 是什么')
  await f.drain()
  assert.equal(f.ws.snapshot().messages.at(-1)?.text,'名词解释，与在办目标无关')
  assert.ok(!f.ws.snapshot().messages.some(m=>m.text.includes('不应宣布')))
})

test('an unfinished standalone Run is recovered for inspection, not automatic dispatch',async t=>{
  let runId='',check=false
  const f=await managerFixture(t,async turn=>{
    if (!runId) {
      runId=id((await action(turn,'run_create',{objective:'核对尚未完成的调查'})).runId)
      await action(turn,'task_create',{runId,spec:'查明原因'})
      await action(turn,'run_pause',{runId,reason:'缺少样本'})
    } else {
      const result=await action(turn,'run_check')
      assert.equal(rows(result.unfinished)[0]?.runId,runId)
      assert.equal((await action(turn,'run_current')).runId,null)
      check=true
    }
    return '调查结果已经交付'
  })
  await f.send()
  await f.drain()
  await f.restart()
  await f.send('前面查的事有结论了吗')
  await f.drain()
  assert.ok(check)
  assert.equal(f.jobs().length,0)
  assert.ok(!f.ws.snapshot().messages.some(m=>m.text.includes('调查结果已经交付')))
})

for (const dispatch of [false,true]) test('starting different work cannot silently retire an existing obligation · dispatch='+dispatch,async t=>{
  let stage=0,original='',secondary='',runId=''
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) { await done(turn); return '检查成功' }
    if (!stage++) {
      original=id((await item(turn,{action:'create',title:'尚未交付',status:'working'})).id)
      await item(turn,{action:'link',itemId:original,refs:['example/demo#79'],purpose:'merge'})
      return '待办'
    }
    if (stage===2) {
      secondary=id((await item(turn,{action:'create',title:'二次检查',status:'working'})).id)
      if (dispatch) {
        runId=id((await action(turn,'worker_start',{spec:'确认另外一件事',itemId:secondary})).runId)
        return '等待'
      }
    }
    const current=await item(turn,{action:'get',itemId:secondary})
    await item(turn,{action:'update',itemId:secondary,version:current.version,status:'done',note:'局部通过'})
    const result=await action(turn,'run_check')
    assert.equal(result.complete,false)
    assert.deepEqual(new Set(rows(result.items).map(i=>i.itemId)),new Set([original,secondary]))
    if (runId) {
      const local=await action(turn,'run_check',{runId})
      assert.equal(local.localComplete,true)
      assert.equal(local.complete,false)
    }
    return '原事项已经全部合并'
  })
  await f.send('跟进我的交付')
  await f.drain()
  await f.restart()
  await f.send('上次那件事进展怎么样了')
  await f.drain()
  assert.equal(stage,dispatch?3:2)
  assert.ok(!f.ws.snapshot().messages.some(m=>m.text.includes('原事项已经全部合并')))
})

test('a later recipient can choose the original delivery, add work and return the verified result',async t=>{
  let stage=0,lead=0,child='',source='',checked=false
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) { await done(turn); return 'ok' }
    if (turn.bot.id===f.lead) {
      if (!lead++) source=id((await action(turn,'send',{to:'bot:QA',type:'handoff',body:'复查数额'})).itemId)
      else {
        const check=await action(turn,'run_check')
        if (!rows(check.handoffs)[0]?.conclusion) return '等待回执'
        const [record]=rows(check.items)
        await action(turn,'handoff_review',{itemId:source,version:record?.version,reason:'已核实补充回报'})
        checked=(await action(turn,'run_check')).complete===true
      }
      return '负责人进度'
    }
    if (!stage++) {
      child=id(rows((await action(turn,'run_check')).items)[0]?.itemId)
      return '需要稍后核实'
    }
    if (stage===2) {
      await action(turn,'request_scope',{relation:'continue',itemId:child})
      const started=await action(turn,'worker_start',{spec:'核对凭据',itemId:child})
      assert.equal(started.itemId,child)
      return '核实中'
    }
    const record=await item(turn,{action:'get',itemId:child})
    const doneItem=await item(turn,{action:'update',itemId:child,version:record.version,status:'done',note:'凭据已核'})
    await action(turn,'handoff_report',{itemId:child,version:doneItem.version,conclusion:'凭据与账单一致'})
    return '已核对'
  })
  await f.send('@Lead 请核对账单',f.group)
  await f.drain()
  await f.restart()
  await f.send('@QA 请继续先前接下的核查',f.group)
  await f.drain()
  assert.equal(stage,3)
  assert.ok(checked)
  assert.equal(lead,3)
  await f.restart()
  await f.drain()
  assert.equal(lead,3)
  assert.equal(f.ws.botProfiles.items.get(f.lead,source).status,'done')
})

test('a later handoff must deliberately select the unfinished responsibility or mark a different request',async t=>{
  let first='',sent=false
  const f=await managerFixture(t,async turn=>{
    if (turn.bot.id!==f.lead || sent) return '等待结果'
    if (!first) first=id((await item(turn,{action:'create',title:'核对寄件',status:'working'})).id)
    else {
      const transfer={to:'bot:QA',type:'handoff',body:'接手寄件核对'}
      await assert.rejects(action(turn,'send',transfer),/request_scope|原事项/)
      assert.equal(f.used(),0)
      assert.equal(f.ws.db.all('SELECT id FROM bot_items').length,1)
      await action(turn,'request_scope',{relation:'continue',itemId:first})
      const receipt=await action(turn,'send',transfer)
      assert.equal(receipt.itemId,first)
      sent=true
    }
    return '已安排核对'
  })
  await f.send('核对寄件')
  await f.drain()
  await f.restart()
  await f.send('这件交给 QA 跟进')
  await f.drain()
  assert.ok(sent)
  assert.equal(f.ws.db.all('SELECT id FROM bot_items').length,2)
})

test('inspecting an earlier Run cannot reassign it through an implicit handoff',async t=>{
  let plan='',phase=0
  const f=await managerFixture(t,async turn=>{
    if (turn.bot.id!==f.lead || phase>1) return '等待'
    if (!phase++) {
      plan=id((await action(turn,'run_create',{objective:'核对历史归档'})).runId)
      await action(turn,'task_create',{runId:plan,spec:'对照原始记录'})
      await action(turn,'run_pause',{runId:plan,reason:'等待负责人决定接管方式'})
    } else {
      await action(turn,'request_scope',{relation:'continue',runId:plan})
      const offer={to:'bot:QA',type:'handoff',body:'接管归档'}
      await assert.rejects(action(turn,'send',offer),/run_use|续办/)
      assert.equal(f.used(),0)
      assert.equal(f.ws.db.all('SELECT * FROM orchestration_run_items').length,0)
      await action(turn,'run_use',{runId:plan})
      const receipt=await action(turn,'send',offer)
      assert.equal(f.ws.db.required('SELECT itemId FROM orchestration_run_items WHERE runId=?',plan).itemId,receipt.itemId)
    }
    return '已安排'
  })
  await f.send('建立归档计划')
  await f.drain()
  await f.restart()
  await f.send('把上次的计划交给 QA')
  await f.drain()
  assert.equal(phase,2)
})

for (const scenario of ['ninth','transferred','issue','plan']) {
  test('an explicit work address restores its obligation before prompt truncation · '+scenario,async t=>{
    let stage=0,origin='',plan='',goal=''
    const f=await managerFixture(t,async turn=>{
      if (turn.bot.id===f.qa || stage===1) return '仍在等待'
      if (!stage++) {
        if (scenario==='plan') {
          plan=id((await action(turn,'run_create',{objective:'调查导出问题'})).runId)
          await action(turn,'task_create',{runId:plan,spec:'等待核查资料'})
          await action(turn,'run_pause',{runId:plan,reason:'尚缺样本'})
        } else if (scenario==='transferred') {
          const sent=await action(turn,'send',{to:'bot:QA',type:'handoff',body:'核对交付',commitments:[
            {criterion:'合入主干',source:'github',pr:'example/demo#79',stopAt:'merge',reviewer:'manager'},
          ]})
          origin=id(sent.itemId)
          goal=id(sent.goalId)
        } else {
          if (scenario==='ninth') for (let n=1;n<=8;n++)
            await item(turn,{action:'create',title:'其他在办事项 '+n,status:'working'})
          origin=id((await item(turn,{action:'create',title:'核查导出',status:'working'})).id)
          if (scenario==='ninth') await item(turn,{action:'link',itemId:origin,refs:['example/demo#79'],purpose:'merge'})
        }
        return '等待中'
      }
      const result=await action(turn,'run_check')
      if (plan) assert.equal(rows(result.unfinished)[0]?.runId,plan)
      else assert.deepEqual(rows(result.items).map(r=>r.itemId),[origin])
      if (goal) assert.equal(result.goalId,goal)
      assert.equal(result.complete,false)
      assert.ok(names(turn).includes('orchestration_request_scope'))
      await assert.rejects(action(turn,'request_scope',{relation:'separate',reason:'不能放弃用户指明的交付'}))
      return '不应断言原交付已完成'
    })
    const issue=scenario==='plan'||scenario==='issue'
    await f.send(issue?'请跟进 issue #79':'核对导出')
    await f.drain()
    await f.restart()
    stage=2
    await f.send(issue?'issue #79 的结果呢？':'example/demo#79 处理完了吗？')
    await f.drain()
    assert.equal(stage,3)
    assert.ok(!f.ws.snapshot().messages.some(m=>m.text.includes('不应断言')))
    assert.equal(f.jobs().length,0)
  })
}

test('an address on the recipient’s private item never selects the sender’s goal',async t=>{
  let source='',query=false,checked=false
  const f=await managerFixture(t,async turn=>{
    if (!source) {
      source=id((await action(turn,'send',{type:'handoff',to:'bot:QA',body:'核实归档'})).itemId)
    } else if (turn.bot.id===f.qa) {
      const child=rows((await action(turn,'run_check')).items)[0]!.itemId
      await item(turn,{action:'link',itemId:child,refs:['example/private#81'],purpose:'merge'})
    } else if (query) {
      const current=await action(turn,'run_check')
      assert.deepEqual(current.items,[])
      assert.equal(current.goalId,undefined)
      assert.ok(!names(turn).includes('orchestration_request_scope'))
      checked=true
    }
    return '等待确认'
  })
  await f.send('查验文档')
  await f.drain()
  await f.restart()
  query=true
  await f.send('看一下 example/private#81')
  await f.drain()
  assert.ok(checked)
})

for (const comment of [false,true]) test('a user-selected legacy item remains in scope after restart · comment='+comment,async t=>{
  let selected='',checked=0
  const f=await managerFixture(t,async turn=>{
    const check=await action(turn,'run_check')
    assert.deepEqual(rows(check.items).map(record=>record.itemId),[selected])
    assert.equal(check.complete,false)
    checked++
    return '没有核对就声称全部完成'
  })
  const create=(title:string)=>f.ws.botProfiles.items.create({botId:f.lead,chatId:f.home,title,status:'working',doneMeans:'核实所有归档'})
  create('同一历史库的另一份工作')
  const current=create('需要接手的工作')
  selected=current.id
  if (comment) await f.ws.handle('botItemComment',{id:f.lead,itemId:selected,text:'请继续检查'})
  else await f.send('请跟进事项 #'+current.number)
  await f.drain()
  await f.restart()
  await f.send('那件事呢？')
  await f.drain()
  assert.equal(checked,2)
  assert.ok(!f.ws.snapshot().messages.some(m=>m.text.includes('就声称全部完成')))
})

test('a later recipient cannot publish whole-goal completion while its own verified receipt awaits the owner',async t=>{
  let origin='',child='',pending=false,later=false
  const f=await managerFixture(t,async turn=>{
    if (turn.bot.id===f.lead) {
      if (!origin) origin=id((await action(turn,'send',{to:'bot:QA',type:'handoff',body:'核对归档'})).itemId)
      else pending=rows((await action(turn,'run_check')).handoffs)[0]?.conclusion==='归档齐全'
      return '等待负责人最终验收'
    }
    if (!child) {
      const record=rows((await action(turn,'run_check')).items)[0]!
      child=id(record.itemId)
      const closed=await item(turn,{action:'update',itemId:child,version:record.version,status:'done',note:'核对无缺项'})
      await action(turn,'handoff_report',{itemId:child,version:closed.version,conclusion:'归档齐全'})
      return '本环节已验收'
    }
    await action(turn,'request_scope',{relation:'continue',itemId:child})
    const status=await action(turn,'run_check')
    assert.equal(status.localComplete,true)
    assert.equal(status.goalComplete,false)
    assert.equal(status.complete,false)
    later=true
    return '错误声称发起人也已验收'
  })
  await f.send('@Lead 跟进归档',f.group)
  await f.drain()
  assert.ok(pending)
  await f.restart()
  await f.send('@QA 那件事都交付了吗？',f.group)
  await f.drain()
  assert.ok(later)
  assert.ok(!f.ws.snapshot().messages.some(m=>m.text.includes('错误声称')))
  assert.equal(f.ws.botProfiles.items.get(f.lead,origin).status,'working')
})
