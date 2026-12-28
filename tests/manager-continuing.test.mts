import assert from 'node:assert/strict'
import test from 'node:test'
import { action, done, id, invoke, managerFixture, rows, worker } from './fixtures/project-manager.mts'
import { connectGitHub, githubState, item } from './fixtures/manager-github.mts'

const pr='example/demo#79'
type Fixture=Awaited<ReturnType<typeof managerFixture>>
async function poll(f:Fixture) {
  f.ws.db.run('UPDATE orchestration_pr_watches SET nextCheck=0 WHERE event IS NULL')
  await f.ws.workers.checkPullRequests()
  await f.drain()
}

for (const finish of ['merged','cancelled','failed','head_changed'] as const)
  test('one merge obligation owns the same durable wait through CI and '+finish,async t=>{
    let stage=0,phase=0,watch='',itemId='',until=0
    const f=await managerFixture(t,async turn=>{
      if (++stage===1) {
        const result=await invoke(turn,'automations_watch_pr',{pr,purpose:'merge',minutes:47})
        watch=id(result.watchId)
        itemId=id(result.itemId)
        until=Number(result.expiresAt)
      } else if (stage===2) {
        const [row]=rows((await invoke(turn,'automations_watch_list')).watches)
        assert.equal(row?.watchId,watch)
        assert.equal(row?.next,'await_merge')
        assert.equal(row?.expiresAt,until)
        assert.match(turn.prompt,/ci_passed/)
        const state=await action(turn,'run_check')
        assert.equal(state.readyToClose,false)
        assert.equal(rows(state.items)[0]?.active,true)
        if (finish==='cancelled') await invoke(turn,'automations_watch_cancel',{watchId:watch})
        return '不再手动登记'
      } else {
        const state=await action(turn,'run_check')
        const [proof]=rows(state.pullRequests)
        assert.equal(proof?.event,finish==='failed'?'ci_failed':finish)
        assert.equal(state.readyToClose,finish==='merged')
        if (finish==='merged') {
          const current=await item(turn,{action:'get',itemId})
          await item(turn,{action:'update',itemId,version:current.version,status:'done',note:'已核实合并'})
          assert.equal((await action(turn,'run_check')).complete,true)
        }
      }
      return '正在跟进'
    },{serviceRequest:async()=>githubState({ci:phase===0?'PENDING':phase===2&&finish==='failed'?'FAILURE':'SUCCESS',
      state:phase===2 && finish==='merged'?'MERGED':'OPEN',head:phase===2&&finish==='head_changed'?'b'.repeat(40):undefined})})
    connectGitHub(f)
    await f.send('请持续跟进到实际合并')
    await f.drain()
    phase=1
    await poll(f)
    assert.equal(stage,2)
    await f.restart()
    await poll(f)
    await poll(f)
    assert.equal(stage,2)
    phase=2
    await poll(f)
    await poll(f)
    assert.equal(stage,finish==='cancelled'?2:3)
    const all=f.ws.db.all('SELECT watchId,event,expiresAt FROM orchestration_pr_watches')
    assert.equal(all.length,1)
    assert.equal(all[0]?.event,finish==='failed'?'ci_failed':finish)
    assert.equal(all[0]?.watchId,watch)
    assert.equal(all[0]?.expiresAt,until)
    assert.equal(f.ws.botProfiles.items.get(f.lead,itemId).status==='done',finish==='merged')
  })

test('an expired execution lease cannot be extended by a CI milestone or a late merge',async t=>{
  let calls=0,itemId='',phase=0
  const f=await managerFixture(t,async turn=>{
    calls++
    const result=await invoke(turn,'automations_watch_pr',{pr,purpose:'merge',minutes:4320})
    itemId=id(result.itemId)
    return '持续观察'
  },{serviceRequest:async()=>githubState({ci:phase?'SUCCESS':'PENDING',state:phase===2?'MERGED':'OPEN'})})
  connectGitHub(f)
  await f.send()
  await f.drain()
  f.ws.db.run("UPDATE collaboration_roots SET policy=json_set(policy,'$.manager.deadline',1)")
  phase=1
  await poll(f)
  await f.restart()
  assert.equal(f.ws.db.required('SELECT event FROM orchestration_pr_watches').event,null)
  phase=2
  await poll(f)
  await poll(f)
  assert.equal(calls,1)
  assert.equal(f.ws.db.required('SELECT event FROM orchestration_pr_watches').event,'merged')
  assert.equal(f.ws.botProfiles.items.get(f.lead,itemId).status,'needs_you')
})

