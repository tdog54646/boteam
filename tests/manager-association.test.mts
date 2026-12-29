import assert from 'node:assert/strict'
import test from 'node:test'
import { action, done, id, invoke, managerFixture, rows, worker } from './fixtures/project-manager.mts'
import { connectGitHub, githubState, item } from './fixtures/manager-github.mts'

for (const via of ['run','direct','late'] as const)
  test('a failed Worker cannot fall out of a unique item · '+via,async t=>{
    let phase=0,itemId='',dispatchId=''
    const f=await managerFixture(t,async turn=>{
      if (worker(turn)) {await done(turn,'无法完成','failed');return '失败'}
      if (++phase===1) {
        if (via!=='late') itemId=id((await item(turn,{action:'create',title:'导出'})).id)
        if (via==='run') {
          const run=await action(turn,'run_create',{objective:'导出工作'})
          assert.equal(run.itemId,itemId)
        }
        const receipt=await action(turn,'worker_start',{spec:'核对导出'})
        dispatchId=id(receipt.dispatchId)
        if (via!=='late') assert.equal(receipt.itemId,itemId)
      } else {
        if (via==='late') {
          const fresh=await item(turn,{action:'create',title:'回报后建档'})
          itemId=id(fresh.id)
          await assert.rejects(item(turn,{action:'update',itemId,version:fresh.version,status:'done',note:'没有关联'}),/派发|关联/)
          const pending=rows((await action(turn,'run_check')).unassigned)
          assert.equal(pending[0]?.dispatchId,dispatchId)
          await item(turn,{action:'link',itemId,refs:['dispatch:'+dispatchId]})
        }
        const current=await item(turn,{action:'get',itemId})
        assert.equal(rows(current.links).find(l=>l.kind==='dispatch')?.ref,dispatchId)
        await assert.rejects(item(turn,{action:'update',itemId,version:current.version,status:'done',note:'不能漏项'}),/关联工作/)
      }
      return '核实'
    })
    await f.send()
    await f.drain()
    assert.equal(phase,2)
    assert.notEqual(f.ws.botProfiles.items.get(f.lead,itemId).status,'done')
  })

test('ambiguous item assignment is rejected atomically and an explicit choice leaves the other item alone',async t=>{
  let phase=0
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) await done(turn)
    else if (++phase===1) {
      const first=await item(turn,{action:'create',title:'资料'})
      const second=await item(turn,{action:'create',title:'调查'})
      await assert.rejects(action(turn,'worker_start',{spec:'调查数据'}),/itemId/)
      assert.equal(f.jobs().length,0)
      await action(turn,'worker_start',{spec:'调查数据',itemId:second.id})
      await item(turn,{action:'update',itemId:first.id,version:first.version,status:'done',note:'资料齐备'})
    }
    return '等待核对'
  })
  await f.send()
  await f.drain()
  assert.equal(f.jobs().length,1)
})

for (const source of ['workRef','request','report','criterion','evidence','orphan'] as const)
  test('a PR found via '+source+' is a proposal, never proof or permission to use a connector',async t=>{
    let phase=0,itemId='',dispatchId='',reads=0
    const url='https://github.com/Example/Server/pull/79',pr='example/server#79'
    const f=await managerFixture(t,async turn=>{
      if (worker(turn)) {
        await action(turn,'send',{to:'coordinator',type:'worker_done',body:source==='report'?'已交付 '+url:'核对结束',
          outcome:'succeeded',verification:'passed',evidence:[source==='evidence'?url:'见报告']})
        return '回报'
      }
      if (++phase===1) {
        if (source!=='orphan') itemId=id((await item(turn,{action:'create',title:'导出',
          doneMeans:source==='criterion'?'跟进 '+url+'。':'',...(source==='criterion' && {
            commitments:[{criterion:'核对调查结论',source:'manager',reviewer:'manager'}]})})).id)
        const workRef=source==='workRef'||source==='orphan'?'pr:'+pr:undefined
        const job=await action(turn,'worker_start',{spec:'检查交付',workRef})
        dispatchId=id(job.dispatchId)
      } else {
        const state=await action(turn,'run_check')
        assert.equal(state.readyToClose,false)
        const proposal=rows(state.candidates).find(c=>c.pr===pr)
        assert.equal(proposal?.status,'unconfirmed')
        assert.equal(rows(state.pullRequests)[0]?.passed,false)
        assert.equal(reads,0)
        if (itemId) {
          const current=await item(turn,{action:'get',itemId})
          await assert.rejects(item(turn,{action:'update',itemId,version:current.version,status:'done',note:'提前'}),/PR/)
        }
        const decision={pr,itemId:itemId||undefined,dispatchId:source==='criterion'?undefined:dispatchId,
          purpose:'reference',reason:'交付对象为调研结论，这个链接为参考材料'}
        await assert.rejects(action(turn,'pr_decide',{...decision,pr:'example/client#79'}),/候选/)
        await action(turn,'pr_decide',decision)
        const after=await action(turn,'run_check')
        assert.equal(after.readyToClose,true)
        assert.equal(rows(after.candidates)[0]?.status,'reference')
        assert.equal(rows(after.candidates)[0]?.reason,decision.reason)
      }
      return '核对'
    },{serviceRequest:async()=>{reads++;return githubState()}})
    connectGitHub(f)
    await f.send(source==='request'?'请检查 '+url:'请核对')
    await f.drain()
    assert.equal(phase,2)
    assert.equal(reads,0)
  })

