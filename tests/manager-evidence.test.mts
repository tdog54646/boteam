import assert from 'node:assert/strict'
import test from 'node:test'
import { action, done, id, managerFixture, rows, worker } from './fixtures/project-manager.mts'

const requirements=['macOS 导出检查日志','Linux 导出检查日志']
const evidence=['macOS 14 导出测试 #83 · ok','Linux 6.8 导出测试 #67 · ok']
const checks=[
  {criterion:1,evidenceIndex:1,reason:'14 上的导出检查通过'},
  {criterion:2,evidenceIndex:2,reason:'6.8 上的导出检查通过'},
]
for (const path of ['task','quick','follow'] as const)
  test('verify every requirement against the actual read report for '+path,async t=>{
    let taskId='',dispatchId='',original=''
    const f=await managerFixture(t,async turn=>{
      if (worker(turn)) {
        if (!taskId) await done(turn)
        else {
          assert.ok(requirements.every(s=>turn.prompt.includes(s)))
          await action(turn,'send',{to:'coordinator',type:'worker_done',outcome:'succeeded',verification:'passed',
            body:'两份报告已提交',evidence})
        }
      } else if (path==='follow' && !original) {
        original=id((await action(turn,'worker_start',{spec:'定位原因'})).dispatchId)
      } else if (!taskId) {
        const input={spec:'验证两项检查',requirements}
        let job
        if (path==='task') {
          await action(turn,'run_create',{objective:'验收'})
          await assert.rejects(action(turn,'task_create',{...input,requirements:[requirements[0],requirements[0]]}))
          const plan=await action(turn,'task_create',input)
          assert.deepEqual(plan.requirements,requirements)
          await assert.rejects(action(turn,'worker_start',{taskId:plan.taskId,requirements:['替换标准']}))
          job=await action(turn,'worker_start',{taskId:plan.taskId})
        } else if (path==='follow')
          job=await action(turn,'send',{to:'dispatch:'+original,body:input.spec,requirements})
        else job=await action(turn,'worker_start',input)
        taskId=id(job.taskId)
        dispatchId=id(job.dispatchId)
      } else {
        const accept={taskId,dispatchId,verdict:'accept',reason:'逐项已核对'}
        await action(turn,'worker_show',{dispatchId})
        await assert.rejects(action(turn,'task_review',{...accept,checks}),/worker_read/)
        const view=await action(turn,'worker_read',{dispatchId})
        assert.deepEqual(rows(view.reports).at(-1)?.evidence,evidence)
        assert.deepEqual(view.requirements,requirements)
        for (const bad of [undefined,checks.slice(1),[checks[0],checks[0]],[checks[0],{...checks[1],evidenceIndex:1}],
          [checks[0],{...checks[1],criterion:3}],[checks[0],{...checks[1],evidenceIndex:3}]])
          await assert.rejects(action(turn,'task_review',{...accept,checks:bad}))
        assert.equal((await action(turn,'run_check')).complete,false)
        const result=await action(turn,'task_review',{...accept,checks})
        assert.equal(result.status,'completed')
        assert.deepEqual(result.review && rows([result.review])[0]?.checks,checks)
        assert.equal((await action(turn,'run_check')).complete,true)
      }
      return '验收'
    })
    await f.send()
    await f.drain()
    await f.restart()
    assert.equal(f.ws.db.all('SELECT * FROM orchestration_reviews').length,1)
  })

for (const kind of ['missing','duplicate','changed','unread','unverified'] as const)
  test('reject '+kind+' evidence even when the manager claims the task succeeded',async t=>{
    let taskId='',dispatchId=''
    const f=await managerFixture(t,async turn=>{
      if (worker(turn)) {
        await action(turn,'send',{to:'coordinator',type:'worker_done',outcome:'succeeded',body:'完成',
          verification:kind==='unverified'?undefined:'passed',evidence:kind==='duplicate'?['line 27','Ｌine 27']:
            kind==='changed'||kind==='unverified'?evidence:['line 27']})
      } else if (!taskId) {
        const job=await action(turn,'worker_start',{spec:'测试',acceptance:'验证两套系统',...(kind!=='unread' && {requirements})})
        dispatchId=id(job.dispatchId)
        taskId=id(job.taskId)
      } else {
        if (kind!=='unread') await action(turn,'worker_read',{dispatchId})
        if (kind==='changed') f.ws.db.run("UPDATE worker_dispatches SET report=json_set(report,'$.body','replaced') WHERE jobId=?",dispatchId)
        const args={taskId,dispatchId,reason:'证据完整',verdict:'accept',...(kind!=='unread' && {checks})}
        await assert.rejects(action(turn,'task_review',args),/证据|核验|worker_read/)
        await action(turn,'task_review',{taskId,dispatchId,verdict:'rework',reason:'缺少可靠证据'})
      }
      return 'ok'
    })
    await f.send()
    await f.drain()
    assert.deepEqual(f.ws.db.all<{verdict:string}>('SELECT verdict FROM orchestration_reviews').map(r=>r.verdict),['rework'])
  })

test('a rejected dispatch can receive the requested correction on its original thread without orphaning the task',async t=>{
  let n=0,taskId='',old='',replacement='',itemId=''
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) {
      if (replacement) assert.match(turn.prompt,/补齐两份日志/)
      await action(turn,'send',{to:'coordinator',type:'worker_done',body:'报告',outcome:'succeeded',
        verification:'passed',evidence:replacement?evidence:['line 27']})
    } else if (++n===1) {
      const item=await turn.itemTool?.call({action:'create',title:'导出'})
      itemId=id(rows([item])[0]?.id)
      const job=await action(turn,'worker_start',{spec:'检查导出',itemId,requirements})
      taskId=id(job.taskId)
      old=id(job.dispatchId)
    } else if (n===2) {
      await action(turn,'worker_read',{dispatchId:old})
      await action(turn,'task_review',{taskId,dispatchId:old,verdict:'rework',reason:'日志不足'})
      const args={to:'dispatch:'+old,body:'补齐两份日志',requestId:'repair'}
      const repaired=await action(turn,'send',args)
      assert.deepEqual(await action(turn,'send',args),repaired)
      assert.equal(repaired.taskId,taskId)
      assert.equal(repaired.itemId,itemId)
      assert.equal(repaired.priorDispatchId,old)
      replacement=id(repaired.dispatchId)
    } else {
      const report=await action(turn,'worker_read',{dispatchId:replacement})
      assert.deepEqual(report.requirements,requirements)
      await action(turn,'task_review',{taskId,dispatchId:replacement,verdict:'accept',reason:'已核实',checks})
      const state=await action(turn,'run_check')
      assert.equal(state.total,1)
      assert.equal(state.workComplete,true)
      assert.equal(state.readyToClose,true)
      assert.equal(state.complete,false)
      const current=rows([await turn.itemTool?.call({action:'get',itemId})])[0]!
      await turn.itemTool?.call({action:'update',itemId,version:current.version,status:'done',note:'补正已验收'})
      assert.equal((await action(turn,'run_check')).complete,true)
    }
    return 'ok'
  })
  await f.send()
  await f.drain()
  assert.equal(n,3)
  assert.equal(f.jobs().length,2)
  assert.equal(new Set(f.turns.filter(worker).map(turn=>turn.bot.id)).size,1)
})
