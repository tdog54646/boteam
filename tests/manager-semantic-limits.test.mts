import assert from 'node:assert/strict'
import test from 'node:test'
import { collaboration } from '../desktop/collaboration.mts'
import { action, done, id, invoke, managerFixture, names, rows, worker } from './fixtures/project-manager.mts'
import { item } from './fixtures/manager-github.mts'

test('the model narrows an unrecognized read-only request before making a plan, including on the return',async t=>{
  let stage=0
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) {
      assert.equal(turn.permission,'read-only')
      await done(turn)
      return '检查记录'
    }
    if (!stage++) {
      assert.ok(names(turn).includes('orchestration_constrain'))
      const scope={readOnly:true,serial:true,exclude:[f.qa],reason:'用户要求保留现场、逐个查看，QA 不参与',requestId:'limit'}
      const before=f.used()
      const result=await action(turn,'constrain',scope)
      assert.deepEqual(await action(turn,'constrain',scope),result)
      assert.equal(result.readOnly,true)
      assert.equal(result.concurrency,1)
      assert.equal(f.used(),before)
      assert.ok(!rows((await invoke(turn,'bot_list')).bots).some(bot=>bot.id===f.qa))
      await assert.rejects(action(turn,'send',{to:'bot:QA',body:'不要联系',type:'question'}))
      await assert.rejects(action(turn,'constrain',{readOnly:false,reason:'恢复权限'}))
      await assert.rejects(action(turn,'worker_start',{mode:'implement',spec:'写文件'}))
      await assert.rejects(item(turn,{action:'create',title:'试图修改事项'}),/只读/)
      await action(turn,'worker_start',{mode:'investigate',spec:'查看当前记录'})
      await assert.rejects(action(turn,'constrain',{session:'fresh',reason:'已开始，不能再更换'}))
    } else {
      const current=f.ws.db.required<{id:string}>("SELECT id FROM tasks WHERE botId=? AND status='running'",f.lead)
      const chain=collaboration(f.ws.db,current.id)
      assert.equal(chain?.policy.worker?.concurrency,1)
      assert.equal(chain?.policy.readOnly,true)
      assert.ok(chain?.policy.excluded.includes(f.qa))
      assert.ok(!names(turn).includes('orchestration_constrain'))
      assert.ok(!names(turn).includes('automations_watch_pr'))
    }
    return '已查阅'
  })
  await f.send('@Lead 本轮只看一下，代码原封不动。请按顺序来，别一起跑。QA 这次先休息。',f.group)
  await f.drain()
  assert.equal(stage,2)
  assert.equal(f.jobs().length,1)
  assert.equal(f.used(),1)
})

test('an implicit same-person instruction can lock reuse without relying on task wording',async t=>{
  let prior='',stage=0
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) { await done(turn); return 'ok' }
    if (!stage++) prior=id((await action(turn,'worker_start',{spec:'核对导出'})).dispatchId)
    else if (stage===3) {
      const limit=await action(turn,'constrain',{session:'reuse',reason:'用户指定由先前调查的人接续'})
      assert.equal(limit.session,'reuse')
      await assert.rejects(action(turn,'constrain',{session:'fresh',reason:'换新的'}))
      await assert.rejects(action(turn,'worker_start',{spec:'另派新人',freshReason:'不能改意图'}),/续办/)
      await action(turn,'send',{to:'dispatch:'+prior,body:'跟进上次导出'})
    }
    return '继续核实'
  })
  await f.send('梳理导出流程')
  await f.drain()
  await f.restart()
  await f.send('让之前调查过的那位接着看')
  await f.drain()
  assert.equal(stage,4)
  assert.equal(f.jobs().length,2)
  assert.equal(new Set(f.turns.filter(worker).map(t=>t.bot.id)).size,1)
})

test('semantic limits cannot broaden a hard prohibition or turn review into ownership',async t=>{
  const f=await managerFixture(t,async turn=>{
    const scope=await action(turn,'constrain',{reviewers:[f.qa],reason:'只允许 QA 做独立复核'})
    assert.equal(scope.session,'none')
    assert.ok(!names(turn).includes('orchestration_worker_start'))
    await assert.rejects(action(turn,'constrain',{session:'fresh',reason:'仍然新建'}))
    await assert.rejects(action(turn,'send',{type:'handoff',to:'bot:QA',body:'改为负责人'}))
    assert.equal(f.used(),0)
    return '仅回答'
  })
  await f.send('@Lead 不要使用 Worker。QA 的角色是质检。',f.group)
  await f.drain()
  assert.equal(f.turns.length,1)
})

