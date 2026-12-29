import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { itemDelivery } from '../desktop/manager/delivery.mts'
import { action, done, id, invoke, managerFixture, rows, worker } from './fixtures/project-manager.mts'
import { connectGitHub, githubState, item } from './fixtures/manager-github.mts'

for (const focus of ['get','comment','run_show','address','owner comment'] as const)
  test('a new turn accounts for exactly the selected earlier delivery · '+focus,async t=>{
    let phase=0,itemId='',runId='',number=0
    const cwd=await mkdtemp(join(tmpdir(),'boteam-focus-'))
    t.after(()=>rm(cwd,{recursive:true,force:true}))
    const f=await managerFixture(t,async turn=>{
      if (++phase===1) {
        const goal=await item(turn,{action:'create',title:'待合并',status:'working'})
        itemId=id(goal.id)
        number=Number(goal.number)
        await item(turn,{action:'link',itemId,refs:['example/demo#79'],purpose:'merge'})
        runId=id((await action(turn,'run_create',{objective:'交付',itemId})).runId)
        return '已登记'
      }
      if (phase===3) {
        await action(turn,'request_scope',{relation:'separate',reason:'用户单独提问'})
        const check=await action(turn,'run_check')
        assert.deepEqual(check.items,[])
        return '独立问题只需答复'
      }
      if (focus==='get') await item(turn,{action:'get',itemId})
      if (focus==='comment') await item(turn,{action:'comment',itemId,text:'核对进度'})
      if (focus==='run_show') {
        const plan=await action(turn,'run_show',{runId})
        assert.equal(plan.bound,false)
        assert.equal((await action(turn,'run_check',{runId})).scope,'run')
        await assert.rejects(action(turn,'task_create',{runId,spec:'不能借读取获得执行权'}))
      }
      const current=await action(turn,'run_check')
      assert.equal(current.complete,false)
      assert.deepEqual(rows(current.items).map(i=>i.itemId),[itemId])
      assert.equal(rows(current.pullRequests)[0]?.pr,'example/demo#79')
      assert.equal(rows(current.items)[0]?.scope,'item')
      assert.ok(Number(current.checkedAt)>0 && id(current.evidenceVersion))
      assert.equal(rows(current.items)[0]?.readyToClose,false)
      return '旧事项已全部达成'
    },{cwd})
    await f.send()
    await f.drain()
    await f.restart()
    if (focus==='owner comment') await f.ws.handle('botItemComment',{id:f.lead,itemId,text:'请核实进度'})
    else await f.send(focus==='address'?'继续核对事项 #'+number:'请核实先前交付')
    await f.drain()
    await f.send('单独问个别的问题')
    await f.drain()
    const replies=f.ws.snapshot().messages.map(m=>m.text)
    assert.ok(!replies.includes('旧事项已全部达成'))
    assert.ok(replies.includes('独立问题只需答复'))
  })

