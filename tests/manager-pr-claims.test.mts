import assert from 'node:assert/strict'
import test from 'node:test'
import { action, id, invoke, managerFixture, rows, worker } from './fixtures/project-manager.mts'
import { connectGitHub, githubState, item } from './fixtures/manager-github.mts'

for (const [text,claim] of [
  ['PR 已通过','pr:?'],['PR #79 已通过','pr:79'],['Example/Demo#79 已通过','github:example/demo#79']
] as const) for (const linked of [false,true]) {
  test('an ambiguous Worker claim stays provisional without a Git origin · '+text+' item='+linked,async t=>{
    let itemId='',dispatchId='',checks=0,stage=0
    const f=await managerFixture(t,async turn=>{
      if (worker(turn)) {
        await action(turn,'send',{type:'worker_done',to:'coordinator',body:text,outcome:'succeeded'})
      } else if (!stage++) {
        if (linked) itemId=id((await item(turn,{action:'create',title:'跟进变更'})).id)
        dispatchId=id((await action(turn,'worker_start',{spec:'核查变更',itemId:itemId||undefined})).dispatchId)
      } else {
        const check=await action(turn,'run_check')
        assert.equal(check.complete,false)
        assert.equal(check.readyToClose,false)
        const [hint]=rows(check.candidates)
        assert.equal(hint?.pr,claim)
        assert.equal(hint.status,'unconfirmed')
        assert.equal(hint.dispatchId,dispatchId)
        assert.equal(checks,0)
        if (stage===2) return '声称 PR 交付已通过'
        const decision={dispatchId,pr:claim,itemId:itemId || undefined,reason:'已向负责人核对用途'}
        await assert.rejects(action(turn,'pr_decide',{...decision,purpose:'reference'}),/request_scope/)
        await action(turn,'request_scope',{relation:'continue',...(linked ? {itemId}:{runId:rows(check.unassigned)[0]?.runId})})
        if (!linked) {
          await assert.rejects(action(turn,'pr_decide',{...decision,purpose:'merge',resolvedPr:'example/demo#79'}),/事项/)
          await action(turn,'pr_decide',{...decision,purpose:claim.startsWith('github:')?'issue':'reference'})
          assert.equal((await action(turn,'run_check')).complete,true)
        } else {
          if (claim!=='pr:?') await assert.rejects(action(turn,'pr_decide',{...decision,purpose:'merge',resolvedPr:'example/demo#80'}))
          if (claim.startsWith('github:')) await assert.rejects(action(turn,'pr_decide',{...decision,purpose:'merge',resolvedPr:'example/other#79'}))
          else await assert.rejects(action(turn,'pr_decide',{...decision,purpose:'merge'}),/仓库|完整/)
          await action(turn,'pr_decide',{...decision,purpose:'merge',resolvedPr:'example/demo#79'})
          const state=await action(turn,'run_check')
          assert.equal(state.complete,false)
          assert.deepEqual(rows(state.pullRequests).map(p=>[p.pr,p.purpose]),[['example/demo#79','merge']])
          assert.equal(checks,0)
          await invoke(turn,'automations_watch_pr',{pr:'example/demo#79',itemId,purpose:'merge'})
        }
      }
      return '正在跟进'
    },{serviceRequest:async()=>{checks++;return githubState()}})
    connectGitHub(f)
    await f.send('看看这次改动')
    await f.drain()
    assert.equal(stage,2)
    assert.equal(checks,0)
    assert.ok(!f.ws.snapshot().messages.some(m=>m.text.includes('声称 PR 交付')))
    await f.restart()
    await f.send('上次的变更之后怎么样了？')
    await f.drain()
    assert.equal(stage,3)
    assert.equal(checks,linked?1:0)
  })
}

