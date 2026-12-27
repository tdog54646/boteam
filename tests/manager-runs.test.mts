import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { action, done, id, managerFixture, rows, worker } from './fixtures/project-manager.mts'

test('a fresh user request may explicitly resume an idle run after restart without moving past dispatches or receipts',async t=>{
  let stage=0,runId='',second='',first='',original=''
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) {
      if (stage===1) assert.match(turn.prompt,/已核对输入格式/)
      await done(turn,stage===0?'已核对输入格式':'已核对输出格式')
    } else if (!runId) {
      runId=id((await action(turn,'run_create',{objective:'跨回合工作'})).runId)
      const firstAction=await action(turn,'worker_start',{spec:'先检查输入',requestId:'first'})
      first=id(firstAction.dispatchId)
      second=id((await action(turn,'task_create',{spec:'再检查输出',deps:[firstAction.taskId]})).taskId)
    } else if (stage===1 && !turn.managerInstructions?.includes('"wake":"summary"')) {
      assert.equal((await action(turn,'run_current')).runId,null)
      const prior=rows((await action(turn,'run_list')).runs).find(r=>r.runId===runId)
      assert.equal(prior?.resumable,true)
      assert.equal(prior?.current,false)
      const show=await action(turn,'run_show',{runId})
      assert.deepEqual(rows(show.tasks).map(r=>r.status),['completed','ready'])
      await assert.rejects(action(turn,'worker_start',{taskId:second}))
      assert.equal((await action(turn,'request_show',{requestId:'first'})).found,false)
      const bind=()=>action(turn,'run_use',{runId,requestId:'resume'})
      assert.deepEqual(await bind(),await bind())
      assert.equal((await action(turn,'run_current')).runId,runId)
      assert.equal(rows((await action(turn,'worker_list')).workers)[0]?.dispatchId,first)
      assert.match(JSON.stringify(await action(turn,'worker_read',{dispatchId:first})),/已核对输入格式/)
      await action(turn,'worker_start',{taskId:second})
    } else if (stage===1) {
      assert.equal(rows((await action(turn,'task_list')).tasks).filter(r=>r.status==='completed').length,2)
    }
    return 'ok'
  })
  await f.send()
  await f.drain()
  original=f.ws.db.required<{rootId:string}>('SELECT rootId FROM worker_jobs WHERE id=?',first).rootId
  await f.restart()
  stage=1
  await f.send('接着上次的计划继续')
  await f.drain()
  assert.equal(f.used(),1)
  assert.deepEqual(f.jobs().map(j=>j.state),['succeeded','succeeded'])
  assert.equal(f.ws.db.required('SELECT rootId FROM worker_jobs WHERE id=?',first).rootId,original)
  assert.equal(f.ws.db.required('SELECT count(DISTINCT rootId) AS n FROM worker_jobs').n,2)
})

for (const kind of ['replaced','stopped','other chat','different account']) test('run resumption refuses '+kind,async t=>{
  const root=await realpath(await mkdtemp(join(tmpdir(),'boteam-run-')))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const cwd=join(root,'project')
  await mkdir(cwd)
  let runId=''
  const f=await managerFixture(t,async turn=>{
    if (!runId) {
      runId=id((await action(turn,'run_create',{objective:'仅限此处'})).runId)
      await action(turn,'task_create',{spec:'等下一步'})
      await action(turn,'run_pause',{runId,reason:'等待下一次用户指令'})
    } else {
      assert.deepEqual((await action(turn,'run_list')).runs,[])
      await assert.rejects(action(turn,'run_show',{runId}))
      await assert.rejects(action(turn,'run_use',{runId}))
    }
    return 'ok'
  },{cwd})
  await f.send()
  await f.drain()
  if (kind==='replaced') {
    await rename(cwd,join(root,'original'))
    await mkdir(cwd)
  } else if (kind==='stopped') f.ws.db.run('UPDATE collaboration_roots SET stopped=1')
  else if (kind==='different account') f.ws.db.run("UPDATE accounts SET identity='new-user'")
  await f.send('继续',kind==='other chat'?f.group:f.home)
  await f.drain()
  assert.equal(f.turns.length,2)
})

test('a running batch cannot be rebound to a second root',async t=>{
  const running=Promise.withResolvers<void>(),finish=Promise.withResolvers<void>()
  let runId='',checked=false
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) {
      running.resolve()
      await finish.promise
      await done(turn)
    } else if (!runId) runId=id((await action(turn,'worker_start',{spec:'检查进度'})).runId)
    else if (turn.prompt.endsWith('另一次请求')) {
      try {
        assert.equal(rows((await action(turn,'run_list')).runs).find(r=>r.runId===runId)?.resumable,false)
        await assert.rejects(action(turn,'run_use',{runId}))
        checked=true
      } finally { finish.resolve() }
    }
    return 'ok'
  })
  await f.send()
  await running.promise
  await f.send('另一次请求')
  await f.drain()
  assert.equal(checked,true)
})

test('discovery before a run is selected returns empty lists without creating or granting a plan',async t=>{
  const f=await managerFixture(t,async turn=>{
    assert.deepEqual(await action(turn,'run_current'),{runId:null})
    assert.deepEqual(await action(turn,'task_list',{ready:true}),{runId:null,tasks:[]})
    assert.deepEqual(await action(turn,'gate_list',{status:'pending'}),{runId:null,gates:[]})
    assert.deepEqual(await action(turn,'worker_list'),{runId:null,workers:[]})
    for (const name of ['task_list','gate_list','worker_list']) {
      await assert.rejects(action(turn,name,{runId:'foreign'}))
    }
    await assert.rejects(action(turn,'gate_list',{taskId:'unknown'}))
    await assert.rejects(action(turn,'task_create',{spec:'没有绑定计划'}))
    assert.deepEqual((await action(turn,'run_list')).runs,[])
    return '无需派工'
  })
  await f.send()
  await f.drain()
  assert.equal(f.ws.db.required('SELECT count(*) AS n FROM orchestration_runs').n,0)
  assert.equal(f.used(),0)
})