test('a changed PR invalidates the current verdict in the board, detail, local read and restart, without erasing the original sign-off',async t=>{
  let phase=0,green=true,itemId=''
  const f=await managerFixture(t,async turn=>{
    if (++phase===1) {
      itemId=id((await invoke(turn,'automations_watch_pr',{pr:'example/demo#79'})).itemId)
      return '已登记'
    }
    const current=await item(turn,{action:'get',itemId})
    if (phase===2) {
      await item(turn,{action:'update',itemId,version:current.version,status:'done',note:'核验已通过'})
      assert.equal((await action(turn,'run_check')).complete,true)
      green=false
      const next=await action(turn,'run_check')
      assert.equal(next.complete,false)
      assert.equal(itemDelivery(f.ws.db,itemId).complete,false)
      const [pr]=itemDelivery(f.ws.db,itemId).pullRequests
      assert.equal(pr?.event,'ci_failed')
      assert.equal(pr?.passed,false)
      const detail=await f.ws.handle('botItemDetail',{id:f.lead,itemId})
      assert.equal(detail.status,'done')
      assert.equal(detail.delivery?.complete,false)
      assert.equal(detail.delivery?.needsReview,true)
      assert.equal(f.ws.botProfiles.items.list(f.lead).find(i=>i.id===itemId)?.delivery?.needsReview,true)
      assert.equal(detail.delivery?.closedBy,'bot')
      assert.ok(detail.delivery?.blockers.some(b=>b.includes('ci_failed')))
      assert.equal(detail.delivery?.evidenceVersion,rows(next.items)[0]?.evidenceVersion)
      // An unrelated pending item prevents an overall final review. It
      // cannot revert this item's observed failure to the original green.
      const other=await item(turn,{action:'create',title:'第二项还在处理中',status:'working'})
      await item(turn,{action:'link',itemId:other.id,refs:['example/demo#80'],purpose:'merge'})
      const mixed=await action(turn,'run_check')
      assert.equal(mixed.readyToClose,false)
      const prior=rows(mixed.items).find(i=>i.itemId===itemId)
      const check=rows(mixed.pullRequests).find(p=>p.itemId===itemId)
      assert.equal(prior?.complete,false)
      assert.equal(prior?.readyToClose,false)
      assert.equal(prior?.needsReview,true)
      assert.equal(check?.passed,false)
      assert.equal(check?.event,'ci_failed')
      assert.equal(prior?.checkedAt,detail.delivery?.checkedAt)
      return '未核实宣布完成'
    }
    const pending=rows((await invoke(turn,'bot_work_list',{active:true})).items)
    assert.equal(rows(pending[0]?.pullRequests)[0]?.event,'ci_failed')
    const verified=await action(turn,'run_check')
    assert.equal(verified.complete,true)
    assert.equal(itemDelivery(f.ws.db,itemId).pullRequests[0]?.passed,true)
    assert.equal(itemDelivery(f.ws.db,itemId).complete,true)
    return '重新核验完成'
  },{serviceRequest:async()=>githubState({ci:green?'SUCCESS':'FAILURE'})})
  connectGitHub(f)
  await f.send()
  await f.drain()
  f.ws.db.run('UPDATE orchestration_pr_watches SET nextCheck=0')
  await f.ws.workers.checkPullRequests()
  await f.drain()
  await f.restart()
  assert.equal(itemDelivery(f.ws.db,itemId).complete,false)
  assert.equal((await f.ws.handle('botItemDetail',{id:f.lead,itemId})).delivery?.needsReview,true)
  assert.ok(!f.ws.snapshot().messages.some(m=>m.text.includes('未核实宣布完成')))
  green=true
  await f.send('重新核实进度')
  await f.drain()
  assert.equal(phase,3)
})

test('Worker execution, review and acceptance project consistently into patrol and item detail',async t=>{
  let phase=0,itemId='',dispatchId='',taskId='',patrol=0
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) {
      const detail=await f.ws.handle('botItemDetail',{id:f.lead,itemId})
      assert.equal(detail.delivery?.active,true)
      assert.equal(f.ws.botProfiles.items.list(f.lead).find(i=>i.id===itemId)?.delivery?.active,true)
      await f.ws.handle('botRunPatrol',{id:f.lead})
      await done(turn,'复算通过')
      return '回报'
    }
    if (++phase===1) {
      itemId=id((await item(turn,{action:'create',title:'报表分析',status:'working'})).id)
      const work=await action(turn,'worker_start',{spec:'复算',acceptance:'核实数据'})
      dispatchId=id(work.dispatchId)
      taskId=id(work.taskId)
      return '开始'
    }
    const detail=await f.ws.handle('botItemDetail',{id:f.lead,itemId})
    const link=detail.links.find(l=>l.kind==='dispatch' && l.ref===dispatchId)
    assert.ok(link?.kind==='dispatch')
    assert.equal(link.state,'awaiting_acceptance')
    assert.equal(detail.delivery?.active,false)
    assert.equal(detail.delivery?.readyToClose,false)
    const report=await action(turn,'worker_read',{dispatchId})
    assert.equal(report.state,'succeeded')
    await action(turn,'task_review',{taskId,dispatchId,verdict:'accept',checks:[{criterion:1,evidenceIndex:1,quote:'line 27',reason:'已核对第 27 行'}],reason:'已核实回报'})
    const approved=await f.ws.handle('botItemDetail',{id:f.lead,itemId})
    assert.equal(approved.delivery?.readyToClose,true)
    assert.notEqual(approved.delivery?.evidenceVersion,detail.delivery?.evidenceVersion)
    return '复算通过'
  })
  f.ws.adapters.codex!.followupSuggestion=async({transcript})=>{
    patrol++
    const [entry]=rows(JSON.parse(transcript).items)
    assert.equal(entry?.hasActiveWork,1)
    assert.equal(entry?.readyToClose,false)
    return '[]'
  }
  await f.send()
  await f.drain()
  assert.equal(patrol,1)
})

