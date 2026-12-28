import assert from 'node:assert/strict'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { action, decide, done, id, invoke, managerFixture, rows, worker } from './fixtures/project-manager.mts'
import { connectGitHub, githubState, item } from './fixtures/manager-github.mts'

const pr='example/demo#79',head='a'.repeat(40)

for (const event of ['merged','ci_passed']) test('a nominated step waits through restart for its own PR condition '+event,async t=>{
  const seen:number[]=[]
  let phase=0,itemId='',taskId=''
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) {
      seen.push(phase)
      await done(turn)
    } else if (!itemId) {
      itemId=id((await item(turn,{action:'create',title:'跟进导出',status:'working'})).id)
      await item(turn,{action:'link',itemId,refs:[pr],purpose:'merge'})
      await action(turn,'run_create',{itemId,objective:'按顺序核验'})
      const step={spec:'检查出货',waitFor:[{kind:'pr',pr,event,head}]}
      await assert.rejects(action(turn,'task_create',{...step,waitFor:[{kind:'pr',pr:'another/repo#79',event}]}))
      const task=await action(turn,'task_create',step)
      taskId=id(task.taskId)
      assert.equal(task.ready,false)
      assert.equal(rows(task.conditions)[0]?.met,false)
      await assert.rejects(action(turn,'task_update',{taskId,status:'completed',result:'自报完成'}))
      await assert.rejects(action(turn,'worker_start',{taskId}))
      await action(turn,'run_start',{steps:[{taskId,mode:'investigate'}]})
      await invoke(turn,'automations_watch_pr',{itemId,pr,purpose:'merge'})
    } else if (phase===1 && event==='merged') {
      const check=await action(turn,'run_check')
      assert.equal(rows(check.unfinished)[0]?.next,'wait_pr')
      await assert.rejects(action(turn,'worker_start',{taskId}))
      await assert.rejects(action(turn,'task_update',{taskId,status:'ready'}))
    }
    return '核对实际状态'
  },{serviceRequest:async()=>githubState({ci:phase?'SUCCESS':'PENDING',state:phase===2?'MERGED':'OPEN'})})
  connectGitHub(f)
  await f.send()
  await f.drain()
  const poll=async()=>{
    f.ws.db.run('UPDATE orchestration_pr_watches SET nextCheck=0 WHERE event IS NULL')
    await f.ws.workers.checkPullRequests()
    await f.drain()
  }
  assert.deepEqual(seen,[])
  await f.restart()
  phase=1
  await poll()
  assert.deepEqual(seen,event==='merged'?[]:[1])
  await f.restart()
  phase=2
  await poll()
  await poll()
  assert.deepEqual(seen,[event==='merged'?2:1])
  assert.equal(f.ws.db.required<{event:string}>('SELECT event FROM orchestration_pr_watches').event,'merged')
  assert.equal(f.used(),1)
})

test('a stale remote after the merge notification cannot start a worker or complete a manual step',async t=>{
  let phase=0,taskId='',calls=0
  const f=await managerFixture(t,async turn=>{
    if (++calls===1) {
      const {itemId}=await invoke(turn,'automations_watch_pr',{pr,purpose:'merge'})
      await action(turn,'run_create',{itemId,objective:'远端复核'})
      taskId=id((await action(turn,'task_create',{spec:'出货',waitFor:[{kind:'pr',pr,event:'merged',head}]})).taskId)
    } else {
      phase=2
      await assert.rejects(action(turn,'worker_start',{taskId}),/依赖|PR/)
      await assert.rejects(action(turn,'task_update',{taskId,status:'completed',result:'已核实'}),/依赖|PR/)
      assert.deepEqual((await action(turn,'task_list',{ready:true})).tasks,[])
      const after=await action(turn,'run_check')
      const [blocked]=rows(after.unfinished)
      assert.equal(rows(blocked?.conditions)[0]?.met,false)
      assert.equal(rows(after.pullRequests)[0]?.passed,false)
      assert.equal(rows(after.pullRequests)[0]?.event,'head_changed')
      await action(turn,'run_pause',{reason:'远端已更新'})
    }
    return '检查完成'
  },{serviceRequest:async()=>githubState({state:phase?'MERGED':'OPEN',ci:phase?'SUCCESS':'PENDING',
    head:phase===2?'f'.repeat(40):head})})
  connectGitHub(f)
  await f.send()
  await f.drain()
  phase=1
  f.ws.db.run('UPDATE orchestration_pr_watches SET nextCheck=0')
  await f.ws.workers.checkPullRequests()
  await f.drain()
  assert.equal(calls,2)
  assert.equal(f.jobs().length,0)
})

