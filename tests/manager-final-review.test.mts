import assert from 'node:assert/strict'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { connectGitHub, githubState, item } from './fixtures/manager-github.mts'
import { action, decide, done, id, invoke, managerFixture, rows, worker } from './fixtures/project-manager.mts'

test('acceptance does not make a changed artifact or a changed report safe to close',async t=>{
  const cwd=await realpath(await mkdtemp(join(tmpdir(),'boteam-delivery-')))
  t.after(()=>rm(cwd,{recursive:true,force:true}))
  const file=join(cwd,'artifact.txt')
  let taskId='',dispatchId='',itemId='',checked=false
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) {
      await writeFile(file,'original')
      await done(turn)
    } else if (!taskId) {
      itemId=id((await item(turn,{action:'create',title:'交付本地文件'})).id)
      const start=await decide(f.ws,turn,action(turn,'worker_start',{
        itemId,spec:'编辑本地文件',mode:'implement',acceptance:'核对交付的文件版本',
      }),true)
      taskId=id(start.taskId)
      dispatchId=id(start.dispatchId)
    } else {
      const version=id((await action(turn,'worker_show',{dispatchId})).version)
      await action(turn,'worker_read',{dispatchId})
      await action(turn,'task_review',{taskId,dispatchId,verdict:'accept',version,reason:'核对原始产物'})
      const before=await item(turn,{action:'get',itemId})
      const finish={action:'update',itemId,status:'done',version:before.version,note:'已核对交付'}
      assert.equal((await action(turn,'run_check')).readyToClose,true)
      const separate=await item(turn,{action:'create',title:'已完成的另一份答复'})
      await item(turn,{action:'update',itemId:separate.id,version:separate.version,status:'done',note:'交付另一份答复'})
      await writeFile(file,'modified')
      const stale=await action(turn,'run_check')
      assert.equal(stale.readyToClose,false)
      assert.equal(rows(stale.items)[0]?.readyToClose,false)
      assert.match(JSON.stringify(stale.blockers),/版本/)
      assert.equal(rows(stale.items).find(i=>i.itemId===separate.id)?.complete,true)
      await assert.rejects(item(turn,finish),/版本/)
      await writeFile(file,'original')
      const {db}=f.ws
      const report=db.required<{report:string}>('SELECT report FROM worker_dispatches WHERE jobId=?',dispatchId)
      db.run("UPDATE worker_dispatches SET report=json_set(report,'$.body','changed') WHERE jobId=?",dispatchId)
      await assert.rejects(item(turn,finish),/报告|证据/)
      db.run('UPDATE worker_dispatches SET report=? WHERE jobId=?',report.report,dispatchId)
      const saved=await item(turn,finish)
      assert.equal((await action(turn,'run_check')).complete,true)
      await writeFile(file,'changed after close')
      assert.deepEqual(await item(turn,finish),saved)
      assert.equal((await action(turn,'run_check')).complete,false)
      checked=true
      return '全部通过，发布成功'
    }
    return '已安排'
  },{cwd})
  await f.send()
  await f.drain()
  assert.ok(checked)
  assert.equal(f.ws.db.get("SELECT 1 FROM messages WHERE text LIKE '%发布成功%'"),undefined)
})

for (const change of ['commit','branch','ci','review','network','grant','concurrent'] as const)
  test('a successful PR observation must still be current at closure: '+change,async t=>{
    let stage=0,ready=false,drift=false,itemId='',verified=false
    const f=await managerFixture(t,async turn=>{
      if (++stage===1) {
        itemId=id((await invoke(turn,'automations_watch_pr',{pr:'example/demo#79'})).itemId)
      } else {
        assert.equal((await action(turn,'run_check')).readyToClose,true)
        const current=await item(turn,{action:'get',itemId})
        drift=true
        if (change==='grant') f.ws.db.run("UPDATE bot_native_grants SET revision='other' WHERE botId=?",f.lead)
        const close=item(turn,{action:'update',itemId,version:current.version,status:'done',note:'通过'})
        await assert.rejects(close,/PR|GitHub|变更|更新/)
        assert.notEqual((await item(turn,{action:'get',itemId})).status,'done')
        const stale=await action(turn,'run_check')
        assert.equal(stale.readyToClose,false)
        assert.equal(stale.complete,false)
        assert.equal(rows(stale.pullRequests)[0]?.passed,false)
        assert.match(JSON.stringify(stale.blockers),/PR|GitHub/)
        verified=true
      }
      return '交付成功'
    },{serviceRequest:async()=>{
      if (drift && change==='network') throw new Error('network unavailable')
      if (drift && change==='concurrent') f.ws.db.run("UPDATE bot_native_grants SET revision='other' WHERE botId=?",f.lead)
      return githubState({ci:drift && change==='ci'?'FAILURE':ready?'SUCCESS':'PENDING',
        head:drift && change==='commit'?'b'.repeat(40):undefined,branch:drift && change==='branch'?'new':undefined,
        review:drift && change==='review'?'CHANGES_REQUESTED':undefined})
    }})
    connectGitHub(f)
    await f.send('跟进 PR')
    await f.drain()
    ready=true
    f.ws.db.run('UPDATE orchestration_pr_watches SET nextCheck=0')
    await f.ws.workers.checkPullRequests()
    await f.drain()
    assert.ok(verified)
    assert.equal(stage,2)
  })