test('a scoped owner reply resumes a timed out observation exactly once with a fresh deadline',async t=>{
  let phase=0,calls=0,itemId='',watch=''
  const f=await managerFixture(t,async turn=>{
    if (++calls===1) {
      const initial=await invoke(turn,'automations_watch_pr',{pr,purpose:'merge',minutes:1})
      watch=id(initial.watchId)
      itemId=id(initial.itemId)
    } else if (phase===1) {
      await assert.rejects(invoke(turn,'automations_watch_resume',{watchId:watch}),/主人|事项/)
    } else if (phase===2) {
      const args={watchId:watch,minutes:35,requestId:'resume-original'}
      const result=await invoke(turn,'automations_watch_resume',args)
      assert.equal(result.itemId,itemId)
      assert.notEqual(result.watchId,watch)
      assert.ok(Number(result.expiresAt)>Date.now())
      assert.equal(result.resumedFrom,watch)
      assert.deepEqual(await invoke(turn,'automations_watch_resume',args),result)
      await assert.rejects(invoke(turn,'automations_watch_resume',{watchId:watch}),/最新|重复|已/)
    } else {
      assert.equal((await action(turn,'run_check')).readyToClose,true)
    }
    return '核对状态'
  },{serviceRequest:async()=>githubState({ci:phase===3?'SUCCESS':'PENDING',state:phase===3?'MERGED':'OPEN'})})
  connectGitHub(f)
  await f.send()
  await f.drain()
  f.ws.db.run('UPDATE orchestration_pr_watches SET expiresAt=1')
  phase=1
  await poll(f)
  assert.equal(f.ws.botProfiles.items.get(f.lead,itemId).status,'needs_you')
  phase=2
  await f.ws.handle('botItemComment',{id:f.lead,itemId,text:'重新授权继续跟进至合并'})
  await f.drain()
  await f.restart()
  phase=3
  await poll(f)
  assert.equal(calls,4)
  assert.deepEqual(f.ws.db.all('SELECT event FROM orchestration_pr_watches ORDER BY rowid').map(w=>w.event),['timeout','merged'])
})

test('a sibling result and a CI milestone share one wake and keep the merge lease intact',async t=>{
  let stage=0,phase=0,wake='',itemId=''
  const f=await managerFixture(t,async turn=>{
    if (++stage===1) {
      const initial=await invoke(turn,'automations_watch_pr',{pr,purpose:'merge'})
      itemId=id(initial.itemId)
      wake=id(initial.watchId)
      await invoke(turn,'automations_watch_pr',{pr:'example/demo#80',itemId})
    } else if (stage===2) {
      const all=rows((await action(turn,'run_check')).pullRequests)
      assert.equal(all.find(r=>r.pr===pr)?.next,'await_merge')
      assert.equal(all.find(r=>r.pr==='example/demo#80')?.passed,true)
      const same=await invoke(turn,'automations_watch_pr',{pr,itemId})
      assert.equal(same.watchId,wake)
      assert.equal(same.reused,true)
    } else assert.equal((await action(turn,'run_check')).readyToClose,true)
    return '处理结果'
  },{serviceRequest:async(_url,init)=>{
    const {variables:{number}}=JSON.parse(String(init?.body))
    return githubState({number,ci:phase?'SUCCESS':'PENDING',state:phase===2&&number===79?'MERGED':'OPEN'})
  }})
  connectGitHub(f)
  await f.send()
  await f.drain()
  phase=1
  await poll(f)
  await f.restart()
  await poll(f)
  assert.equal(stage,2)
  phase=2
  await poll(f)
  assert.equal(stage,3)
  assert.deepEqual(f.ws.db.all('SELECT event FROM orchestration_pr_watches ORDER BY pr').map(w=>w.event),['merged','ci_passed'])
})

for(const merged of [false,true]) test('an accepted delivery with an open PR is visible without granting new work · merged='+merged,async t=>{
  let stage=0,itemId='',dispatchId='',green=false
  const pr='example/demo#79'
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) {
      await done(turn)
      return '已核实'
    }
    if (++stage===1) {
      itemId=id((await item(turn,{action:'create',title:'PRIVATE_RELEASE',status:'working'})).id)
      dispatchId=id((await action(turn,'worker_start',{itemId,spec:'核实材料'})).dispatchId)
    } else if (stage===2) {
      await invoke(turn,'automations_watch_pr',{itemId,pr,purpose:'delivery'})
    } else if(stage===3) {
      const row=await item(turn,{action:'get',itemId})
      await item(turn,{action:'update',itemId,status:'done',version:row.version,note:'符合交付约定'})
      assert.equal((await action(turn,'run_check')).complete,true)
    } else {
      const prompt=turn.managerInstructions ?? ''
      const list=await invoke(turn,'bot_work_list',{active:true})
      assert.equal(rows(list.work).length,merged?0:1)
      assert.equal(rows(list.items).length,merged?0:1)
      assert.equal(prompt.includes(pr),!merged)
      assert.ok(!prompt.includes('PRIVATE_RELEASE'))
      if (!merged) {
        const [record]=rows(list.work)
        assert.equal(record?.canContinue,false)
        assert.deepEqual(record?.openPullRequests,[pr])
        assert.deepEqual(record?.pendingPullRequests,[])
        assert.deepEqual(rows(list.items)[0]?.openPullRequests,[pr])
        await assert.rejects(action(turn,'send',{to:'dispatch:'+dispatchId,body:'未重新打开'}))
      }
      assert.equal((await action(turn,'run_check')).total,0)
    }
    return '核对'
  },{serviceRequest:async()=>githubState({ci:green?'SUCCESS':'PENDING',state:green&&merged?'MERGED':'OPEN'})})
  connectGitHub(f)
  await f.send()
  await f.drain()
  green=true
  f.ws.db.run('UPDATE orchestration_pr_watches SET nextCheck=0')
  await f.ws.workers.checkPullRequests()
  await f.drain()
  assert.equal(stage,3)
  await f.restart()
  await f.send('还有哪些工作可能要跟进')
  await f.drain()
  assert.equal(stage,4)
})
