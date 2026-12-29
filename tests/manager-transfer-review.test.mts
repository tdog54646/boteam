import assert from 'node:assert/strict'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assigned, reportDelivery } from './fixtures/handoff.mts'
import test from 'node:test'
import { action, decide, done, id, invoke, managerFixture, names, rows, worker } from './fixtures/project-manager.mts'
import { connectGitHub, githubState, item } from './fixtures/manager-github.mts'

for (const group of [false,true]) test('a bare handoff always owns a goal and requires an explicit hand-back · group='+group,async t=>{
  let sent=false,received=false,returned=false
  const f=await managerFixture(t,async turn=>{
    if (turn.bot.id===f.lead && !sent) {
      sent=true
      const args={type:'handoff',to:'bot:QA',body:'请接管导出交付，完成之后回报',requireReport:false,requestId:'take'}
      const receipt=await action(turn,'send',args)
      id(receipt.itemId)
      id(receipt.goalId)
      assert.deepEqual(await action(turn,'send',args),receipt)
    } else if (turn.bot.id===f.qa) {
      received=true
      assert.ok(names(turn).includes('orchestration_handoff_report'))
    } else {
      returned=true
      const check=await action(turn,'run_check')
      assert.equal(check.goalComplete,false)
      assert.equal(rows(check.items).length,1)
    }
    return '未提交回执却声称全部完成'
  })
  await f.send('由 QA 接手交付',group?f.group:f.home)
  await f.drain()
  assert.ok(sent && received && returned)
  assert.equal(f.ws.db.all('SELECT * FROM orchestration_handoffs WHERE requireReport=1').length,1)
  assert.equal(f.ws.db.all("SELECT * FROM bot_items WHERE status='working'").length,2)
  assert.ok(!f.ws.snapshot().messages.some(m=>m.text.includes('却声称全部完成')))
})

test('a successful run cannot claim completion before the originating manager signs the goal',async t=>{
  let source='',child='',runId='',verified=false
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) { await done(turn); return '' }
    if (!source) {
      source=id((await action(turn,'send',{type:'handoff',to:'bot:QA',body:'复核样本',requireReport:true})).itemId)
    } else if (!runId) {
      child=id(rows((await action(turn,'run_check')).items)[0]?.itemId)
      runId=id((await action(turn,'worker_start',{spec:'检查样本',itemId:child})).runId)
    } else if (turn.bot.id===f.qa) {
      const current=await item(turn,{action:'get',itemId:child})
      const closed=await item(turn,{action:'update',itemId:child,version:current.version,status:'done',note:'样本确认'})
      await action(turn,'handoff_report',{itemId:child,version:closed.version,conclusion:'样本正确'})
      const local=await action(turn,'run_check',{runId})
      assert.equal(local.localComplete,true)
      assert.equal(local.goalComplete,false)
      assert.equal(local.complete,false)
      for (const view of [rows(local.items)[0],f.ws.botProfiles.items.get(f.qa,child).delivery]) {
        assert.equal(view?.complete,false)
        assert.equal(view.localComplete,true)
        assert.equal(view.goalComplete,false)
      }
    } else {
      const current=await item(turn,{action:'get',itemId:source})
      await action(turn,'handoff_review',{itemId:source,version:current.version,reason:'样本验证符合目标'})
      assert.equal((await action(turn,'run_check')).complete,true)
      for (const view of [f.ws.botProfiles.items.get(f.qa,child).delivery,f.ws.botProfiles.items.get(f.lead,source).delivery]) {
        assert.equal(view?.complete,true)
        assert.equal(view.localComplete,true)
        assert.equal(view.goalComplete,true)
      }
      verified=true
    }
    return '本次进展'
  })
  await f.send()
  await f.drain()
  assert.ok(verified)
})