for (const mode of ['implement','investigate'] as const)
  test('independent evidence requires a read, distinct and linked verification of the same delivery · '+mode,async t=>{
    const cwd=await realpath(await mkdtemp(join(tmpdir(),'boteam-proof-')))
    t.after(()=>rm(cwd,{recursive:true,force:true}))
    let taskId='',dispatchId='',reviewDispatchId='',stage=0,version:unknown
    const f=await managerFixture(t,async turn=>{
      if (worker(turn)) {
        if (stage===1 && mode==='implement') await writeFile(join(cwd,'result.txt'),'123')
        await done(turn,stage===1?'合计为 123':'独立复算，合计为 123')
      } else if (++stage===1) {
        await action(turn,'run_create',{objective:'验证总计'})
        const record=await action(turn,'task_create',{spec:'计算总计',acceptance:'必须独立复算',evidenceSource:'independent'})
        taskId=id(record.taskId)
        assert.equal(record.evidenceSource,'independent')
        await assert.rejects(action(turn,'worker_start',{taskId,mode,evidenceSource:'report'}),/证据/)
        const start=action(turn,'worker_start',{taskId,mode})
        dispatchId=id((await (mode==='implement'?decide(f.ws,turn,start,true):start)).dispatchId)
      } else if (stage===2) {
        const report=await action(turn,'worker_read',{dispatchId})
        version=report.version ?? undefined
        assert.equal(report.evidenceSource,'independent')
        assert.equal(report.provenance,'worker_report')
        const before=rows((await action(turn,'run_check')).unfinished)[0]
        assert.deepEqual(before?.independent,{parentId:taskId,readyTaskIds:[],attempts:[],
          ...(mode==='implement' && {artifactFrom:dispatchId})})
        const accept={taskId,dispatchId,verdict:'accept',reason:'只有自报',version}
        await assert.rejects(action(turn,'task_review',accept),/独立/)
        await assert.rejects(action(turn,'task_review',{...accept,reviewDispatchId:dispatchId}),/独立/)
        const audit=await action(turn,'task_create',{parentId:taskId,spec:'独立复算合计'})
        reviewDispatchId=id((await action(turn,'worker_start',{taskId:audit.taskId,mode:'verify',
          ...(mode==='implement' && {artifactFrom:dispatchId})})).dispatchId)
      } else {
        const accept={taskId,dispatchId,reviewDispatchId,verdict:'accept',reason:'复算相符',version}
        await assert.rejects(action(turn,'task_review',accept),/worker_read/)
        await action(turn,'worker_read',{dispatchId:reviewDispatchId})
        assert.equal((await action(turn,'task_review',accept)).status,'completed')
        assert.equal((await action(turn,'run_check')).complete,true)
        f.ws.db.run("UPDATE worker_dispatches SET report=json_set(report,'$.body','other') WHERE jobId=?",reviewDispatchId)
        assert.equal((await action(turn,'run_check')).complete,false)
      }
      return 'ok'
    },{cwd})
    await f.send()
    await f.drain()
    assert.equal(stage,3)
  })