test('accepted version and owner decision are cumulative and rechecked against actual bytes',async t=>{
  const cwd=await realpath(await mkdtemp(join(tmpdir(),'boteam-dependency-')))
  t.after(()=>rm(cwd,{recursive:true,force:true}))
  const file=join(cwd,'deliverable')
  let taskId='',dispatchId='',checked=false
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) {
      await writeFile(file,'first')
      await done(turn)
    } else if (!taskId) {
      const op=action(turn,'worker_start',{spec:'制作附件',mode:'implement',evidenceSource:'artifact'})
      const start=await decide(f.ws,turn,op,true)
      taskId=id(start.taskId)
      dispatchId=id(start.dispatchId)
    } else {
      const version=id((await action(turn,'worker_show',{dispatchId})).version)
      const task=await action(turn,'task_create',{spec:'出货复核',waitFor:[{kind:'version',taskId,version}]})
      const gate=await action(turn,'gate_create',{taskId:task.taskId,question:'是否出货',requiresUser:true})
      assert.equal(task.ready,false)
      await action(turn,'worker_read',{dispatchId})
      await action(turn,'task_review',{taskId,dispatchId,version,verdict:'accept',reason:'验证本次文件'})
      const ready=async()=>rows((await action(turn,'task_list',{ready:true})).tasks).map(r=>r.taskId)
      assert.deepEqual(await ready(),[])
      const allow=()=>action(turn,'gate_resolve',{gateId:gate.gateId,decision:'可出货',allow:true,evidence:'经核实'})
      await assert.rejects(decide(f.ws,turn,allow(),false))
      assert.deepEqual(await ready(),[])
      await decide(f.ws,turn,allow(),true)
      assert.deepEqual(await ready(),[task.taskId])
      await writeFile(file,'changed')
      await assert.rejects(action(turn,'worker_start',{taskId:task.taskId}),/版本|依赖/)
      await assert.rejects(action(turn,'task_update',{taskId:task.taskId,status:'completed',result:'出货'}),/版本|依赖/)
      await action(turn,'run_pause',{reason:'版本已变化'})
      checked=true
    }
    return '检查完成'
  },{cwd})
  await f.send()
  await f.drain()
  assert.ok(checked)
  assert.equal(f.jobs().length,1)
})

for (const variant of ['unrelated','similar','conflict','partial-id','partial-amount','decimal','negative','attached-unit','matched'] as const)
  test('evidence with fixed identifiers and independent observations · '+variant,async t=>{
    let taskId='',dispatchId='',reviewDispatchId='',stage=0
    const f=await managerFixture(t,async turn=>{
      if (worker(turn)) {
        const primary=stage===1
        const receipt=primary && variant==='similar'?'ORDER-124':'ORDER-123'
        const total=!primary && variant==='conflict'?'9610':'9600'
        const facts=[{key:'order',value:receipt,evidenceIndex:1},{key:'cents',value:total,evidenceIndex:1}]
        const line=receipt+' 应收 '+total+' 分'
        const evidence=variant==='attached-unit'?'订单ORDER-123应收9600分。':
          primary && variant==='unrelated'?'今天天气晴朗':
          primary && variant==='partial-id'?'ORDER-1234 应收 9600 分':
          !primary && variant==='partial-amount'?'ORDER-123 应收 19600 分':
          primary && variant==='decimal'?'ORDER-123 应收 9600.55 分':
          !primary && variant==='negative'?'ORDER-123 应收 -9600 分':line
        assert.ok(turn.prompt.includes('cents'))
        assert.ok(!turn.prompt.includes('ORDER-123'))
        await action(turn,'send',{to:'coordinator',type:'worker_done',outcome:'succeeded',verification:'passed',
          body:'汇总',evidence:[evidence],facts})
      } else if (++stage===1) {
        const requiredFacts=[{key:'order',expected:'ORDER-123'},{key:'cents'}]
        const job=await action(turn,'worker_start',{spec:'计算本期实收',requiredFacts,evidenceSource:'independent'})
        taskId=id(job.taskId)
        dispatchId=id(job.dispatchId)
      } else if (stage===2) {
        const report=await action(turn,'worker_read',{dispatchId})
        assert.equal(rows(report.requiredFacts).length,2)
        const audit=await action(turn,'task_create',{parentId:taskId,spec:'查另一份流水，独立复算'})
        reviewDispatchId=id((await action(turn,'worker_start',{taskId:audit.taskId,mode:'verify'})).dispatchId)
      } else {
        await action(turn,'worker_read',{dispatchId:reviewDispatchId})
        const accept=action(turn,'task_review',{taskId,dispatchId,reviewDispatchId,verdict:'accept',reason:'再次核实订单与金额'})
        const valid=variant==='matched' || variant==='attached-unit'
        if (valid) await accept
        else {
          await assert.rejects(accept,/事实|独立|证据/)
          await action(turn,'task_review',{taskId,dispatchId,verdict:'rework',reason:'原始依据与本次订单不一致'})
        }
        assert.equal((await action(turn,'run_check')).complete,valid)
      }
      return '核对中'
    })
    await f.send()
    await f.drain()
    assert.equal(stage,3)
  })

