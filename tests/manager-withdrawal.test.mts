import assert from 'node:assert/strict'
import test from 'node:test'
import { action, done, id, invoke, managerFixture, rows, worker } from './fixtures/project-manager.mts'
import { connectGitHub, githubState, item } from './fixtures/manager-github.mts'
import { itemDelivery } from '../desktop/manager/delivery.mts'

for (const when of ['queued','restart','late','reopened']) test('upstream cancellation fences an accepted assignee before '+when+' work or PR delivery',async t=>{
  let source='',target='',reads=0,owner=0,workers=0,lead=0,revoked=false
  const update=async(status:'working'|'canceled')=>{
    const version=f.ws.botProfiles.items.get(f.lead,source).version
    await f.ws.handle('botSetItem',{id:f.lead,itemId:source,version,status,...(status==='canceled' && {reason:'请停止交付'})})
  }
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) {
      workers++
      return '取消后不应执行'
    }
    if (turn.bot.id===f.lead) {
      if (++lead===1) source=id((await action(turn,'send',{to:'bot:QA',type:'handoff',body:'核对两份交付',requireReport:true})).itemId)
      return '安排中'
    }
    if (++owner===1) {
      target=id(rows((await action(turn,'run_check')).items)[0]?.itemId)
      if (when==='queued') await action(turn,'worker_start',{spec:'核实归档',itemId:target})
      else await invoke(turn,'automations_watch_pr',{pr:'example/demo#79',purpose:'merge',itemId:target})
    }
    return '尚待验证'
  },{serviceRequest:async()=>{
    if (++reads===1) return githubState()
    if (when==='late') await update('canceled')
    return githubState({state:'MERGED',ci:'SUCCESS'})
  }})
  await f.ws.handle('botConfigure',{id:f.qa,proactiveDelegation:true})
  connectGitHub(f,f.qa)
  const queue=f.ws.queueTask.bind(f.ws)
  let held:Parameters<typeof queue>|undefined
  t.mock.method(f.ws,'queueTask',(...args:Parameters<typeof queue>)=>{
    if (args[0].managed!=='work' || revoked) return queue(...args)
    held=args
    return undefined
  })
  await f.send('请交接发布工作',f.group)
  await f.drain(false)
  assert.ok(source && target)
  if (when!=='late') await update('canceled')
  revoked=true
  if (when==='queued') {
    assert.ok(held)
    queue(...held)
    await f.drain(false)
    assert.equal(workers,0)
    assert.ok(f.jobs().every(j=>j.state==='failed'||j.state==='cancelled'))
  } else {
    if (when==='reopened') await update('working')
    if (when==='restart') await f.restart()
    f.ws.db.run('UPDATE orchestration_pr_watches SET nextCheck=0 WHERE event IS NULL')
    await f.ws.workers.checkPullRequests()
    await f.drain(false)
    assert.equal(reads,when==='late'?2:1)
    const pr=itemDelivery(f.ws.db,target).pullRequests[0]!
    assert.equal(pr.passed,false)
    assert.ok(['revoked','cancelled'].includes(pr.event))
  }
  assert.equal(owner,1)
  assert.equal(itemDelivery(f.ws.db,source).complete,false)
})

test('cancel commits before interrupting a live assignee Worker, including a rolled back bulk edit',async t=>{
  let source='',started=false
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) {
      started=true
      const version=f.ws.botProfiles.items.get(f.lead,source).version
      await assert.rejects(f.ws.handle('botSetItem',{id:f.lead,status:'canceled',reason:'撤销',
        items:[{itemId:source,version},{itemId:'unknown',version}]}))
      assert.equal(turn.signal.aborted,false)
      assert.equal(f.jobs()[0]?.state,'running')
      await f.ws.handle('botSetItem',{id:f.lead,itemId:source,version,status:'canceled',reason:'撤销'})
      assert.equal(turn.signal.aborted,true)
      await assert.rejects(done(turn,'迟到回执'))
      return '迟到私密结果'
    }
    if (turn.bot.id===f.lead && !source) {
      source=id((await action(turn,'send',{to:'bot:QA',type:'handoff',body:'请负责执行',requireReport:true})).itemId)
    } else if (turn.bot.id===f.qa) {
      const target=id(rows((await action(turn,'run_check')).items)[0]?.itemId)
      await action(turn,'worker_start',{spec:'核实归档',itemId:target})
    }
    return '仍在执行'
  })
  await f.ws.handle('botConfigure',{id:f.qa,proactiveDelegation:true})
  await f.send('交接交付',f.group)
  await f.drain(false)
  assert.equal(started,true)
  assert.equal(f.jobs()[0]?.state,'cancelled')
  assert.ok(!f.ws.snapshot().messages.some(m=>m.text.includes('迟到私密结果')))
})

for (const group of [true,false]) test('upstream close stops two-hop and later-comment waits without cancelling unrelated work · '+group,async t=>{
  let source='',leaf='',lead=0,owner=0,other='',reads=0
  const f=await managerFixture(t,async turn=>{
    if (turn.bot.id===f.lead) {
      if (++lead===1) source=id((await action(turn,'send',{to:'bot:QA',type:'handoff',body:'提交校验',requireReport:true})).itemId)
      else if (lead===2) other=id((await invoke(turn,'automations_watch_pr',{pr:'example/demo#81',purpose:'merge'})).itemId)
    } else if (turn.bot.id===f.qa) {
      const check=await action(turn,'run_check')
      const [current]=rows(check.items)
      await action(turn,'send',{itemId:current?.itemId,to:'bot:Dev',type:'handoff',body:'核对签名'})
    } else {
      if (++owner===1) leaf=id(rows((await action(turn,'run_check')).items)[0]?.itemId)
      else await item(turn,{action:'get',itemId:leaf})
      await invoke(turn,'automations_watch_pr',{pr:owner===1?'example/demo#79':'example/demo#80',purpose:'merge',itemId:leaf})
    }
    return '核对中'
  },{serviceRequest:async(_url,init)=>{reads++;return githubState({number:JSON.parse(String(init?.body)).variables.number})}})
  for (const id of [f.qa,f.dev]) {
    await f.ws.handle('botConfigure',{id,proactiveDelegation:true})
    connectGitHub(f,id)
  }
  connectGitHub(f)
  await f.send('分派签名核实',group?f.group:f.home)
  await f.drain()
  assert.ok(leaf)
  await f.ws.handle('botItemComment',{id:f.dev,itemId:leaf,text:'还须等另一份相同内容的归档签名'})
  await f.drain()
  await f.send('另查发布状态',group?f.home:f.group)
  await f.drain()
  assert.ok(other)
  assert.equal(reads,3)
  const change=(status:'done'|'working')=>f.ws.handle('botSetItem',{id:f.lead,itemId:source,status,
    version:f.ws.botProfiles.items.get(f.lead,source).version})
  await change('done')
  await change('working')
  await f.restart()
  f.ws.db.run('UPDATE orchestration_pr_watches SET nextCheck=0')
  await f.ws.workers.checkPullRequests()
  await f.drain(false)
  assert.equal(owner,2)
  assert.equal(reads,4)
  assert.deepEqual(itemDelivery(f.ws.db,leaf).pullRequests.map(p=>p.event),['revoked','revoked'])
  assert.equal(itemDelivery(f.ws.db,other).pullRequests[0]?.event,'waiting')
})