test('describing an option or another person’s workflow never chooses a session or an executor',async()=>{
  const {managerWorkerLimits}=await import('../shared/worker-intent.mts')
  for (const prose of [
    '我们以前盲审经常漏掉这类问题。你来安排这次核查',
    '有同事建议新开一个 Worker，谈谈风险',
    '文档上说换个人会快一点，这个说法有依据吗',
    'Explain how teams perform a blind review.',
    'We had to start a fresh session yesterday. What happened?',
    '由你判断换一个执行者值不值得',
    '先估算成本和时长。用不用 Worker 你决定',
  ]) {
    const limits=managerWorkerLimits(prose)
    assert.equal(limits.fresh,false,prose)
    assert.equal(limits.disabled,false,prose)
    assert.equal(limits.provider,undefined,prose)
    assert.equal(limits.reuseOnly,undefined,prose)
  }
})

test('manager instructions describe semantic scoping, evidence and hand-back without requiring a dispatch phrase',async()=>{
  const {managerInstructions}=await import('../desktop/manager/instructions.mts')
  const instructions=managerInstructions('coordinator',['orchestration_constrain','orchestration_request_scope'])
  assert.match(instructions,/priorDelivery.*request_scope.*continue.*separate/)
  assert.match(instructions,/constrain.*readOnly.*serial.*session/)
  assert.match(instructions,/missing_contract.*commitments/)
  assert.match(instructions,/resolvedPr.*issue/)
  assert.match(instructions,/每次移交.*回执/)
  assert.match(instructions,/下游.*实时复核/)
  assert.match(managerInstructions('worker',['orchestration_send']),/pullRequests/)
})

test('keeping the repository untouched allows an internal item while locking implementation on all turns',async t=>{
  let stage=0,tracked=''
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) {
      assert.equal(turn.permission,'read-only')
      await done(turn)
      return '只读核对'
    }
    if (!stage++) {
      const limit=await action(turn,'constrain',{workersReadOnly:true,reason:'保持代码原样，仍需内部跟进'})
      assert.equal(limit.readOnly,false)
      assert.equal(limit.workersReadOnly,true)
      const additional=await action(turn,'constrain',{serial:true,reason:'一次只查一个'})
      assert.equal(additional.workersReadOnly,true)
      tracked=id((await item(turn,{action:'create',title:'记录核对结果'})).id)
      await action(turn,'worker_start',{mode:'investigate',spec:'只查看仓库',itemId:tracked})
    } else {
      await item(turn,{action:'comment',itemId:tracked,text:'核对仓库只读报告'})
    }
    await assert.rejects(action(turn,'worker_start',{mode:'implement',spec:'尝试写入'}))
    return '保持现状'
  })
  await f.send('保留所有现场，查一下')
  await f.drain()
  assert.equal(stage,2)
  assert.equal(f.jobs().length,1)
})

for (const semantic of [false,true]) for (const target of ['item','pr']) {
  test('disabling Workers cannot drop the addressed delivery · '+target+' semantic='+semantic,async t=>{
    let checked=false,prior=''
    const f=await managerFixture(t,async turn=>{
      if (semantic) {
        const saved=await action(turn,'constrain',{session:'none',reason:'负责人亲自核对，不能派出执行者'})
        assert.equal(saved.session,'none')
        await assert.rejects(action(turn,'worker_start',{spec:'不能启动新工作'}))
      } else assert.ok(!names(turn).includes('orchestration_worker_start'))
      if (target==='pr') await item(turn,{action:'create',title:'跟进变更',status:'working'})
      const result=await action(turn,'run_check')
      if (target==='item') assert.deepEqual(rows(result.items).map(i=>i.itemId),[prior])
      else assert.deepEqual(rows(result.pullRequests).map(p=>[p.pr,p.passed]),[['github:example/demo#79',false]])
      assert.equal(result.readyToClose,false)
      checked=true
      return '未核实的通过结论'
    })
    const record=target==='item' ? f.ws.botProfiles.items.create({botId:f.lead,chatId:f.home,title:'未完成事项',
      status:'working',doneMeans:'复核所有条件'}) : undefined
    prior=record?.id ?? ''
    await f.send((semantic?'请你独立核查，':'不要使用 Worker，')+(record?'核实事项 #'+record.number:'跟进 example/demo#79'))
    await f.drain()
    assert.ok(checked)
    assert.equal(f.jobs().length,0)
    assert.ok(!f.ws.snapshot().messages.some(m=>m.text.includes('未核实的通过结论')))
  })
}