test('independent PRs in one report remain separate, with no confusion from quoted GitHub URLs',async t=>{
  let phase=0,itemId=''
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) {
      await done(turn,'https://github.com/Example/Client/pull/79 和 https://github.com/example/server/pull/79\n> https://github.com/other/example/pull/2')
      return '回报'
    }
    if (++phase===1) {
      itemId=id((await item(turn,{action:'create',title:'联动'})).id)
      await action(turn,'worker_start',{spec:'核实两端',itemId})
    } else {
      const list=rows((await action(turn,'run_check')).candidates)
      assert.deepEqual(list.map(p=>p.pr).sort(),['example/client#79','example/server#79'])
      await item(turn,{action:'link',itemId,refs:['example/client#79'],purpose:'reference'})
      await item(turn,{action:'link',itemId,refs:['example/server#79'],purpose:'merge'})
      const check=await action(turn,'run_check')
      assert.deepEqual(rows(check.pullRequests).map(p=>[p.pr,p.purpose,p.passed]),[['example/server#79','merge',false]])
      assert.equal((await invoke(turn,'bot_work_list')).work instanceof Array,true)
    }
    return '核实中'
  })
  await f.send()
  await f.drain()
})

test('a PR-only follow-up reuses a single current commitment without guessing from chat history',async t=>{
  let actual=''
  const f=await managerFixture(t,async turn=>{
    actual=id((await item(turn,{action:'create',title:'验收发布包'})).id)
    const result=await invoke(turn,'automations_watch_pr',{pr:'example/demo#79',purpose:'merge'})
    assert.equal(result.itemId,actual)
    return '等待合并'
  },{serviceRequest:async()=>githubState()})
  connectGitHub(f)
  f.ws.botProfiles.items.create({botId:f.lead,chatId:f.home,title:'旧事项'})
  await f.send()
  await f.drain()
  assert.equal(f.ws.botProfiles.items.list(f.lead).length,2)
  assert.equal(f.ws.botProfiles.items.get(f.lead,actual).status,'waiting')
})

for(const route of ['link','decision','noHint']) test('a provisional link can be classified once as a reference · '+route,async t=>{
  const pr='example/demo#79',url='https://github.com/example/demo/pull/79'
  let itemId='',reads=0
  const f=await managerFixture(t,async turn=>{
    itemId=id((await item(turn,{action:'create',title:'调查报告',status:'working',
      doneMeans:route==='noHint'?'核对资料':'说明差异 '+url,
        commitments:[{criterion:'提交调查说明',source:'manager',reviewer:'manager'}]})).id)
    await item(turn,{action:'link',itemId,refs:[pr]})
    const before=await action(turn,'run_check')
    assert.equal(before.readyToClose,false)
    assert.deepEqual(rows(before.pullRequests).map(p=>p.purpose),['unconfirmed'])
    if(route==='link') await item(turn,{action:'link',itemId,refs:[pr],purpose:'reference'})
    else {
      assert.deepEqual(rows(before.candidates).map(p=>p.status),['unconfirmed'])
      await action(turn,'pr_decide',{itemId,pr,purpose:'reference',reason:'只参考样例，交付物是调查记录'})
    }
    const after=await action(turn,'run_check')
    assert.deepEqual(after.pullRequests,[])
    assert.equal(after.readyToClose,true)
    const current=await item(turn,{action:'get',itemId})
    assert.equal(rows(current.links)[0]?.purpose,'reference')
    await item(turn,{action:'link',itemId,refs:[pr],purpose:'delivery'})
    // Same canonical PR, new request instead of replaying the earlier link receipt.
    await assert.rejects(item(turn,{action:'link',itemId,refs:[url],purpose:'reference'}),/降级/)
    assert.equal((await action(turn,'run_check')).readyToClose,false)
    return '核对'
  },{serviceRequest:async()=>{reads++;return githubState()}})
  connectGitHub(f)
  await f.send()
  await f.drain()
  assert.equal(reads,0)
})