for (const hops of [1,2]) for (const change of ['red','network','head','review','during']) {
  test('final signature rechecks each private downstream PR and fails closed · '+hops+' hops '+change,async t=>{
    let source='',child='',middle='',ready=false,changed=false,checked=false
    const f=await managerFixture(t,async turn=>{
      if (turn.bot.id===f.lead && !source) {
        source=id((await action(turn,'send',{to:'bot:QA',type:'handoff',body:'核对交付',requireReport:true})).itemId)
      } else if (turn.bot.id===f.lead) {
        const current=await item(turn,{action:'get',itemId:source})
        const approve={itemId:source,version:current.version,reason:'确认接管工作'}
        assert.equal((await action(turn,'run_check')).readyToClose,true)
        changed=true
        await assert.rejects(action(turn,'handoff_review',approve),/接管|下游|交付/)
        assert.equal(f.ws.botProfiles.items.get(f.lead,source).status,'working')
        const bad=await action(turn,'run_check')
        assert.equal(bad.complete,false)
        assert.equal(bad.readyToClose,false)
        assert.ok(!JSON.stringify(bad).includes('example/demo'))
        assert.ok(!JSON.stringify(bad).includes('PRIVATE_CHILD'))
        if (change!=='during') {
          changed=false
          assert.equal((await action(turn,'run_check')).readyToClose,true)
          await action(turn,'handoff_review',approve)
          assert.equal((await action(turn,'run_check')).goalComplete,true)
        }
        checked=true
      } else if (hops===2 && turn.bot.id===f.qa) {
        if (!middle) {
          middle=id((await action(turn,'send',{type:'handoff',to:'bot:Dev',body:'请核实'})).itemId)
        } else {
          const current=await item(turn,{action:'get',itemId:middle})
          const signed=await action(turn,'handoff_review',{itemId:middle,version:current.version,reason:'已复核'})
          await action(turn,'handoff_report',{itemId:middle,version:signed.version,conclusion:'中间环节已确认'})
        }
      } else if (!child) {
        child=id(rows((await action(turn,'run_check')).items)[0]?.itemId)
        await invoke(turn,'automations_watch_pr',{pr:'example/demo#79',itemId:child,purpose:'delivery'})
      } else {
        const current=await item(turn,{action:'get',itemId:child})
        const closed=await item(turn,{action:'update',itemId:child,version:current.version,status:'done',note:'PRIVATE_CHILD'})
        await action(turn,'handoff_report',{itemId:child,version:closed.version,conclusion:'达到可合并条件'})
      }
      return '收到'
    },{serviceRequest:async()=>{
      if (changed && change==='network') throw new Error('PRIVATE_CHILD')
      if (changed && change==='during')
        f.ws.db.run("UPDATE bot_native_grants SET revision='different' WHERE botId=?",hops===1?f.qa:f.dev)
      return githubState({ci:!ready?'PENDING':changed && change==='red'?'FAILURE':'SUCCESS',
        head:changed && change==='head'?'b'.repeat(40):undefined,unresolved:changed && change==='review'?1:0})
    }})
    connectGitHub(f,hops===1?f.qa:f.dev)
    await f.send('核实交付')
    await f.drain()
    await f.restart()
    ready=true
    f.ws.db.run('UPDATE orchestration_pr_watches SET nextCheck=0')
    await f.ws.workers.checkPullRequests()
    await f.drain()
    assert.ok(checked)
    assert.ok(!f.ws.snapshot().messages.filter(m=>m.chatId===f.home).some(m=>m.text.includes('PRIVATE_CHILD')))
  })
}

for (const group of [false,true]) test('final signature re-reads a private artifact after the recipient reports · group='+group,async t=>{
  const cwd=await realpath(await mkdtemp(join(tmpdir(),'boteam-transfer-')))
  t.after(()=>rm(cwd,{recursive:true,force:true}))
  const file=join(cwd,'PRIVATE_CHILD.txt')
  let taskId='',dispatchId='',source='',checked=false
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) {
      await writeFile(file,'verified contents')
      await done(turn,'PRIVATE_CHILD')
    } else if (turn.bot.id===f.lead) {
      if (!source) {
        source=id((await action(turn,'send',{to:'bot:QA',type:'handoff',body:'编辑交付文件并核实'})).itemId)
      } else {
        const [record]=rows((await action(turn,'run_check')).items)
        assert.equal(record?.readyToClose,true)
        const sign={itemId:source,version:record.version,reason:'已核实文件版本'}
        await writeFile(file,'changed after submission')
        await assert.rejects(action(turn,'handoff_review',sign),/交付|接管|下游/)
        const stale=await action(turn,'run_check')
        assert.equal(stale.readyToClose,false)
        assert.ok(!JSON.stringify(stale).includes('PRIVATE_CHILD'))
        assert.equal(f.ws.botProfiles.items.get(f.lead,source).status,'working')
        await writeFile(file,'verified contents')
        assert.equal((await action(turn,'run_check')).readyToClose,true)
        await action(turn,'handoff_review',sign)
        assert.equal((await action(turn,'run_check')).complete,true)
        checked=true
      }
    } else if (!taskId) {
      const itemId=await assigned(turn)
      const start=await decide(f.ws,turn,action(turn,'worker_start',{
        itemId,spec:'编辑文件',mode:'implement',acceptance:'核对交付文件',evidenceSource:'artifact',
      }),true)
      taskId=id(start.taskId)
      dispatchId=id(start.dispatchId)
    } else {
      const version=id((await action(turn,'worker_show',{dispatchId})).version)
      await action(turn,'worker_read',{dispatchId})
      await action(turn,'task_review',{taskId,dispatchId,verdict:'accept',version,reason:'逐项比对了本地文件'})
      await reportDelivery(turn,'内容已核实')
    }
    return '已处理'
  },{cwd})
  await f.send('请核对交付文件',group?f.group:f.home)
  await f.drain()
  assert.ok(checked)
})

