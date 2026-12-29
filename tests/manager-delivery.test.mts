import assert from 'node:assert/strict'
import test from 'node:test'
import { action, decide, done, id, invoke, managerFixture, rows, worker } from './fixtures/project-manager.mts'
import { connectGitHub, githubState, item } from './fixtures/manager-github.mts'

for (const link of ['start','late'] as const) test('an item adopted by '+link+' gates its whole Run and cannot cancel a running Worker',async t=>{
  let stage=0,taskId='',runId='',itemId=''
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) await done(turn)
    else if (++stage===1) {
      itemId=id((await item(turn,{action:'create',title:'核实报告'})).id)
      runId=id((await action(turn,'run_create',{objective:'处理事项'})).runId)
      const a=await action(turn,'task_create',{spec:'查数据'})
      taskId=id((await action(turn,'task_create',{spec:'复核',deps:[a.taskId]})).taskId)
      const receipt=await action(turn,'worker_start',{taskId:a.taskId,...(link==='start' && {itemId})})
      if (link==='late') await item(turn,{action:'link',itemId,refs:['dispatch:'+receipt.dispatchId]})
      assert.equal((await action(turn,'run_current')).itemId,itemId)
      const current=await item(turn,{action:'get',itemId})
      await assert.rejects(item(turn,{action:'update',itemId,status:'canceled',version:current.version,reason:'仍有活动'}),/执行|在途/)
    } else if (stage===2) {
      const current=await item(turn,{action:'get',itemId})
      await assert.rejects(item(turn,{action:'update',itemId,status:'done',version:current.version,note:'漏了复核'}),/关联工作/)
      assert.equal((await action(turn,'worker_start',{taskId,runId,mode:'verify'})).itemId,itemId)
    } else if (stage===3) {
      const before=await action(turn,'run_check')
      assert.equal(before.readyToClose,true)
      assert.equal(before.complete,false)
      const current=await item(turn,{action:'get',itemId})
      await item(turn,{action:'update',itemId,version:current.version,status:'done',note:'两项均已完成'})
      assert.equal((await action(turn,'run_check')).complete,true)
    }
    return 'ok'
  })
  await f.send()
  await f.drain()
  assert.equal(stage,3)
})

test('an unverified delivery PR blocks closing and cannot be relabelled as a supporting reference',async t=>{
  let stage=0,itemId=''
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) await done(turn)
    else if (++stage===1) {
      itemId=id((await item(turn,{action:'create',title:'交付',doneMeans:'CI 通过'})).id)
      await action(turn,'worker_start',{spec:'调查',itemId})
      await item(turn,{action:'link',itemId,refs:['Example/demo#79'],purpose:'delivery'})
    } else {
      const state=await action(turn,'run_check')
      assert.equal(state.complete,false)
      assert.equal(state.readyToClose,false)
      assert.equal(rows(state.pullRequests)[0]?.event,'unverified')
      const current=await item(turn,{action:'get',itemId})
      await assert.rejects(item(turn,{action:'update',itemId,version:current.version,status:'done',note:'提前结案'}),/PR/)
      await assert.rejects(item(turn,{action:'link',itemId,refs:['example/demo#79'],purpose:'reference'}),/降级|交付/)
      return '我宣布本次全部完成 @QA'
    }
    return 'ok'
  })
  await f.send('@Lead 处理',f.group)
  await f.drain()
  assert.ok(!f.ws.snapshot().messages.some(m=>m.text.includes('我宣布')))
  assert.ok(f.ws.snapshot().messages.some(m=>m.text.includes('example/demo#79') && m.text.includes('未核实')))
  assert.ok(!f.turns.some(turn=>turn.bot.id===f.qa))
})

