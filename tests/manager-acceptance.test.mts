import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { action, decide, done, id, managerFixture, rows, worker } from './fixtures/project-manager.mts'

test('typed verification failures cannot satisfy dependencies even if the check itself ran successfully',async t=>{
  let dependent=''
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) {
      const report={to:'coordinator',type:'worker_done',outcome:'succeeded',body:'检查进程已结束'}
      await assert.rejects(action(turn,'send',report))
      await assert.rejects(action(turn,'send',{...report,verification:'passed'}))
      await action(turn,'send',{...report,verification:'failed',evidence:['export.failed']})
    } else if (!dependent) {
      const check=await action(turn,'worker_start',{spec:'运行测试',mode:'verify'})
      dependent=id((await action(turn,'task_create',{spec:'交付',deps:[check.taskId]})).taskId)
    } else {
      assert.match(turn.prompt,/export.failed/)
      const tasks=rows((await action(turn,'task_list')).tasks)
      assert.deepEqual(tasks.map(t=>t.status),['failed','blocked'])
      await assert.rejects(action(turn,'worker_start',{taskId:dependent}))
      await assert.rejects(action(turn,'task_update',{taskId:dependent,status:'completed',result:'已完成'}))
    }
    return 'ok'
  })
  await f.send()
  await f.drain()
  assert.deepEqual(f.jobs().map(j=>j.state),['failed'])
})

test('a manager can reject a delivery, retry the same task with new constraints and accept the new evidence exactly once',async t=>{
  let taskId='',next='',attempt='',initial='',round=0
  const acceptance='必须附跨平台核验记录'
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) {
      assert.match(turn.prompt,/必须附跨平台核验记录/)
      if (++round===2) assert.match(turn.prompt,/补齐 Linux 记录/)
      await assert.rejects(action(turn,'send',{type:'worker_done',to:'coordinator',body:'完成',outcome:'succeeded'}))
      await done(turn,round===1?'仅 macOS':'macOS 和 Linux 核验记录')
    } else if (!taskId) {
      await action(turn,'run_create',{objective:'验证交付'})
      taskId=id((await action(turn,'task_create',{spec:'核验导出',acceptance})).taskId)
      next=id((await action(turn,'task_create',{spec:'汇总',deps:[taskId]})).taskId)
      await assert.rejects(action(turn,'task_update',{taskId,status:'completed',result:'跳过验收'}))
      await assert.rejects(action(turn,'worker_start',{taskId,acceptance:'任意'}))
      initial=attempt=id((await action(turn,'worker_start',{taskId})).dispatchId)
    } else {
      const tasks=rows((await action(turn,'task_list')).tasks)
      assert.equal(tasks[0]?.status,'awaiting_acceptance')
      assert.equal(tasks[0]?.acceptance,acceptance)
      assert.equal(tasks[1]?.ready,false)
      await assert.rejects(action(turn,'worker_start',{taskId:next}))
      const review={taskId,dispatchId:attempt,verdict:round===1?'rework':'accept',...(round===2 && {checks:[{criterion:1,evidenceIndex:1,quote:'line 27',reason:'已核对第 27 行'}]}),reason:round===1?'缺 Linux 结果':'已逐项核对两套记录'}
      if (round===2) await assert.rejects(action(turn,'task_review',{...review,dispatchId:initial}))
      await action(turn,'worker_read',{dispatchId:attempt})
      const decision=await action(turn,'task_review',review)
      assert.deepEqual(await action(turn,'task_review',review),decision)
      await assert.rejects(action(turn,'task_review',{...review,requestId:'override'+round,verdict:'accept'}))
      if (round===1) {
        assert.equal(decision.status,'failed')
        await assert.rejects(action(turn,'worker_start',{taskId,retryOf:attempt}))
        attempt=id((await action(turn,'worker_start',{taskId,retryOf:attempt,changed:'补齐 Linux 记录'})).dispatchId)
      } else {
        assert.equal(decision.status,'completed')
        assert.deepEqual(rows((await action(turn,'task_list',{ready:true})).tasks).map(r=>r.taskId),[next])
        await action(turn,'task_update',{taskId:next,status:'completed',result:'已核验'})
      }
    }
    return 'ok'
  })
  await f.send()
  await f.drain()
  assert.equal(round,2)
  assert.equal(f.used(),2)
  assert.notEqual(initial,attempt)
})

test('acceptance checks the delivered bytes again and a negative gate cannot be used as authorization',async t=>{
  const cwd=await realpath(await mkdtemp(join(tmpdir(),'boteam-accept-')))
  t.after(()=>rm(cwd,{recursive:true,force:true}))
  const file=join(cwd,'artifact.txt')
  let taskId='',dispatchId=''
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) {
      await writeFile(file,'original')
      await done(turn)
    } else if (!taskId) {
      const op=action(turn,'worker_start',{spec:'编辑本地文件',mode:'implement',acceptance:'必须是所交付的文件版本'})
      const start=await decide(f.ws,turn,op,true)
      taskId=id(start.taskId)
      dispatchId=id(start.dispatchId)
    } else {
      const version=id((await action(turn,'worker_show',{dispatchId})).version)
      await action(turn,'worker_read',{dispatchId})
      const review={taskId,dispatchId,verdict:'accept',version,reason:'核对原始产物'}
      await assert.rejects(action(turn,'task_review',{...review,version:'old'}))
      await writeFile(file,'modified')
      await assert.rejects(action(turn,'task_review',review),/版本/)
      await writeFile(file,'original')
      assert.equal((await action(turn,'task_review',review)).status,'completed')
      const dependent=await action(turn,'task_create',{spec:'后续任务',deps:[taskId]})
      const gate=await action(turn,'gate_create',{taskId:dependent.taskId,question:'允许继续？'})
      await assert.rejects(action(turn,'gate_resolve',{gateId:gate.gateId,decision:'拒绝',evidence:'未通过'}),/allow/)
      assert.equal(rows((await action(turn,'gate_list',{status:'pending'})).gates).length,1)
      await action(turn,'gate_resolve',{gateId:gate.gateId,decision:'拒绝',allow:false,evidence:'未通过'})
      await assert.rejects(action(turn,'worker_start',{taskId:dependent.taskId}))
      await assert.rejects(action(turn,'task_update',{taskId:dependent.taskId,status:'ready'}))
    }
    return 'ok'
  },{cwd})
  await f.send()
  await f.drain()
  assert.equal(f.used(),1)
})