for (const change of ['conclusion','disabled']) test('sign-off and item details reject a changed downstream '+change,async t=>{
  let source='',inspected=false
  const f=await managerFixture(t,async turn=>{
    if (turn.bot.id===f.qa) {
      await reportDelivery(turn,'已核实两页归档')
    } else if (!source) {
      source=id((await action(turn,'send',{to:'bot:QA',type:'handoff',body:'核对两页归档'})).itemId)
    } else {
      const ready=await action(turn,'run_check')
      assert.equal(ready.readyToClose,true)
      const sign={itemId:source,version:rows(ready.items)[0]!.version,reason:'已核对归档'}
      if (change==='conclusion') f.ws.db.run("UPDATE orchestration_handoff_reports SET conclusion='已替换的结果'")
      else await f.ws.handle('botConfigure',{id:f.qa,proactiveDelegation:false})
      await assert.rejects(action(turn,'handoff_review',sign),/交付|接管|权限/)
      const blocked=await action(turn,'run_check')
      assert.equal(blocked.readyToClose,false)
      assert.equal(rows(blocked.items)[0]?.readyToClose,false)
      assert.ok(!JSON.stringify(blocked).includes('已替换的结果'))
      const current=await item(turn,{action:'get',itemId:source})
      assert.equal(current.status,'working')
      assert.equal(f.ws.botProfiles.items.get(f.lead,source).delivery?.readyToClose,false)
      if (change==='conclusion') f.ws.db.run("UPDATE orchestration_handoff_reports SET conclusion='已核实两页归档'")
      else await f.ws.handle('botConfigure',{id:f.qa,proactiveDelegation:true})
      assert.equal((await action(turn,'run_check')).readyToClose,true)
      await action(turn,'handoff_review',sign)
      inspected=true
    }
    return '收到'
  })
  await f.send('核对两页归档')
  await f.drain()
  assert.ok(inspected)
})

test('upgrade preserves prior reviews and signs existing receipts once without reviving stale evidence',async t=>{
  let source='',child='',job='',stage=0
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) {
      await action(turn,'send',{type:'worker_done',to:'coordinator',body:'核对原始归档',outcome:'succeeded',
        verification:'passed',evidence:['附录 2：42 份，见原始记录']})
    } else if (turn.bot.id===f.qa) {
      if (!child) {
        child=await assigned(turn)
        job=id((await action(turn,'worker_start',{itemId:child,spec:'查记录',evidenceSource:'report'})).dispatchId)
      } else {
        const report=await action(turn,'worker_read',{dispatchId:job})
        await action(turn,'task_review',{taskId:report.taskId,dispatchId:job,verdict:'accept',reason:'有原件',
          checks:[{criterion:1,evidenceIndex:1,quote:'42 份',reason:'核对原有记录'}]})
        await reportDelivery(turn,'归档为 42 份')
      }
    } else if (!source) {
      source=id((await action(turn,'send',{type:'handoff',to:'bot:QA',body:'复核历史归档'})).itemId)
    } else if (!stage++) {
      const current=await item(turn,{action:'get',itemId:source})
      await action(turn,'handoff_review',{itemId:source,version:current.version,reason:'核对完毕'})
    } else {
      await item(turn,{action:'get',itemId:source})
      assert.equal((await action(turn,'run_check')).complete,stage===2)
    }
    return '归档跟进'
  })
  await f.send('请 QA 复核归档')
  await f.drain()
  assert.equal(stage,1)
  // Recreate the previous additive schema in the disposable workspace.
  f.ws.db.db.exec(`ALTER TABLE orchestration_handoff_reports DROP COLUMN seal;
    ALTER TABLE orchestration_pr_decisions DROP COLUMN resolvedPr;
    ALTER TABLE orchestration_evidence DROP COLUMN standard;
    UPDATE orchestration_evidence SET checks=NULL;
    DROP TABLE orchestration_continuity;`)
  await f.restart()
  assert.ok(f.ws.db.all('PRAGMA table_info(orchestration_pr_decisions)').some(r=>r.name==='resolvedPr'))
  assert.equal(f.ws.db.required('SELECT standard FROM orchestration_evidence WHERE dispatchId=?',job).standard,1)
  const original=id(f.ws.db.required('SELECT seal FROM orchestration_handoff_reports').seal)
  await f.send('复核旧事项')
  await f.drain()
  f.ws.db.run("UPDATE orchestration_handoff_reports SET conclusion='数据变更'")
  await f.restart()
  assert.equal(f.ws.db.required('SELECT seal FROM orchestration_handoff_reports').seal,original)
  await f.send('再复核旧事项')
  await f.drain()
  assert.equal(stage,3)
})