for (const failure of ['ci_failed','head_changed'] as const)
  test('PR '+failure+' remains a blocker for public reporting, closing and run_use in the next request',async t=>{
    let runId='',dispatchId='',itemId='',phase=0,red=false
    const f=await managerFixture(t,async turn=>{
      if (worker(turn)) await done(turn)
      else if (++phase===1) {
        itemId=id((await item(turn,{action:'create',title:'修复'})).id)
        const start=await action(turn,'worker_start',{itemId,spec:'核实'})
        runId=id(start.runId)
        dispatchId=id(start.dispatchId)
      } else if (phase===2) await invoke(turn,'automations_watch_pr',{itemId,dispatchId,pr:'example/demo#79'})
      else {
        if (phase===4) await action(turn,'run_use',{runId})
        const current=await item(turn,{action:'get',itemId})
        const check=await action(turn,'run_check',{runId})
        assert.equal(check.complete,false)
        assert.equal(rows(check.pullRequests)[0]?.event,failure)
        await assert.rejects(item(turn,{action:'update',itemId,status:'done',version:current.version,note:'过早'}),/PR/)
        return '我宣布本次全部完成'
      }
      return 'waiting'
    },{serviceRequest:async()=>red ? githubState({ci:'FAILURE',...(failure==='head_changed' && {state:'MERGED',head:'d'.repeat(40)})}) : githubState()})
    connectGitHub(f)
    await f.send()
    await f.drain()
    red=true
    f.ws.db.run('UPDATE orchestration_pr_watches SET nextCheck=0')
    await f.ws.workers.checkPullRequests()
    await f.drain()
    assert.equal(phase,3)
    await f.restart()
    await f.send('核对上次交付')
    await f.drain()
    assert.equal(phase,4)
    assert.ok(!f.ws.snapshot().messages.some(m=>m.text.includes('我宣布')))
    assert.ok(f.ws.snapshot().messages.some(m=>m.text.includes('example/demo#79')))
  })

test('a reference-only PR stays visible while an item with no other blockers can close',async t=>{
  const f=await managerFixture(t,async turn=>{
    const itemId=id((await item(turn,{action:'create',title:'文档'})).id)
    await item(turn,{action:'link',itemId,refs:['example/docs#80'],purpose:'reference'})
    const current=await item(turn,{action:'get',itemId})
    assert.equal(rows(current.links)[0]?.purpose,'reference')
    await item(turn,{action:'update',itemId,version:current.version,status:'done',note:'资料已读'})
    return '已核对'
  })
  await f.send()
  await f.drain()
})

test('queuing work cannot certify final success or pass draft mentions to a relay',async t=>{
  let n=0
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) await done(turn)
    else if (++n===1) {
      await action(turn,'worker_start',{spec:'收集数据'})
      return '已全部完成，请 @QA 广播'
    }
    return '核对完毕'
  })
  await f.send('@Lead 核实',f.group)
  await f.drain()
  assert.equal(n,2)
  assert.ok(!f.ws.snapshot().messages.some(m=>m.text.includes('已全部完成')))
  assert.ok(f.ws.snapshot().messages.some(m=>m.text.includes('核对完毕')))
})

test('a supporting PR is never a continuation address or a delivery target',async t=>{
  let stage=0,itemId='',dispatchId=''
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) await done(turn)
    else if (++stage===1) {
      itemId=id((await item(turn,{action:'create',title:'研究资料'})).id)
      dispatchId=id((await action(turn,'worker_start',{spec:'整理',itemId})).dispatchId)
      await item(turn,{action:'link',itemId,refs:['example/docs#79'],purpose:'reference'})
    } else if (stage===3) {
      assert.ok(!turn.managerInstructions?.includes('dispatch:'+dispatchId))
      await assert.rejects(action(turn,'send',{to:'dispatch:'+dispatchId,body:'接着做'}),/续办/)
    }
    return 'ok'
  })
  for (const text of ['整理资料','核查 PR #79']) {
    await f.send(text)
    await f.drain()
  }
  assert.equal(stage,3)
})

test('when merging is required, successful CI on an open PR is insufficient',async t=>{
  let stage=0,itemId='',dispatchId=''
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) await done(turn)
    else if (++stage===1) {
      itemId=id((await item(turn,{action:'create',title:'合并发布'})).id)
      dispatchId=id((await action(turn,'worker_start',{spec:'核查',itemId})).dispatchId)
      await item(turn,{action:'link',itemId,refs:['example/demo#79'],purpose:'merge'})
    } else if (stage===2) await invoke(turn,'automations_watch_pr',{itemId,dispatchId,pr:'example/demo#79'})
    else {
      const current=await item(turn,{action:'get',itemId})
      assert.equal((await action(turn,'run_check')).readyToClose,false)
      await assert.rejects(item(turn,{action:'update',version:current.version,itemId,status:'done',note:'仅绿灯'}),/PR/)
    }
    return '检查中'
  },{serviceRequest:async()=>githubState({ci:'SUCCESS'})})
  connectGitHub(f)
  await f.send()
  await f.drain()
  await f.ws.workers.checkPullRequests()
  await f.drain()
  assert.equal(stage,3)
})