test('a manual closure preserves its source without fabricating PR evidence',async t=>{
  const f=await managerFixture(t,()=> 'ok')
  const items=f.ws.botProfiles.items
  const itemId=items.create({botId:f.lead,chatId:f.home,title:'手工决定'}).id
  items.link({botId:f.lead,itemId,refs:['example/demo#79'],purpose:'merge'})
  items.update({botId:f.lead,itemId,status:'done',actor:'user'})
  const detail=await f.ws.handle('botItemDetail',{id:f.lead,itemId})
  assert.equal(detail.delivery?.closedBy,'user')
  assert.equal(detail.delivery?.complete,false)
  assert.equal(detail.delivery?.needsReview,true)
})

test('a later turn of the receiving agent keeps its local success separate from the full delivery',async t=>{
  let qa=0,lead=0,source='',received='',goal=''
  const f=await managerFixture(t,async turn=>{
    if (turn.bot.id===f.lead) {
      if (++lead===1) {
        source=id((await item(turn,{action:'create',title:'内部发布'})).id)
        await item(turn,{action:'link',itemId:source,refs:['private/project#78'],purpose:'merge'})
        goal=id((await action(turn,'send',{to:'bot:QA',body:'核对文档',type:'handoff',itemId:source})).goalId)
      }
      return '正在核对原始目标'
    }
    if (++qa===1) {
      const [local]=rows((await action(turn,'run_check')).items)
      received=id(local?.itemId)
      const closed=await item(turn,{action:'update',itemId:received,version:local?.version,status:'done',note:'已查阅文档'})
      await action(turn,'handoff_report',{itemId:received,version:closed.version,conclusion:'文档已查'})
      return '文档已查'
    }
    await item(turn,{action:'get',itemId:received})
    const current=await action(turn,'run_check')
    assert.equal(current.localComplete,true)
    assert.equal(current.goalId,goal)
    assert.equal(current.complete,false)
    assert.equal(current.goalComplete,false)
    assert.doesNotMatch(JSON.stringify(current),/private\/project|内部发布/)
    return '擅自宣布全组交付完毕 @Dev'
  })
  await f.ws.handle('botConfigure',{id:f.qa,proactiveDelegation:true})
  await f.send('请负责这项交付',f.group)
  await f.drain()
  await f.restart()
  await f.ws.handle('send',{chatId:f.group,text:'@QA 上次接手的交付进度如何',recipients:[f.qa]})
  await f.drain()
  assert.equal(qa,2)
  assert.equal(lead,2)
  assert.ok(!f.ws.snapshot().messages.some(m=>m.text.includes('擅自宣布')))
  assert.ok(!f.turns.some(turn=>turn.bot.id===f.dev))
})

test('inspecting a historical plan displays unfinished work without scheduling a model wake',async t=>{
  const cwd=await mkdtemp(join(tmpdir(),'boteam-inspect-'))
  t.after(()=>rm(cwd,{recursive:true,force:true}))
  let runId='',calls=0
  const f=await managerFixture(t,async turn=>{
    calls++
    if (!runId) {
      const created=await action(turn,'run_create',{objective:'核对数据'})
      runId=id(created.runId)
      await action(turn,'task_create',{spec:'待调查'})
    } else if (!turn.prompt.includes('请查看先前计划')) return '按需待办'
    else {
      await action(turn,'run_show',{runId})
      assert.equal(rows((await action(turn,'run_check')).unfinished).length,1)
    }
    return '待办'
  },{cwd})
  await f.send('建立交付计划')
  await f.drain()
  const baseline=calls
  await f.send('请查看先前计划')
  await f.drain()
  assert.equal(calls,baseline+1)
})