for (const which of ['older item','same number','unshared address','other owner condition'] as const)
  test('a receipt cannot consume an independent PR mention · '+which,async t=>{
    const main='example/demo#79',other='example/docs#79'
    const old=which==='older item',ambiguous=which==='same number'
    const described=ambiguous?'PR #79':which==='unshared address'?other:main
    let source='',sent=false,checked=false
    const f=await managerFixture(t,async turn=>{
      if (turn.bot.id===f.qa) return '仍在核验'
      if (!source) {
        const terms=[{criterion:'核对回执',source:'manager',reviewer:'manager'}]
        if (which==='other owner condition') terms.push({criterion:'独立核实',source:'report',reviewer:'manager'})
        source=id((await item(turn,{action:'create',title:'核对报告',status:'working',doneMeans:'核对 '+described,
          commitments:terms})).id)
        if (old) return '已登记'
      }
      if (!sent) {
        if (old) await action(turn,'request_scope',{relation:'continue',itemId:source})
        const commitments=(ambiguous?[main,other]:[main]).map(pr=>({
          criterion:'跟进 '+pr,source:'github',pr,stopAt:'delivery',reviewer:'manager'}))
        await action(turn,'send',{type:'handoff',to:'bot:QA',body:'核对可合并状态',itemId:source,commitments})
        sent=true
      } else {
        const check=await action(turn,'run_check')
        assert.equal(check.readyToClose,false)
        const [candidate]=rows(check.candidates).filter(c=>Array.isArray(c.origins) && c.origins.includes('criterion'))
        assert.equal(candidate?.status,'unconfirmed')
        assert.equal(candidate?.resolvedPr,undefined)
        assert.ok(rows(check.pullRequests).some(p=>p.pr===candidate?.pr && !p.passed))
        if (ambiguous) assert.equal(rows(check.candidates).filter(c=>c.status==='delegated').length,2)
        checked=true
      }
      return '等待交付'
    })
    await f.send('请核实 '+main+(ambiguous?' 和 '+other:''))
    await f.drain()
    if (old) {
      await f.restart()
      await f.send('请移交刚才登记的核对任务')
      await f.drain()
    }
    assert.ok(checked)
  })

test('delegating a mergeable check cannot retire the sender’s existing merge obligation for the same PR',async t=>{
  const pr='example/demo#79'
  const terms='本人要确认 '+pr+' 已合并'
  let origin='',child='',ready=false,checked=false
  const f=await managerFixture(t,async turn=>{
    if (!origin) {
      origin=id((await item(turn,{action:'create',title:'合并',status:'working',doneMeans:terms,
        commitments:[{criterion:terms,source:'github',pr,stopAt:'merge',reviewer:'manager'}]})).id)
      const receipt=await action(turn,'send',{to:'bot:QA',type:'handoff',body:'仅核实是否可合并',itemId:origin,
        acceptance:'核实 '+pr+' 可合并',commitments:[{criterion:'检查通过',source:'github',pr,stopAt:'delivery',reviewer:'manager'}]})
      assert.equal(receipt.itemId,origin)
    } else if (turn.bot.id===f.qa) {
      if (!child) {
        child=await assigned(turn)
        await invoke(turn,'automations_watch_pr',{pr,itemId:child,purpose:'delivery'})
      } else await reportDelivery(turn,'已核实可合并')
    } else {
      const current=await item(turn,{action:'get',itemId:origin})
      assert.equal(current.doneMeans,terms)
      const check=await action(turn,'run_check')
      assert.equal(rows(check.handoffs)[0]?.conclusion,'已核实可合并')
      assert.deepEqual(rows(check.pullRequests).map(p=>[p.pr,p.purpose,p.passed]),[[pr,'merge',false]])
      assert.equal(check.complete,false)
      await assert.rejects(action(turn,'handoff_review',{itemId:origin,version:current.version,reason:'仍未合并'}))
      checked=true
    }
    return '等待合并'
  },{serviceRequest:async()=>githubState({ci:ready?'SUCCESS':'PENDING'})})
  connectGitHub(f,f.qa)
  await f.send('处理 '+pr)
  await f.drain()
  await f.restart()
  ready=true
  f.ws.db.run('UPDATE orchestration_pr_watches SET nextCheck=0')
  await f.ws.workers.checkPullRequests()
  await f.drain()
  assert.ok(checked)
  assert.equal(f.ws.botProfiles.items.get(f.lead,origin).status,'working')
})