test('a standalone PR linked in this request gates the public answer without a Worker or a watch',async t=>{
  let phase=0
  const f=await managerFixture(t,async turn=>{
    if (++phase===1) {
      const itemId=id((await item(turn,{action:'create',title:'交付单独的 PR'})).id)
      await item(turn,{action:'link',itemId,refs:['example/demo#17'],purpose:'merge'})
      const state=await action(turn,'run_check')
      assert.equal(state.readyToClose,false)
      assert.deepEqual(rows(state.pullRequests).map(p=>[p.pr,p.purpose,p.event]),[['example/demo#17','merge','unverified']])
      return '我宣布已经合并 @QA'
    }
    await action(turn,'request_scope',{relation:'separate',reason:'用户独立询问术语'})
    assert.equal(rows((await action(turn,'run_check')).items).length,0)
    return '独立的后续答复'
  })
  await f.send('@Lead 核实发布',f.group)
  await f.drain()
  const messages=f.ws.snapshot().messages
  assert.ok(!messages.some(m=>m.text.includes('我宣布')))
  assert.ok(messages.some(m=>m.text.includes('example/demo#17') && m.text.includes('未核实')))
  assert.ok(!f.turns.some(turn=>turn.bot.id===f.qa))
  await f.send('@Lead 说明术语',f.group)
  await f.drain()
  assert.equal(phase,2)
  assert.ok(f.ws.snapshot().messages.some(m=>m.text.includes('独立的后续答复')))
})

test('a scoped item with no Run can be checked before and after the owner asks to close it',async t=>{
  const f=await managerFixture(t,async turn=>{
    const before=await action(turn,'run_check')
    assert.equal(before.workComplete,true)
    assert.equal(before.readyToClose,true)
    assert.equal(before.complete,false)
    const current=await item(turn,{action:'get',itemId:created.id})
    await item(turn,{action:'update',itemId:created.id,version:current.version,status:'done',note:'原要求已核对'})
    assert.equal((await action(turn,'run_check')).complete,true)
    return '已核实结案'
  })
  const created=f.ws.botProfiles.items.create({botId:f.lead,chatId:f.home,title:'核对手工登记的事项'})
  await f.ws.handle('botItemComment',{id:f.lead,itemId:created.id,text:'请核对这个事项，符合要求就结案。'})
  await f.drain()
  assert.equal(f.ws.botProfiles.items.get(f.lead,created.id).status,'done')
})

test('a standalone working item gates the creating turn but never an unrelated direct reply',async t=>{
  let stage=0,itemId=''
  const f=await managerFixture(t,async turn=>{
    if (++stage===1) {
      itemId=id((await item(turn,{action:'create',title:'核对方案',doneMeans:'交付完整方案',status:'working'})).id)
      const check=await action(turn,'run_check')
      assert.equal(check.complete,false)
      assert.deepEqual(rows(check.items).map(i=>i.itemId),[itemId])
      return '全部完成'
    }
    await action(turn,'request_scope',{relation:'separate',reason:'用户明确更换了话题'})
    assert.deepEqual((await action(turn,'run_check')).items,[])
    return '这个问题可以直接回答'
  })
  await f.send('核对方案')
  await f.drain()
  await f.restart()
  await f.send('聊个别的问题')
  await f.drain()
  const messages=f.ws.snapshot().messages.map(m=>m.text)
  assert.ok(!messages.includes('全部完成'))
  assert.ok(messages.some(text=>text.includes('事项仍需核对')))
  assert.ok(messages.includes('这个问题可以直接回答'))
})

test('abandoning a report cannot cancel an item while its Worker is still executing',async t=>{
  const running=Promise.withResolvers<AbortSignal>()
  const finish=Promise.withResolvers<void>()
  let dispatchId='',itemId=''
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) {
      running.resolve(turn.signal)
      await finish.promise
    } else if (!dispatchId) {
      itemId=id((await item(turn,{action:'create',title:'必须等进程退出'})).id)
      dispatchId=id((await action(turn,'worker_start',{itemId,spec:'核对'})).dispatchId)
    } else if (turn.prompt.endsWith('终止本次工作')) {
      try {
        await decide(f.ws,turn,action(turn,'worker_abandon',{dispatchId}),true)
        const state=await action(turn,'worker_show',{dispatchId})
        assert.equal(state.live,true)
        assert.equal((await running.promise).aborted,false)
        const current=await item(turn,{action:'get',itemId})
        await assert.rejects(item(turn,{action:'update',itemId,version:current.version,status:'canceled',reason:'停止'}),/在途|执行/)
      } finally { finish.resolve() }
    }
    return 'ok'
  })
  await f.send()
  await running.promise
  await f.send('终止本次工作')
  await f.drain(false)
  assert.equal(f.jobs()[0]?.state,'cancelled')
  assert.notEqual(f.ws.botProfiles.items.get(f.lead,itemId).status,'canceled')
  f.ws.botProfiles.items.update({botId:f.lead,itemId,status:'canceled',reason:'已退出'})
  assert.equal(f.ws.botProfiles.items.get(f.lead,itemId).status,'canceled')
})