for (const invalid of ['report','account']) test('a missing '+invalid+' affects only its own item during joint review',async t=>{
  const work:{itemId:string;taskId:string;dispatchId:string}[]=[]
  let verified=false
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) {
      await done(turn)
      return '已核实'
    }
    if (!turn.threadId) {
      for (const title of ['结算金额','费用核对']) {
        const itemId=id((await item(turn,{action:'create',title,status:'working'})).id)
        const created=await action(turn,'run_create',{objective:title,itemId})
        const actionResult=await action(turn,'worker_start',{spec:title,runId:created.runId,acceptance:'核对'+title})
        work.push({itemId,taskId:id(actionResult.taskId),dispatchId:id(actionResult.dispatchId)})
      }
      return '核对中'
    }
    if ((await action(turn,'run_check')).awaitSummary) return '等待其他记录'
    for(const {itemId,taskId,dispatchId} of work) {
      await action(turn,'worker_read',{dispatchId})
      await action(turn,'task_review',{taskId,dispatchId,verdict:'accept',checks:[{criterion:1,evidenceIndex:1,quote:'line 27',reason:'已核对第 27 行'}],reason:'核对原报告'})
      const stored=await item(turn,{action:'get',itemId})
      await item(turn,{action:'update',itemId,version:stored.version,status:'done',note:'已核对'})
    }
    assert.equal((await action(turn,'run_check')).complete,true)
    const [first,other]=work
    assert.ok(first && other)
    const db=f.ws.db
    if (invalid==='report') db.run('DELETE FROM orchestration_evidence WHERE dispatchId=?',first.dispatchId)
    else db.run("UPDATE worker_sessions SET binding='invalidated' WHERE id=(SELECT sessionId FROM worker_jobs WHERE id=?)",first.dispatchId)
    const current=await action(turn,'run_check')
    assert.equal(current.complete,false)
    assert.equal(itemDelivery(db,first.itemId).needsReview,true)
    assert.equal(itemDelivery(db,other.itemId).complete,true)
    assert.equal(rows(current.items).find(r=>r.itemId===other.itemId)?.complete,true)
    assert.equal(rows(current.blockers)[0]?.taskId,first.taskId)
    verified=true
    return '原验收已改变'
  })
  await f.send()
  await f.drain()
  assert.equal(verified,true)
  await f.restart()
  assert.equal(itemDelivery(f.ws.db,work[0]!.itemId).needsReview,true)
  assert.equal(itemDelivery(f.ws.db,work[1]!.itemId).needsReview,false)
})

for (const path of ['direct','planned','late','separate']) test('each independent part of a tracked parallel delivery needs acceptance · '+path,async t=>{
  let itemId='',check='',checked=false
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) {
      await done(turn,'两页记录均已核过')
      return '已核'
    }
    if (!turn.threadId) {
      const track=async()=>id((await item(turn,{action:'create',title:'核对两份独立数据',status:'working'})).id)
      if (path!=='late') itemId=await track()
      const first={spec:'核对计费代码',acceptance:'算出实收金额'}
      const other={spec:'独立复核台账'}
      if (path==='planned') {
        await action(turn,'run_create',{itemId,objective:'核实两项原始记录'})
        const a=await action(turn,'task_create',first)
        const b=await action(turn,'task_create',other)
        await action(turn,'run_start',{steps:[{taskId:a.taskId,mode:'investigate'},{taskId:b.taskId,mode:'verify'}]})
      } else {
        const begin=()=>action(turn,'worker_start',{...other,mode:'verify'})
        if (path==='separate') {
          await begin()
          await action(turn,'run_create',{itemId,objective:'按台账复核异常'})
        }
        const a=await action(turn,'worker_start',first)
        if (path!=='separate') await begin()
        if (path==='late') {
          itemId=await track()
          await item(turn,{action:'link',itemId,refs:['dispatch:'+a.dispatchId]})
        }
      }
      return '安排两份核查'
    }
    const state=await action(turn,'run_check')
    if (state.awaitSummary) return '等待其他记录'
    const tasks=rows(state.unfinished)
    assert.equal(tasks.length,2)
    assert.ok(tasks.every(t=>t.status==='awaiting_acceptance'))
    for (const row of tasks) {
      const report=await action(turn,'worker_read',{dispatchId:row.dispatchId})
      if (report.acceptance!=='算出实收金额') check=id(report.acceptance)
      await action(turn,'task_review',{taskId:row.taskId,dispatchId:row.dispatchId,verdict:'accept',checks:[{criterion:1,evidenceIndex:1,quote:'line 27',reason:'已核对第 27 行'}],reason:'核对实收计算和台账原始记录'})
      const record=await item(turn,{action:'get',itemId})
      const close=()=>item(turn,{action:'update',status:'done',version:record.version,itemId,note:'复核两份证据'})
      if (!checked) {
        checked=true
        await assert.rejects(close(),/关联工作|验收/)
        assert.equal((await action(turn,'run_check')).readyToClose,false)
        assert.equal(itemDelivery(f.ws.db,itemId).readyToClose,false)
      } else await close()
    }
    assert.equal((await action(turn,'run_check')).complete,true)
    return '已分别核验'
  })
  await f.send('需要核实两份独立材料')
  await f.drain()
  await f.restart()
  assert.ok(check)
  assert.equal(itemDelivery(f.ws.db,itemId).complete,true)
  assert.equal(f.ws.db.required('SELECT count(*) AS n FROM orchestration_reviews').n,2)
})
