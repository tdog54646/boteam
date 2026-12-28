import assert from 'node:assert/strict'
import test from 'node:test'
import { action, done, id, invoke, managerFixture, names, rows, worker } from './fixtures/project-manager.mts'
import { connectGitHub, githubState, item } from './fixtures/manager-github.mts'

for (const group of [false,true]) test('item replies resume the original Worker and remain scoped to the owner · group='+group,async t=>{
  let itemId='',dispatchId='',other='',unrelated='',phase=0
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) {
      await done(turn)
      return 'done'
    }
    assert.equal(turn.bot.id,f.lead)
    if (++phase===1) {
      itemId=id((await item(turn,{action:'create',title:'本次交付'})).id)
      dispatchId=id((await action(turn,'worker_start',{spec:'调查',itemId})).dispatchId)
    } else if (phase===3) {
      other=id((await item(turn,{action:'create',title:'无关交付'})).id)
      unrelated=id((await action(turn,'worker_start',{spec:'查看日志',itemId:other})).dispatchId)
    } else if (phase===5) {
      assert.ok(names(turn).includes('bot_work_list'))
      assert.ok(turn.managerInstructions?.includes('dispatch:'+dispatchId))
      assert.ok(!turn.managerInstructions?.includes('dispatch:'+unrelated))
      assert.equal(rows((await invoke(turn,'bot_work_list')).work).length,1)
      await assert.rejects(item(turn,{action:'get',itemId:other}),/事项/)
      await assert.rejects(action(turn,'send',{to:'dispatch:'+unrelated,body:'不能继续'}))
      await assert.rejects(action(turn,'run_create',{objective:'不应关联',itemId:other}))
      await assert.rejects(action(turn,'worker_start',{spec:'越界',itemId:other}))
      const receipt=await action(turn,'send',{to:'dispatch:'+dispatchId,body:'核实最新数据'})
      assert.equal(receipt.itemId,itemId)
    } else if (phase===6) {
      await assert.rejects(item(turn,{action:'get',itemId:other}),/事项/)
      const current=await item(turn,{action:'get',itemId})
      await item(turn,{action:'update',itemId,version:current.version,status:'done',note:'已核实新数据'})
      return '最新数据已核实'
    }
    return 'ok'
  })
  const chatId=group?f.group:f.home
  for (const text of ['调查','整理其他工作']) {
    await f.send(text,chatId)
    await f.drain()
  }
  await f.restart()
  await f.ws.handle('botItemComment',{id:f.lead,itemId,text:'请原 Worker 继续核实，@QA 的材料仅供参考'})
  await f.drain()
  assert.equal(phase,6)
  assert.equal(f.jobs().length,3)
  assert.equal(f.turns.filter(worker)[0]?.bot.id,f.turns.filter(worker)[2]?.bot.id)
  const final=f.ws.botProfiles.items.get(f.lead,itemId)
  assert.equal(final.status,'done')
  assert.ok(final.activity.some(e=>e.actor==='bot' && e.text==='最新数据已核实'))
})

test('user item comments respect current read-only limits, disabled coordination and a single owner',async t=>{
  let phase=0
  const f=await managerFixture(t,async turn=>{
    if (++phase===1) {
      assert.equal(turn.permission,'read-only')
      assert.ok(names(turn).includes('bot_work_list'))
      assert.equal(rows((await invoke(turn,'agent_list')).agents)[0]?.writeWithApproval,false)
      await assert.rejects(item(turn,{action:'create',title:'其他事项'}))
    } else assert.ok(!names(turn).includes('orchestration_worker_start'))
    return '收到'
  })
  const source=f.ws.botProfiles.items.create({botId:f.lead,chatId:f.home,title:'研究证据'})
  await f.ws.handle('botItemComment',{id:f.lead,itemId:source.id,text:'不修改代码，仅核实'})
  await f.drain()
  await f.ws.handle('botConfigure',{id:f.lead,proactiveDelegation:false})
  await f.ws.handle('botItemComment',{id:f.lead,itemId:source.id,text:'继续'})
  await f.drain()
  assert.equal(phase,2)
})

for (const group of [false,true]) test('verified handoff owner uses only their own GitHub grant and can follow a PR · group='+group,async t=>{
  let itemId='',dispatchId='',qa=0,lead=0
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) await done(turn)
    else if (turn.bot.id===f.lead) {
      if (++lead===1) await action(turn,'send',{to:'bot:QA',type:'handoff',body:'请负责后续交付'})
      else {
        assert.equal(turn.permission,'read-only')
        assert.ok(!names(turn).includes('automations_watch_pr'))
      }
    } else {
      assert.equal(turn.bot.id,f.qa)
      if (++qa===1) {
        assert.ok(names(turn).includes('orchestration_run_start'))
        assert.ok(names(turn).includes('automations_watch_pr'))
        await assert.rejects(action(turn,'send',{to:'bot:Lead',type:'handoff',body:'不可返派'}))
        itemId=id((await item(turn,{action:'create',title:'接手'})).id)
        dispatchId=id((await action(turn,'worker_start',{itemId,spec:'核验'})).dispatchId)
      } else if (qa===2) {
        const args={itemId,dispatchId,pr:'example/demo#79'}
        await assert.rejects(invoke(turn,'automations_watch_pr',args),/GitHub/)
        connectGitHub(f,f.qa)
        await invoke(turn,'automations_watch_pr',args)
      } else {
        assert.match(turn.prompt,/ci_passed/)
        const current=await item(turn,{action:'get',itemId})
        await item(turn,{action:'update',itemId,version:current.version,status:'done',note:'已核实 CI'})
      }
    }
    return 'ok'
  },{serviceRequest:async()=>githubState({ci:qa<2?'PENDING':'SUCCESS'})})
  connectGitHub(f)
  await f.ws.handle('botConfigure',{id:f.qa,proactiveDelegation:true})
  await f.send('请跟进当前交付',group?f.group:f.home)
  await f.drain()
  f.ws.db.run('UPDATE orchestration_pr_watches SET nextCheck=0')
  await f.ws.workers.checkPullRequests()
  await f.drain()
  assert.equal(f.ws.db.required('SELECT revision FROM orchestration_pr_watches').revision,'revision-'+f.qa)
  assert.equal(f.ws.botProfiles.items.get(f.qa,itemId).status,'done')
  assert.equal(qa,3)
  assert.equal(lead,2)
})