for (const verdict of ['accept','rework'] as const)
  test('run_check distinguishes a separate sample from an explicit independent review · '+verdict,async t=>{
    let stage=0,taskId='',dispatchId='',first='',second='',auditId='',reviewDispatchId=''
    const f=await managerFixture(t,async turn=>{
      if (worker(turn)) await done(turn)
      else {
        const current=async()=>rows((await action(turn,'run_check')).unfinished).find(r=>r.taskId===taskId)
        const accept={taskId,dispatchId,verdict:'accept',reason:'有独立证据'}
        if (++stage===1) {
          const start=await action(turn,'worker_start',{spec:'调查原始数据',evidenceSource:'independent'})
          taskId=id(start.taskId)
          dispatchId=id(start.dispatchId)
        } else if (stage===2) {
          await action(turn,'worker_read',{dispatchId})
          const initial=await current()
          assert.equal(initial?.next,'request_review')
          assert.equal(initial?.evidenceSource,'independent')
          assert.deepEqual(initial?.independent,{parentId:taskId,readyTaskIds:[],attempts:[]})
          await assert.rejects(action(turn,'task_review',accept),/parentId.*reviewDispatchId/)
          const other=await action(turn,'worker_start',{spec:'读取另一批数据',mode:'verify',evidenceSource:'report'})
          first=id(other.taskId)
          second=id(other.dispatchId)
        } else if (stage===3) {
          await action(turn,'worker_read',{dispatchId:second})
          await action(turn,'task_review',{...accept,taskId:first,dispatchId:second,checks:[{criterion:1,evidenceIndex:1,quote:'line 27',reason:'已核对第 27 行'}]})
          assert.equal((await current())?.next,'request_review')
          await assert.rejects(action(turn,'task_review',{...accept,reviewDispatchId:second}),/独立/)
          auditId=id((await action(turn,'task_create',{spec:'核实原始数据',parentId:taskId,acceptance:'实际来源'})).taskId)
          assert.deepEqual((await current())?.independent,{parentId:taskId,readyTaskIds:[auditId],attempts:[]})
          reviewDispatchId=id((await action(turn,'worker_start',{taskId:auditId,mode:'verify'})).dispatchId)
          assert.equal((await current())?.next,'wait')
        } else {
          await action(turn,'worker_read',{dispatchId:reviewDispatchId})
          assert.equal((await current())?.next,'review_child')
          await assert.rejects(action(turn,'task_review',{...accept,reviewDispatchId}),/验收/)
          await action(turn,'task_review',{taskId:auditId,dispatchId:reviewDispatchId,verdict,...(verdict==='accept' && {checks:[{criterion:1,evidenceIndex:1,quote:'line 27',reason:'已核对第 27 行'}]}),reason:'已核对复核原件'})
          const proof=await current()
          assert.equal(proof?.next,verdict==='accept'?'review':'inspect_review')
          assert.deepEqual(proof?.independent,{parentId:taskId,readyTaskIds:[],attempts:[
            {taskId:auditId,dispatchId:reviewDispatchId,state:verdict==='accept'?'candidate':'unverified'},
          ]})
          const finalize=action(turn,'task_review',{...accept,reviewDispatchId})
          if (verdict==='accept') await finalize
          else await assert.rejects(finalize,/独立|退回/)
          assert.equal((await action(turn,'run_check')).complete,verdict==='accept')
        }
      }
      return '等待核实'
    })
    await f.send()
    await f.drain()
    assert.equal(stage,4)
    assert.equal(f.jobs().length,3)
  })

test('MCP tool definitions distinguish report mode and proof on the original task',async t=>{
  const f=await managerFixture(t,async turn=>{
    for (const name of ['orchestration_worker_start','orchestration_task_create']) {
      const def=turn.workerTools?.find(tool=>tool.definition.name===name)?.definition
      assert.match(JSON.stringify(def?.inputSchema) ?? '',/report.*independent.*同一.*复核/)
      assert.match(def?.description ?? '',/独立/)
    }
    return '核对工具'
  })
  await f.send()
  await f.drain()
})