test('a typed Worker PR list is scoped to the report and cannot open a connector or replace proof',async t=>{
  let stage=0
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) {
      const report={type:'worker_done',to:'coordinator',body:'已整理两份改动',outcome:'succeeded'}
      await assert.rejects(action(turn,'send',{...report,pullRequests:['#79']}))
      await assert.rejects(action(turn,'send',{...report,type:'status',pullRequests:['example/demo#79']}))
      await action(turn,'send',{...report,pullRequests:['example/demo#79','https://github.com/example/other/pull/79']})
    } else if (!stage++) await action(turn,'worker_start',{spec:'查看工作'})
    else {
      const state=await action(turn,'run_check')
      assert.equal(state.complete,false)
      assert.deepEqual(rows(state.candidates).map(c=>[c.pr,c.origins]),[
        ['example/demo#79',['declaration']],['example/other#79',['declaration']]])
    }
    return '状态待确认'
  })
  await f.send()
  await f.drain()
  assert.equal(stage,2)
  assert.equal(f.ws.db.all('SELECT 1 FROM orchestration_pr_watches').length,0)
})

test('literal examples and quoted PRs in an ordinary report are not claims',async t=>{
  let stage=0
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) await action(turn,'send',{type:'worker_done',to:'coordinator',outcome:'succeeded',
      body:'相关地址是 issue #79。\n> PR #80，example/demo#80\n`PR 已通过`。'})
    else if (!stage++) await action(turn,'worker_start',{spec:'查看说明'})
    else {
      const state=await action(turn,'run_check')
      assert.deepEqual(state.candidates,[])
      assert.equal(state.complete,true)
    }
    return '已看过说明'
  })
  await f.send()
  await f.drain()
  assert.equal(stage,2)
})

for (const declared of [false,true]) test('a nested report cannot lose a PR when the parent omits it · declared='+declared,async t=>{
  let itemId='',outer='',inner='',checked=false
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) {
      const report={to:'coordinator',type:'worker_done',outcome:'succeeded'}
      if (turn.bot.name.includes('outer')) {
        if (!turn.threadId) {
          inner=id((await action(turn,'worker_start',{spec:'查变更',name:'inner'})).dispatchId)
          return '等待核对'
        }
        await action(turn,'send',{...report,body:'下级核实完毕'})
      } else {
        await action(turn,'send',{...report,...(declared
          ? {body:'查验结果',pullRequests:['example/demo#79']}
          : {body:'https://github.com/example/demo/pull/79 已通过'})})
      }
    } else if (!outer) {
      itemId=id((await item(turn,{action:'create',title:'跟踪版本'})).id)
      outer=id((await action(turn,'worker_start',{itemId,spec:'核对版本',name:'outer',allowChildren:true})).dispatchId)
    } else {
      const state=await action(turn,'run_check')
      assert.equal(state.readyToClose,false)
      const [hint]=rows(state.candidates)
      assert.equal(hint?.pr,'example/demo#79')
      assert.deepEqual(hint.origins,['nested'])
      assert.equal(hint.status,'unconfirmed')
      assert.equal(hint.itemId,itemId)
      assert.equal(hint.dispatchId,outer)
      assert.equal(hint.reportedHead,undefined)
      await assert.rejects(action(turn,'pr_decide',{itemId,pr:hint.pr,dispatchId:inner,purpose:'delivery',reason:'不可代领下级派发'}))
      await action(turn,'pr_decide',{itemId,pr:hint.pr,dispatchId:outer,purpose:'delivery',reason:'已核实为交付要求'})
      assert.equal(rows((await action(turn,'run_check')).pullRequests)[0]?.passed,false)
      checked=true
    }
    return '待复查'
  })
  await f.send('跟进这次交付')
  await f.drain()
  assert.equal(f.jobs().length,2)
  assert.ok(checked)
})

test('a typed declaration resolves the same qualified address without swallowing different objects',async t=>{
  let step=0,dispatchId=''
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) {
      await action(turn,'send',{to:'coordinator',type:'worker_done',body:'跟进 example/demo#79 和 example/doc#80',
        pullRequests:['Example/Demo#79'],outcome:'succeeded'})
    } else if (!step++) {
      dispatchId=id((await action(turn,'worker_start',{spec:'核查'})).dispatchId)
    } else {
      const state=await action(turn,'run_check')
      assert.deepEqual(rows(state.candidates).map(c=>c.pr).sort(),['example/demo#79','github:example/doc#80'])
      const report=await action(turn,'worker_read',{dispatchId})
      assert.deepEqual(report.declaredPullRequests,['example/demo#79'])
    }
    return '待核对'
  })
  await f.send('检查版本')
  await f.drain()
  assert.equal(step,2)
})