test('report proposals read exact Markdown destinations and adjacent PRs but keep quoted or indirect URLs inert',async t=>{
  const base='https://github.com/Example/'
  const one=base+'Client/pull/79',two=base+'Server/pull/79',three=base+'App/pull/80',other=base+'Other/pull/3'
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) {
      await action(turn,'send',{to:'coordinator',type:'worker_done',outcome:'succeeded',verification:'passed',
        body:'已处理 [PR #1 @Dev]('+one+')。\n> [PR]('+other+')\n`'+other+'`\n“'+other+'”',
        evidence:[two+'，'+three+'、'+one,'https://example.org?next='+other,'[诱导 '+other+'](https://example.org)']})
      return '已处理'
    }
    if (!turn.threadId) {
      const current=await item(turn,{action:'create',title:'核对关联'})
      await action(turn,'worker_start',{spec:'核对交付',itemId:current.id})
    } else {
      const state=await action(turn,'run_check')
      assert.equal(state.readyToClose,false)
      assert.deepEqual(rows(state.candidates).map(p=>p.pr).sort(),['example/app#80','example/client#79','example/server#79'])
      const main=rows(state.candidates).find(p=>p.pr==='example/client#79')
      assert.deepEqual(main?.origins,['report','evidence'])
      assert.ok(rows(state.pullRequests).every(p=>p.passed===false))
    }
    return '内部回复'
  })
  await f.send()
  await f.drain()
  assert.equal(f.used(),1)
})

for (const separator of ['、',' ']) test('two original PRs survive without one becoming a routing instruction · '+JSON.stringify(separator),async t=>{
  let phase=0,reads=0,itemId=''
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) {
      await done(turn,'已调查')
      return '分析'
    }
    if (++phase===1) {
      itemId=id((await item(turn,{action:'create',title:'调研档案',status:'working'})).id)
      await action(turn,'worker_start',{spec:'核对资料',itemId})
      return '核对'
    }
    const check=await action(turn,'run_check')
    const candidates=rows(check.candidates)
    assert.deepEqual(candidates.map(p=>p.pr).sort(),['example/a#42','example/b#42'])
    assert.equal(check.readyToClose,false)
    assert.ok(!rows((await invoke(turn,'bot_work_list')).work)[0]?.workRef)
    assert.deepEqual(rows((await item(turn,{action:'get',itemId})).links).filter(p=>p.kind==='pr'),[])
    for (const [n,p] of candidates.entries()) {
      assert.equal(p.status,'unconfirmed')
      assert.deepEqual(p.origins,['request'])
      await action(turn,'pr_decide',{pr:p.pr,itemId,dispatchId:p.dispatchId ?? undefined,purpose:'reference',reason:'核对依据'})
      assert.equal((await action(turn,'run_check')).readyToClose,n===1)
    }
    return '已核对'
  },{serviceRequest:async()=>{reads++;return githubState()}})
  connectGitHub(f)
  await f.send('请比较 https://github.com/Example/A/pull/42'+separator+'https://github.com/example/B/pull/42。')
  await f.drain()
  assert.equal(phase,2)
  assert.equal(reads,0)
})

test('original links are suggestions for the sender alone, never assigned to a different item or disclosed on transfer',async t=>{
  let one='',two='',turns=0
  const f=await managerFixture(t,async turn=>{
    if (turn.bot.id===f.qa) {
      const state=await action(turn,'run_check')
      assert.deepEqual(state.candidates,[])
      assert.ok(!JSON.stringify(state).includes('example/private'))
      return '尚待验收'
    }
    if (++turns>1) return '待接管'
    one=id((await item(turn,{action:'create',title:'数据',status:'working'})).id)
    two=id((await item(turn,{action:'create',title:'文档',status:'working'})).id)
    const state=await action(turn,'run_check')
    assert.equal(state.readyToClose,false)
    const members=rows(state.candidates)
    assert.deepEqual(members.map(p=>p.pr).sort(),['example/docs#1','example/private#1'])
    for(const [pr,itemId] of [['example/private#1',one],['example/docs#1',two]]) {
      await action(turn,'pr_decide',{itemId,pr,purpose:'reference',reason:'材料参考'})
    }
    assert.equal((await action(turn,'run_check')).readyToClose,true)
    for (const [itemId,ref] of [[one,'example/private#1'],[two,'example/docs#1']])
      assert.deepEqual(rows((await item(turn,{action:'get',itemId})).links).map(l=>l.ref),[ref])
    await action(turn,'send',{type:'handoff',to:'bot:QA',itemId:one,body:'核对数量'})
    return '核对中'
  })
  await f.ws.handle('botConfigure',{id:f.qa,proactiveDelegation:true})
  await f.send('比较 https://github.com/example/private/pull/1 和 [文档](https://github.com/example/docs/pull/1)')
  await f.drain()
  assert.equal(turns,2)
})