test('a subsequent dispatch inherits the accepted criteria and cannot downgrade them',async t=>{
  let dispatchId='',stage=0
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) await done(turn)
    else if (++stage===1) {
      dispatchId=id((await action(turn,'worker_start',{spec:'核对导出',acceptance:'原日志',requirements:['日志路径'],
        evidenceSource:'report'})).dispatchId)
    } else if (stage===2) {
      const report=await action(turn,'worker_read',{dispatchId})
      await action(turn,'task_review',{taskId:report.taskId,dispatchId,verdict:'accept',reason:'已核对',
        checks:[{criterion:1,evidenceIndex:1,reason:'已核对日志'}]})
      const more={to:'dispatch:'+dispatchId,body:'补充另一个样本'}
      await assert.rejects(action(turn,'send',{...more,requirements:['任意文字']}),/验收/)
      dispatchId=id((await action(turn,'send',more)).dispatchId)
    } else {
      const report=await action(turn,'worker_read',{dispatchId})
      assert.equal(report.evidenceSource,'report')
      assert.deepEqual(report.requirements,['日志路径'])
      assert.equal(report.acceptance,'原日志')
      assert.equal(rows((await action(turn,'run_check')).unfinished)[0]?.status,'awaiting_acceptance')
      await action(turn,'task_review',{taskId:report.taskId,dispatchId,verdict:'accept',reason:'复查新增样本',
        checks:[{criterion:1,evidenceIndex:1,reason:'新增日志已核对'}]})
      assert.equal((await action(turn,'run_check')).complete,true)
    }
    return 'ok'
  })
  await f.send()
  await f.drain()
  assert.equal(stage,3)
})

test('a report alone cannot certify an artifact or GitHub check',async t=>{
  let stage=0
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) await done(turn,'有一个版本，CI 通过')
    else if (++stage===1) {
      for (const evidenceSource of ['artifact','github'])
        await action(turn,'worker_start',{spec:'核实 '+evidenceSource,evidenceSource})
    } else {
      const {tasks}=await action(turn,'task_list')
      for (const {taskId,dispatchId} of rows(tasks)) {
        await action(turn,'worker_read',{dispatchId})
        await assert.rejects(action(turn,'task_review',{taskId,dispatchId,verdict:'accept',reason:'已自报'}),/PR|版本|产物/)
      }
    }
    return 'ok'
  })
  await f.send()
  await f.drain()
  assert.ok(stage>=2)
})

test('a green check turning red can be observed again without reopening a previously passing loop',async t=>{
  let stage=0,ci='PENDING',itemId=''
  const pr='example/demo#79'
  const f=await managerFixture(t,async turn=>{
    if (++stage===1) itemId=id((await invoke(turn,'automations_watch_pr',{pr})).itemId)
    else if (stage===2) {
      ci='FAILURE'
      const blocked=await action(turn,'run_check')
      assert.equal(rows(blocked.pullRequests)[0]?.event,'ci_failed')
      assert.equal((await invoke(turn,'automations_watch_pr',{pr,itemId})).status,'waiting')
    } else {
      assert.match(turn.prompt,/ci_failed/)
      await assert.rejects(invoke(turn,'automations_watch_pr',{pr,itemId}),/提交/)
    }
    return '已记录'
  },{serviceRequest:async()=>githubState({ci})})
  connectGitHub(f)
  await f.send()
  await f.drain()
  ci='SUCCESS'
  for (let i=0;i<2;i++) {
    f.ws.db.run('UPDATE orchestration_pr_watches SET nextCheck=0')
    await f.ws.workers.checkPullRequests()
    await f.drain()
  }
  assert.equal(stage,3)
})

test('waiting for a required merge does not repeatedly wake the manager on the same green commit',async t=>{
  let stage=0,merged=false,itemId=''
  const pr='example/demo#79'
  const f=await managerFixture(t,async turn=>{
    if (++stage===1) {
      itemId=id((await item(turn,{action:'create',title:'等合并'})).id)
      await item(turn,{action:'link',itemId,refs:[pr],purpose:'merge'})
    }
    if (stage<=2) await invoke(turn,'automations_watch_pr',{pr,itemId})
    else {
      assert.match(turn.prompt,/merged/)
      assert.equal((await action(turn,'run_check')).readyToClose,true)
    }
    return 'ok'
  },{serviceRequest:async()=>githubState({ci:'SUCCESS',state:merged?'MERGED':'OPEN'})})
  connectGitHub(f)
  await f.send()
  await f.drain()
  for (const state of [false,false,true]) {
    merged=state
    f.ws.db.run('UPDATE orchestration_pr_watches SET nextCheck=0')
    await f.ws.workers.checkPullRequests()
    await f.drain()
    assert.equal(stage,merged?3:2)
  }
})