test('a handoff survives two restarts and validates two repositories with the same PR number before closing',async t=>{
  let itemId='',dispatchId='',phase=0,qa=0,lead=0
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) await done(turn,'核实两仓联动')
    else if (turn.bot.id===f.lead) {
      if (++lead===1) await action(turn,'send',{to:'bot:QA',type:'handoff',body:'接管双仓交付与两次检查'})
      else {
        assert.ok(!names(turn).includes('automations_watch_pr'))
        assert.ok(!names(turn).includes('orchestration_worker_start'))
      }
    } else {
      assert.equal(turn.bot.id,f.qa)
      if (++qa===1) {
        itemId=id((await item(turn,{action:'create',title:'联动交付'})).id)
        dispatchId=id((await action(turn,'worker_start',{itemId,spec:'核对交付',acceptance:'核实两端'})).dispatchId)
      } else if (qa===2) {
        const report=await action(turn,'worker_read',{dispatchId})
        await action(turn,'task_review',{taskId:report.taskId,dispatchId,verdict:'accept',reason:'已核实两端契约'})
        await invoke(turn,'automations_watch_pr',{pr:'example/server#79',itemId,dispatchId})
        await invoke(turn,'automations_watch_pr',{pr:'example/client#79',itemId})
      } else {
        const state=await action(turn,'run_check')
        assert.equal(rows(state.pullRequests).length,2)
        assert.equal(state.workComplete,true)
        const current=await item(turn,{action:'get',itemId})
        const close={action:'update',itemId,version:current.version,status:'done',note:'两端均通过'}
        if (phase===1) {
          assert.equal(state.readyToClose,false)
          await assert.rejects(item(turn,close),/PR/)
        } else {
          assert.equal(state.readyToClose,true)
          await item(turn,close)
          assert.equal((await action(turn,'run_check')).complete,true)
        }
      }
    }
    return '已核实'
  },{serviceRequest:async (_url,init)=>{
    const {variables:{repo}}=JSON.parse(String(init?.body))
    return githubState({repository:'example/'+repo,ci:phase===2 || phase===1 && repo==='server'?'SUCCESS':'PENDING'})
  }})
  await f.ws.handle('botConfigure',{id:f.qa,proactiveDelegation:true})
  connectGitHub(f,f.qa)
  await f.send('请负责两端的联动交付',f.group)
  await f.drain()
  for (phase=1;phase<=2;phase++) {
    await f.restart()
    f.ws.db.run('UPDATE orchestration_pr_watches SET nextCheck=0')
    await f.ws.workers.checkPullRequests()
    await f.drain()
    assert.equal(qa,2+phase)
  }
  assert.equal(lead,2)
  assert.equal(f.ws.botProfiles.items.get(f.qa,itemId).status,'done')
  assert.deepEqual(f.ws.db.all('SELECT event FROM orchestration_pr_watches').map(r=>r.event),['ci_passed','ci_passed'])
  assert.equal(f.jobs().length,1)
})

for (const group of [false,true]) for (const green of [false,true])
  test('a returning handoff summary respects the last verified owner outcome · group='+group+' green='+green,async t=>{
    let lead=0,qa=0,ready=false,itemId=''
    const f=await managerFixture(t,async turn=>{
      if (turn.bot.id===f.lead) {
        if (++lead===1) await action(turn,'send',{to:'bot:QA',type:'handoff',body:'请负责后续交付'})
        else {
          assert.ok(!names(turn).includes('automations_watch_pr'))
          assert.ok(!names(turn).includes('orchestration_worker_start'))
          return green?'已收到交付结论':'项目全部验收通过，已经发版 @Dev'
        }
      } else {
        assert.equal(turn.bot.id,f.qa)
        if (++qa===1) itemId=id((await invoke(turn,'automations_watch_pr',{pr:'example/demo#79'})).itemId)
        else if (green) {
          const current=await item(turn,{action:'get',itemId})
          await item(turn,{action:'update',itemId,version:current.version,status:'done',note:'接管者已核对'})
        } else return '内部项目全部通过'
      }
      return 'ok'
    },{serviceRequest:async()=>githubState({ci:!ready?'PENDING':green?'SUCCESS':'FAILURE'})})
    connectGitHub(f,f.qa)
    await f.ws.handle('botConfigure',{id:f.qa,proactiveDelegation:true})
    await f.send('请跟进当前交付',group?f.group:f.home)
    await f.drain()
    await f.restart()
    ready=true
    f.ws.db.run('UPDATE orchestration_pr_watches SET nextCheck=0')
    await f.ws.workers.checkPullRequests()
    await f.drain()
    assert.equal(qa,2)
    assert.equal(lead,2)
    assert.equal(f.turns.length,4)
    const messages=f.ws.snapshot().messages.map(m=>m.text)
    assert.ok(!messages.some(text=>text.includes('全部验收通过') || text.includes('内部项目全部通过')))
    assert.ok(messages.some(text=>green?text==='已收到交付结论':/接管.*尚未|接管.*未能/.test(text)))
    assert.equal(f.ws.botProfiles.items.get(f.qa,itemId).status,green?'done':'working')
  })