test('even one acceptance criterion needs a verified result before dependent work',async t=>{
  let taskId='',dispatchId='',checked=false
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) {
      await action(turn,'send',{type:'worker_done',to:'coordinator',outcome:'succeeded',body:'结果',evidence:['表一']})
    } else if (!taskId) {
      const start=await action(turn,'worker_start',{spec:'核对订单',acceptance:'含订单号'})
      taskId=id(start.taskId)
      dispatchId=id(start.dispatchId)
      await action(turn,'task_create',{spec:'开票',waitFor:[{kind:'accepted',taskId}]})
    } else {
      await action(turn,'worker_read',{dispatchId})
      await assert.rejects(action(turn,'task_review',{taskId,dispatchId,verdict:'accept',reason:'已核实'}),/核验/)
      await action(turn,'task_review',{taskId,dispatchId,verdict:'rework',reason:'缺核验状态'})
      assert.equal(rows((await action(turn,'task_list',{ready:true})).tasks).length,0)
      checked=true
    }
    return '待验收'
  })
  await f.send()
  await f.drain()
  assert.ok(checked)
})

test('a rejected dependency stays blocked on restart and recovers only after a new verified observation',async t=>{
  const pr='example/demo#79'
  let phase=0,itemId='',taskId='',runId='',calls=0
  const f=await managerFixture(t,async turn=>{
    if (++calls===1) {
      itemId=id((await invoke(turn,'automations_watch_pr',{pr,purpose:'merge'})).itemId)
      runId=id((await action(turn,'run_create',{itemId,objective:'交付'})).runId)
      taskId=id((await action(turn,'task_create',{spec:'出货',waitFor:[{kind:'pr',pr,event:'merged'}]})).taskId)
    } else if (calls===2) {
      phase=2
      await assert.rejects(action(turn,'worker_start',{taskId}))
      await action(turn,'run_pause',{reason:'暂停'})
    } else {
      await action(turn,'run_use',{runId})
      const ready=async()=>rows((await action(turn,'task_list',{ready:true})).tasks).map(t=>t.taskId)
      assert.deepEqual(await ready(),[])
      assert.equal(rows((await action(turn,'run_check')).pullRequests)[0]?.passed,false)
      assert.deepEqual(await ready(),[])
      phase=3
      assert.equal(rows((await action(turn,'run_check',{discover:true})).pullRequests)[0]?.passed,true)
      assert.deepEqual(await ready(),[taskId])
      await action(turn,'task_update',{taskId,status:'completed',result:'按已核实的版本出货'})
      const latest=await item(turn,{action:'get',itemId})
      await item(turn,{action:'update',itemId,status:'done',version:latest.version,note:'已逐项复核'})
      assert.equal((await action(turn,'run_check')).complete,true)
    }
    return '核查'
  },{serviceRequest:async()=>githubState({state:phase?'MERGED':'OPEN',ci:phase?'SUCCESS':'PENDING',
    head:(phase===2?'f':'a').repeat(40)})})
  connectGitHub(f)
  await f.send()
  await f.drain()
  phase=1
  f.ws.db.run('UPDATE orchestration_pr_watches SET nextCheck=0')
  await f.ws.workers.checkPullRequests()
  await f.drain()
  await f.restart()
  assert.equal(f.ws.botProfiles.items.get(f.lead,itemId).delivery?.readyToClose,false)
  await f.ws.handle('botItemComment',{id:f.lead,itemId,text:'请重新确认远端状态'})
  await f.drain()
  assert.equal(calls,3)
})