test('wake and completion expose unfinished tasks without auto-starting them or parsing claims in the response',async t=>{
  let next=''
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) await done(turn)
    else if (!next) {
      const first=await action(turn,'worker_start',{spec:'调查数据'})
      next=id((await action(turn,'task_create',{spec:'验证',deps:[first.taskId]})).taskId)
    } else {
      assert.ok(turn.managerInstructions?.includes(next))
      const open=await action(turn,'run_check')
      assert.equal(open.complete,false)
      assert.deepEqual(rows(open.unfinished).map(r=>[r.taskId,r.status]),[[next,'ready']])
      return '我认为全部办完'
    }
    return 'ok'
  })
  await f.send()
  await f.drain()
  assert.equal(f.used(),1)
  assert.ok(!f.ws.snapshot().messages.some(m=>m.text.includes('我认为全部办完')))
  assert.ok(f.ws.snapshot().messages.some(m=>/BoTeam.*1 项.*未完成/.test(m.text)))
  assert.equal(f.turns.length,4)
  assert.equal(f.turns.filter(worker).length,1)
  assert.equal(f.ws.db.required("SELECT count(*) AS n FROM orchestration_followups WHERE kind='decision'").n,1)
})

test('run_check separates a queued dispatch from a ready task, an acceptance and a blocked dependency',async t=>{
  let taskId='',next='',dispatchId=''
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) {
      await done(turn)
    } else if (!taskId) {
      const started=await action(turn,'worker_start',{spec:'调查',acceptance:'位置与证据'})
      taskId=id(started.taskId)
      dispatchId=id(started.dispatchId)
      next=id((await action(turn,'task_create',{spec:'验证',deps:[taskId]})).taskId)
      const items=rows((await action(turn,'run_check')).unfinished)
      assert.deepEqual(items.map(i=>[i.taskId,i.status,i.next]),[[taskId,'dispatched','wait'],[next,'pending','wait']])
      await assert.rejects(action(turn,'worker_start',{taskId,requestId:'duplicate'}))
    } else {
      const pending=rows((await action(turn,'run_check')).unfinished)
      assert.equal(pending[0]?.next,'review')
      await action(turn,'worker_read',{dispatchId})
      await action(turn,'task_review',{taskId,dispatchId,verdict:'accept',checks:[{criterion:1,evidenceIndex:1,quote:'line 27',reason:'已核对第 27 行'}],reason:'证据有效'})
      const ready=rows((await action(turn,'run_check')).unfinished)
      assert.deepEqual(ready.map(i=>[i.taskId,i.status,i.next]),[[next,'ready','decide']])
      await action(turn,'run_pause',{reason:'等待新的测试输入'})
    }
    return 'ok'
  })
  await f.send()
  await f.drain()
  assert.equal(f.jobs().length,1)
})

test('the accepted handoff owner cannot silently drop ready tasks',async t=>{
  const f=await managerFixture(t,async turn=>{
    if (turn.bot.id===f.qa) {
      await action(turn,'run_create',{objective:'接手调查'})
      await action(turn,'task_create',{spec:'仍待调查'})
      return '接手处理完毕'
    }
    if (!turn.threadId) await action(turn,'send',{to:'bot:QA',type:'handoff',body:'负责调查'})
    return '已安排'
  })
  await f.send('@Lead 处理情况',f.group)
  await f.drain()
  assert.equal(f.turns.filter(turn=>turn.bot.id===f.qa).length,2)
  assert.equal(f.ws.db.required('SELECT count(*) AS n FROM orchestration_tasks').n,1)
  assert.ok(!f.ws.snapshot().messages.some(m=>m.text.includes('接手处理完毕')))
  assert.ok(f.ws.snapshot().messages.some(m=>/BoTeam.*1 项.*未完成/.test(m.text)))
  assert.equal(f.jobs().length,0)
})

test('inconclusive verification is explicit in the final check and the public reply',async t=>{
  let job:Record<string,unknown>|undefined
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) {
      await action(turn,'send',{to:'coordinator',type:'worker_done',outcome:'succeeded',
        verification:'inconclusive',evidence:['只有对账样本'],body:'信息不足以证明原因'})
      return '核验结束'
    }
    if (!job) {
      job=await action(turn,'worker_start',{spec:'独立复核',mode:'verify',acceptance:'金额与原因'})
      return '已安排'
    }
    const state=await action(turn,'run_check')
    const [open]=rows(state.unfinished)
    assert.equal(open?.taskId,job.taskId)
    assert.equal(open?.status,'failed')
    assert.equal(open?.verification,'inconclusive')
    assert.equal(state.readyToClose,false)
    assert.equal(state.complete,false)
    assert.match(turn.managerInstructions ?? '',/inconclusive/)
    return '可以结案'
  })
  await f.send()
  await f.drain()
  assert.ok(f.ws.snapshot().messages.some(m=>m.text.includes('核验无法确认')))
  assert.ok(!f.ws.snapshot().messages.some(m=>m.text==='可以结案'))
})
