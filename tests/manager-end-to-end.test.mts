import assert from 'node:assert/strict'
import test from 'node:test'
import { action, decide, done, id, invoke, managerFixture, names, rows, worker } from './fixtures/project-manager.mts'
import { connectGitHub, githubState, item } from './fixtures/manager-github.mts'
import { itemDelivery } from '../desktop/manager/delivery.mts'

const main='example/demo#79',other='example/demo#80'
const conclusion='批次 Q17 共 37 份。79 已合并，80 已通过检查。'

for (const group of [false,true]) test('handoff, approval, failure, correction, sibling PRs and original sign-off survive restart · '+group,async t=>{
  let lead=0,qa=0,attempts=0,phase=0
  let source='',recipient='',taskId='',first='',second='',goal=''
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) {
      await done(turn,++attempts===1?'缺少第二页':'核对共 37 份',attempts===1?'failed':'succeeded')
      return '原始数据只对接管方可见'
    }
    if (turn.bot.id===f.lead) {
      if (++lead===1) {
        source=id((await item(turn,{action:'create',title:'主事项',doneMeans:'核对公开交付摘要',
          commitments:[{criterion:'核对公开交付摘要',source:'manager',reviewer:'manager'}],status:'working'})).id)
        const team=rows((await invoke(turn,'bot_list')).bots)
        const owner=team.find(b=>b.id===f.qa)
        assert.ok(owner)
        const send={to:'bot:'+owner.id,type:'handoff',itemId:source,requireReport:true,
          subject:'交付 Q17',body:'核对导出并负责跟进两份 PR',acceptance:'给出 Q17 总数和两个 PR 状态',requestId:'transfer',
          commitments:[{criterion:'核实 Q17 数量',source:'report',reviewer:'manager'},
            {criterion:'主仓合并',source:'github',pr:main,stopAt:'merge',reviewer:'manager'},
            {criterion:'联动仓通过',source:'github',pr:other,stopAt:'delivery',reviewer:'manager'}]}
        const receipt=await action(turn,'send',send)
        assert.deepEqual(await action(turn,'send',send),receipt)
        goal=id(receipt.goalId)
        return '移交中'
      }
      assert.equal(phase,2)
      assert.ok(!names(turn).includes('orchestration_worker_start'))
      const check=await action(turn,'run_check')
      assert.equal(check.goalId,goal)
      assert.equal(check.goalComplete,false)
      const [handoff]=rows(check.handoffs)
      assert.equal(handoff?.conclusion,conclusion)
      assert.ok(!JSON.stringify(check).includes(recipient))
      assert.doesNotMatch(JSON.stringify(check),/仅对接管方|接管方私有|PRIVATE/)
      const record=await item(turn,{action:'get',itemId:source})
      await action(turn,'handoff_review',{itemId:source,version:record.version,reason:'已按交付要求核对数量和两个停止点'})
      const final=await action(turn,'run_check')
      assert.equal(final.goalComplete,true)
      assert.equal(final.complete,true)
      return conclusion+' 原负责人已验收。'
    }
    assert.equal(turn.bot.id,f.qa)
    const state=await action(turn,'run_check')
    assert.equal(state.goalId,goal)
    const record=rows(state.items)[0]!
    if (++qa===1) {
      recipient=id(record.itemId)
      assert.ok(names(turn).includes('orchestration_handoff_report'))
      await assert.rejects(action(turn,'handoff_report',{itemId:recipient,version:record.version,conclusion}))
      await assert.rejects(action(turn,'send',{to:'bot:Lead',type:'handoff',body:'不可回派'}))
      await action(turn,'run_create',{itemId:recipient,objective:'核实发版'})
      const step=await action(turn,'task_create',{spec:'核实样本',acceptance:'核实 Q17 数量',evidenceSource:'report'})
      taskId=id(step.taskId)
      const gate=await action(turn,'gate_create',{taskId,question:'是否允许核对本期只读样本',requiresUser:true})
      const allow=()=>action(turn,'gate_resolve',{gateId:gate.gateId,decision:'同意',allow:true,evidence:'样本已获授权'})
      await assert.rejects(decide(f.ws,turn,allow(),false))
      await assert.rejects(action(turn,'worker_start',{taskId}))
      await decide(f.ws,turn,allow(),true)
      first=id((await action(turn,'worker_start',{taskId})).dispatchId)
    } else if (qa===2) {
      assert.equal(state.workComplete,false)
      assert.equal((await action(turn,'worker_read',{dispatchId:first})).state,'failed')
      const retry={taskId,retryOf:first,changed:'第二页补齐',requestId:'retry'}
      const receipt=await action(turn,'worker_start',retry)
      second=id(receipt.dispatchId)
      assert.deepEqual(await action(turn,'worker_start',retry),receipt)
    } else if (qa===3) {
      await action(turn,'worker_read',{dispatchId:second})
      await action(turn,'task_review',{taskId,dispatchId:second,verdict:'accept',checks:[{criterion:1,evidenceIndex:1,quote:'line 27',reason:'已核对第 27 行'}],reason:'两页数据一致'})
      await invoke(turn,'automations_watch_pr',{pr:main,purpose:'merge',itemId:recipient})
      await invoke(turn,'automations_watch_pr',{pr:other,purpose:'delivery',itemId:recipient})
    } else if (phase===1) {
      assert.equal(state.readyToClose,false)
      assert.equal(rows(state.pullRequests).find(p=>p.pr===main)?.next,'await_merge')
      await assert.rejects(item(turn,{action:'update',itemId:recipient,version:record.version,status:'done',note:'提前完成'}))
    } else if (phase===2) {
      assert.equal(state.readyToClose,true)
      const close=await item(turn,{action:'update',itemId:recipient,version:record.version,status:'done',note:'接管方私有记录 PRIVATE'})
      assert.equal(itemDelivery(f.ws.db,source).readyToClose,false)
      const submit={itemId:recipient,version:close.version,conclusion,requestId:'result'}
      const receipt=await action(turn,'handoff_report',submit)
      assert.deepEqual(await action(turn,'handoff_report',submit),receipt)
      await assert.rejects(action(turn,'handoff_report',{...submit,requestId:'other',conclusion:'替换结论'}))
      assert.equal((await action(turn,'run_check')).localComplete,true)
    }
    return '错误地提前宣布完成 @Dev'
  },{serviceRequest:async(_url,init)=>{
    const {variables:{number}}=JSON.parse(String(init?.body))
    return githubState({number,ci:phase?'SUCCESS':'PENDING',state:phase===2&&number===79?'MERGED':'OPEN'})
  }})
  await f.ws.handle('botConfigure',{id:f.qa,proactiveDelegation:true})
  connectGitHub(f,f.qa)
  await f.send('请找合适的同事接管发版并在交付后做最后验收',group?f.group:f.home)
  await f.drain()
  assert.deepEqual([lead,qa,attempts],[1,3,2])
  for (phase=1;phase<=2;phase++) {
    await f.restart()
    f.ws.db.run('UPDATE orchestration_pr_watches SET nextCheck=0 WHERE event IS NULL')
    await f.ws.workers.checkPullRequests()
    await f.drain()
    await f.ws.workers.checkPullRequests()
    await f.drain()
    if (phase===1) assert.deepEqual([lead,qa],[1,4])
  }
  assert.deepEqual([lead,qa,attempts],[2,5,2])
  assert.deepEqual(f.jobs().map(j=>j.state),['failed','succeeded'])
  assert.deepEqual(f.ws.db.all('SELECT ref FROM bot_item_links WHERE itemId=? AND kind=\'dispatch\' ORDER BY rowid',recipient)
    .map(r=>r.ref),[f.ws.db.required('SELECT targetId FROM orchestration_messages WHERE type=\'handoff\'').targetId,first,second])
  assert.equal(itemDelivery(f.ws.db,source).complete,true)
  assert.ok(f.ws.snapshot().messages.some(m=>m.text.includes('原负责人已验收')))
  assert.ok(!f.ws.snapshot().messages.some(m=>m.text.includes('错误地提前宣布完成')))
  await f.restart()
  assert.equal(itemDelivery(f.ws.db,source).complete,true)
  f.ws.db.run("UPDATE bot_native_grants SET revision='retired' WHERE botId=?",f.qa)
  assert.equal(itemDelivery(f.ws.db,source).needsReview,true)
  const child=itemDelivery(f.ws.db,recipient)
  assert.equal(child.complete,false)
  assert.ok(child.pullRequests.every(pr=>pr.event==='revoked' && !pr.passed))
  assert.equal(f.ws.botProfiles.items.get(f.lead,source).delivery?.needsReview,true)
})

for (const expired of [false,true]) test('renewed PR observation hands back only to an authorized original owner · expired='+expired,async t=>{
  let lead=0,qa=0,phase=0,source='',target='',watch='',sibling=''
  const f=await managerFixture(t,async turn=>{
    if (turn.bot.id===f.lead) {
      if (++lead===1) {
        const offer=await action(turn,'send',{to:'bot:QA',type:'handoff',body:'盯到合并',
          acceptance:'确认 GitHub 合并',requireReport:true,
          commitments:[{criterion:'核实合并',source:'github',pr:main,stopAt:'merge',reviewer:'manager'}]})
        source=id(offer.itemId)
      } else {
        assert.equal(phase,3)
        const check=await action(turn,'run_check')
        assert.equal(rows(check.handoffs)[0]?.conclusion,'确认 79 已合并')
        const current=await item(turn,{action:'get',itemId:source})
        if (!expired) {
          assert.equal(turn.permission,'read-only')
          await action(turn,'handoff_review',{itemId:source,version:current.version,reason:'已收到合并结果'})
        } else {
          await item(turn,{action:'update',itemId:source,version:current.version,status:'done',note:'主人授权复核后验收'})
        }
        assert.equal((await action(turn,'run_check')).goalComplete,true)
        return '原负责人签收'
      }
    } else {
      assert.equal(turn.bot.id,f.qa)
      const check=await action(turn,'run_check')
      const local=rows(check.items)[0]!
      if (++qa===1) {
        target=id(local.itemId)
        watch=id((await invoke(turn,'automations_watch_pr',{pr:main,purpose:'merge',itemId:target})).watchId)
        sibling=id((await invoke(turn,'automations_watch_pr',{pr:other,purpose:'delivery',itemId:target})).watchId)
      } else if (phase===2) {
        assert.equal(local.itemId,target)
        assert.match(turn.managerInstructions ?? '',/"requireReport":true/)
        await invoke(turn,'automations_watch_resume',{watchId:watch})
        await invoke(turn,'automations_watch_resume',{watchId:sibling})
      } else {
        assert.equal(phase,3)
        assert.equal(check.readyToClose,true)
        const record=await item(turn,{action:'update',itemId:target,version:local.version,status:'done',note:'私有数据'})
        await action(turn,'handoff_report',{itemId:target,version:record.version,conclusion:'确认 79 已合并'})
      }
    }
    return '不能提前报喜'
  },{serviceRequest:async(_url,init)=>{
    const {variables:{number}}=JSON.parse(String(init?.body))
    return githubState({number,ci:phase===3?'SUCCESS':'PENDING',state:phase===3&&number===79?'MERGED':'OPEN'})
  }})
  await f.ws.handle('botConfigure',{id:f.qa,proactiveDelegation:true})
  connectGitHub(f,f.qa)
  await f.send('@Lead 跟进验收',f.group)
  await f.drain()
  const poll=async()=>{
    f.ws.db.run('UPDATE orchestration_pr_watches SET nextCheck=0 WHERE event IS NULL')
    await f.ws.workers.checkPullRequests()
    await f.drain()
  }
  phase=1
  f.ws.db.run("UPDATE bot_native_grants SET revision='changed' WHERE botId=?",f.qa)
  await poll()
  assert.equal(f.ws.botProfiles.items.get(f.qa,target).status,'needs_you')
  assert.deepEqual([lead,qa],[1,1])
  await f.restart()
  phase=2
  if (expired) f.ws.db.run("UPDATE collaboration_roots SET policy=json_set(policy,'$.manager.deadline',1)")
  await f.ws.handle('botItemComment',{id:f.qa,itemId:target,text:'我的授权已更新，请按原停止点继续跟两项，核实后将结论回报给原负责人'})
  await f.drain()
  assert.deepEqual([lead,qa],[1,2])
  await f.restart()
  phase=3
  await poll()
  await poll()
  if (expired) {
    assert.equal(lead,1)
    assert.equal(f.ws.botProfiles.items.get(f.lead,source).status,'needs_you')
    await f.ws.handle('botItemComment',{id:f.lead,itemId:source,text:'请按原要求核对交接结果并签收'})
    await f.drain()
  }
  assert.deepEqual([lead,qa],[2,3])
  assert.ok(itemDelivery(f.ws.db,source).complete)
  assert.ok(f.ws.snapshot().messages.some(m=>m.text.includes('原负责人签收')))
  assert.ok(!f.ws.snapshot().messages.some(m=>m.text.includes('不能提前报喜')))
  await f.restart()
  await poll()
  assert.equal(lead,2)
})

for (const forget of [false,true]) test('a missing delivery report asks exactly once without sharing private notes · forget='+forget,async t=>{
  let lead=0,qa=0,source='',recipient=''
  const f=await managerFixture(t,async turn=>{
    if (turn.bot.id===f.lead) {
      if (++lead===1) {
        source=id((await action(turn,'send',{type:'handoff',to:'bot:QA',subject:'结算',body:'复算并交还结果',
          acceptance:'可对外核实的数额',
            commitments:[{criterion:'可对外核实的数额',source:'manager',reviewer:'manager'}],requireReport:true})).itemId)
        return '移交中'
      }
      const check=await action(turn,'run_check')
      const [message]=rows(check.handoffs)
      assert.equal(message?.conclusion,forget?undefined:'总额 37 元')
      assert.doesNotMatch(JSON.stringify(check),/PRIVATE/)
      const original=await item(turn,{action:'get',itemId:source})
      const accept=action(turn,'handoff_review',{itemId:source,version:original.version,reason:'核对公开总额'})
      if (forget) await assert.rejects(accept)
      else await accept
      return '负责人结论已交付'
    }
    assert.equal(turn.bot.id,f.qa)
    const next=rows((await action(turn,'run_check')).items)[0]!
    if (++qa===1) {
      recipient=id(next.itemId)
      await item(turn,{action:'update',itemId:recipient,version:next.version,status:'done',note:'PRIVATE'})
    } else {
      assert.equal(next.itemId,recipient)
      assert.match(turn.prompt,/awaiting_report/)
      if (!forget) await action(turn,'handoff_report',{itemId:recipient,version:next.version,conclusion:'总额 37 元'})
    }
    return '草稿 PRIVATE @Dev'
  })
  await f.ws.handle('botConfigure',{id:f.qa,proactiveDelegation:true})
  await f.send('@Lead 请安排结算',f.group)
  await f.drain()
  assert.deepEqual([lead,qa],[2,2])
  assert.equal(f.ws.db.all("SELECT 1 FROM orchestration_followups WHERE kind='decision'").length,1)
  assert.equal(f.jobs().length,0)
  assert.equal(itemDelivery(f.ws.db,source).complete,!forget)
  assert.equal(f.ws.snapshot().messages.some(m=>m.text.includes('负责人结论已交付')),!forget)
  assert.ok(!f.ws.snapshot().messages.some(m=>m.text.includes('PRIVATE')))
  if (!forget) {
    const current=f.ws.botProfiles.items.get(f.qa,recipient)
    f.ws.botProfiles.items.update({botId:f.qa,itemId:recipient,actor:'user',version:current.version,status:'working',note:'重新核对'})
    assert.equal(itemDelivery(f.ws.db,source).complete,false)
    assert.equal(itemDelivery(f.ws.db,source).needsReview,true)
  }
})

test('a parent signature only covers the authenticated child version the parent actually accepted',async t=>{
  let lead=0,source='',recipient=''
  const f=await managerFixture(t,async turn=>{
    if (turn.bot.id===f.lead) {
      if (++lead===1) {
        source=id((await action(turn,'send',{type:'handoff',to:'bot:QA',body:'核对交付',acceptance:'核对归档',
          commitments:[{criterion:'核对归档',source:'manager',reviewer:'manager'}]})).itemId)
        return '交给验收人'
      }
      const current=await item(turn,{action:'get',itemId:source})
      await action(turn,'handoff_review',{itemId:source,version:current.version,reason:'已核对归档'})
      return '已核验'
    }
    const child=rows((await action(turn,'run_check')).items)[0]!
    recipient=id(child.itemId)
    const closed=child.status==='done'?child:
      await item(turn,{action:'update',itemId:recipient,status:'done',version:child.version,note:'已核验第一版'})
    await action(turn,'handoff_report',{itemId:recipient,version:closed.version,conclusion:'已核验版本 '+closed.version})
    return '已办理'
  })
  await f.ws.handle('botConfigure',{id:f.qa,proactiveDelegation:true})
  await f.send('@Lead 请找专员验收',f.group)
  await f.drain()
  const original=()=>itemDelivery(f.ws.db,source)
  const signature=original().evidenceVersion
  assert.equal(original().complete,true)
  const change=(botId:string,itemId:string,status:'working'|'done')=>f.ws.botProfiles.items.update({
    actor:'user',botId,itemId,version:f.ws.botProfiles.items.get(botId,itemId).version,status,note:'人工确认变更'})
  change(f.qa,recipient,'working')
  change(f.qa,recipient,'done')
  await f.restart()
  assert.equal(original().complete,false)
  assert.equal(original().needsReview,true)
  assert.notEqual(original().evidenceVersion,signature)
  assert.equal(f.ws.botProfiles.items.get(f.lead,source).delivery?.needsReview,true)
  change(f.lead,source,'working')
  assert.equal(original().readyToClose,false)
  await f.ws.handle('botItemComment',{id:f.qa,itemId:recipient,text:'按新版本补交验收结果'})
  await f.drain()
  assert.equal(original().complete,false)
  assert.equal(original().readyToClose,true)
  change(f.lead,source,'done')
  assert.equal(original().complete,true)
  f.ws.db.run("INSERT INTO accounts(id,provider,identity,info) VALUES('rebound','codex','other','{\"status\":\"ready\"}')")
  f.ws.db.run("UPDATE bots SET accountId='rebound' WHERE id=?",f.qa)
  assert.equal(original().complete,false)
  assert.equal(original().needsReview,true)
})

for (const group of [true,false]) test('late conclusion after a settled interruption requests a new sign-off exactly once · '+group,async t=>{
  let lead=0,qa=0,source='',target='',recovering=false
  const f=await managerFixture(t,async turn=>{
    if (turn.bot.id===f.lead) {
      if (++lead===1) {
        source=id((await action(turn,'send',{type:'handoff',to:'bot:QA',body:'核对并汇总',requireReport:true})).itemId)
        return '待核实'
      }
      const state=await action(turn,'run_check')
      const [summary]=rows(state.handoffs)
      if (!recovering) {
        assert.equal(summary?.conclusion,undefined)
        assert.equal(state.complete,false)
        return '原回合不得宣布结案'
      }
      assert.equal(summary?.conclusion,'已查核')
      const current=await item(turn,{action:'get',itemId:source})
      assert.equal(turn.permission,'read-only')
      assert.ok(!names(turn).includes('orchestration_worker_start'))
      await action(turn,'handoff_review',{itemId:source,version:current.version,reason:'已据公开结论签收'})
      assert.equal((await action(turn,'run_check')).goalComplete,true)
      return '重新签收成功'
    }
    const local=rows((await action(turn,'run_check')).items)[0]!
    if (++qa===1) {
      target=id(local.itemId)
      await item(turn,{action:'update',itemId:target,version:local.version,status:'done',note:'已核实'})
    } else if (recovering) {
      assert.equal(turn.bot.id,f.qa)
      assert.equal(turn.permission,'read-only')
      assert.equal(turn.ownServers?.length,0)
      assert.ok(!turn.itemTool?.companions?.length)
      assert.deepEqual(names(turn).sort(),['orchestration_handoff_report','orchestration_run_check'])
      await assert.rejects(item(turn,{action:'update',itemId:target,status:'working',version:local.version}))
      await action(turn,'handoff_report',{itemId:target,version:local.version,conclusion:'已查核'})
    } else if (qa>2) {
      assert.ok(!names(turn).includes('orchestration_handoff_report'))
      assert.ok(!names(turn).includes('orchestration_send'))
      assert.ok(!names(turn).includes('orchestration_worker_start'))
    }
    return '只保存私有结论'
  })
  await f.ws.handle('botConfigure',{id:f.qa,proactiveDelegation:true})
  await f.send('请找人接管',group?f.group:f.home)
  await f.drain()
  assert.deepEqual([lead,qa],[2,2])
  await f.restart()
  await f.ws.handle('botItemComment',{id:f.qa,itemId:target,text:'不要联系 @Lead，核对本事项'})
  await f.drain()
  assert.equal(f.ws.db.get('SELECT 1 FROM orchestration_handoff_reports'),undefined)
  recovering=true
  await f.ws.handle('botItemComment',{id:f.qa,itemId:target,text:'请把可共享的结论提交给最初的负责人'})
  await f.drain()
  assert.deepEqual([lead,qa],[3,4])
  assert.equal(f.ws.botProfiles.items.get(f.lead,source).status,'done')
  assert.equal(itemDelivery(f.ws.db,source).complete,true)
  await f.restart()
  await f.drain()
  assert.deepEqual([lead,qa],[3,4])
  assert.ok(f.ws.snapshot().messages.some(m=>m.text.includes('重新签收成功')))
  assert.ok(!f.ws.snapshot().messages.some(m=>m.text.includes('原回合不得宣布结案')))
})

test('explicit handoff criteria follow only the assignee while local and private criteria remain separate',async t=>{
  let lead=0,qa=0,source='',target='',phase=0
  const shared=[{source:'github',criterion:'主仓发布完成',pr:main,stopAt:'merge',reviewer:'manager'},
    {source:'github',criterion:'文档检查通过',pr:other,stopAt:'delivery',reviewer:'manager'}]
  const local={source:'manager',criterion:'按原负责人私有清单签收',reviewer:'manager'}
  const f=await managerFixture(t,async turn=>{
    if (turn.bot.id===f.lead) {
      if (++lead===1) {
        source=id((await item(turn,{action:'create',title:'验收交接结果',commitments:[local],status:'working'})).id)
        const transfer={type:'handoff',to:'bot:QA',itemId:source,body:'跟进发布',commitments:shared,requestId:'terms'}
        for (const args of [{...transfer,requireReport:false},{...transfer,type:'question'},
          {...transfer,commitments:[{...shared[0],stopAt:undefined}]}]) await assert.rejects(action(turn,'send',args))
        assert.equal(f.ws.db.all('SELECT 1 FROM orchestration_messages').length,0)
        const sent=await action(turn,'send',transfer)
        assert.deepEqual(await action(turn,'send',transfer),sent)
        return '已安排验收'
      }
      const state=await action(turn,'run_check')
      const [result]=rows(state.handoffs)
      assert.equal(result?.conclusion,conclusion)
      assert.equal(result?.requireReport,true)
      assert.deepEqual(result?.commitments,shared)
      assert.deepEqual(rows(state.candidates).map(c=>[c.pr,c.status]),[[main,'delegated'],[other,'delegated']])
      assert.deepEqual(state.pullRequests,[])
      assert.equal(state.readyToClose,true)
      assert.doesNotMatch(JSON.stringify(state),/接管人私有/)
      const current=await item(turn,{action:'get',itemId:source})
      assert.deepEqual(current.commitments,[local])
      await action(turn,'handoff_review',{itemId:source,version:current.version,reason:'两个外部停止点都已达到'})
      return '归档完成'
    }
    const check=await action(turn,'run_check')
    const row=rows(check.items)[0]!
    const current=await item(turn,{action:'get',itemId:row.itemId})
    assert.doesNotMatch(JSON.stringify(current),/原负责人私有/)
    assert.match(turn.managerInstructions ?? '',/"requireReport":true/)
    if (++qa===1) {
      target=id(current.id)
      assert.deepEqual(current.commitments,shared)
      assert.equal(check.readyToClose,false)
      await item(turn,{action:'update',itemId:target,version:current.version,
        commitments:[{criterion:'接管人私有条件',source:'manager',reviewer:'manager'}]})
      await invoke(turn,'automations_watch_pr',{itemId:target,pr:main})
      await invoke(turn,'automations_watch_pr',{itemId:target,pr:other})
    } else if (phase===1) {
      assert.equal(check.readyToClose,false)
      assert.equal(rows(check.pullRequests).find(p=>p.pr===main)?.next,'await_merge')
    } else {
      assert.equal(check.readyToClose,true)
      const final=await item(turn,{action:'update',itemId:target,version:current.version,status:'done',note:'已核实'})
      await action(turn,'handoff_report',{itemId:target,version:final.version,conclusion})
    }
    return '处理中'
  },{serviceRequest:async(_url,init)=>{
    const {variables:{number}}=JSON.parse(String(init?.body))
    return githubState({number,ci:phase?'SUCCESS':'PENDING',state:phase===2&&number===79?'MERGED':'OPEN'})
  }})
  await f.ws.handle('botConfigure',{id:f.qa,proactiveDelegation:true})
  connectGitHub(f,f.qa)
  await f.send('@Lead 移交发版交付，https://github.com/example/demo/pull/79 要等合并，'+
    'https://github.com/example/demo/pull/80 可合并即可。你负责最终验收',f.group)
  await f.drain()
  for (phase=1;phase<=2;phase++) {
    await f.restart()
    f.ws.db.run('UPDATE orchestration_pr_watches SET nextCheck=0 WHERE event IS NULL')
    await f.ws.workers.checkPullRequests()
    await f.drain()
  }
  assert.deepEqual([lead,qa],[2,3])
  assert.equal(itemDelivery(f.ws.db,source).complete,true)
})

test('finishing an earlier handoff from a new owner comment cannot publish an overall success',async t=>{
  let owner=0,target='',lead=0,source=''
  const f=await managerFixture(t,async turn=>{
    if (turn.bot.id===f.lead) {
      if (++lead===1) {
        source=id((await item(turn,{action:'create',title:'主交付',status:'working'})).id)
        await item(turn,{action:'link',itemId:source,refs:[main],purpose:'merge'})
        await action(turn,'send',{type:'handoff',to:'bot:QA',itemId:source,body:'核实归档'})
      }
      return '等待验收'
    }
    if (turn.bot.id===f.dev) return '第二次错误接力'
    const [row]=rows((await action(turn,'run_check')).items)
    if (++owner===1) {
      target=id(row?.itemId)
      return '待核验'
    }
    assert.equal(row?.itemId,target)
    const closed=await item(turn,{action:'update',itemId:target,version:row?.version,status:'done',note:'归档已查完'})
    await action(turn,'handoff_report',{itemId:target,version:closed.version,conclusion:'已查完归档'})
    const current=await action(turn,'run_check')
    assert.equal(current.localComplete,true)
    assert.equal(current.goalComplete,false)
    return '本项目已全部交付 @Dev'
  })
  await f.ws.handle('botConfigure',{id:f.qa,proactiveDelegation:true})
  await f.send('@Lead 请移交归档',f.group)
  await f.drain()
  await f.restart()
  await f.ws.handle('botItemComment',{id:f.qa,itemId:target,text:'请办完归档验收'})
  await f.drain()
  assert.equal(itemDelivery(f.ws.db,source).complete,false)
  assert.ok(!f.ws.snapshot().messages.some(m=>m.text.includes('本项目已全部交付')))
  assert.ok(!f.turns.some(turn=>turn.bot.id===f.dev))
  assert.equal(f.ws.botProfiles.items.get(f.lead,source).status,'needs_you')
  assert.deepEqual([lead,owner],[2,2])
})

test('reports and upstream sign-off remain visible in item details and scoped activity after restart',async t=>{
  let qa=0,lead=0,source='',target='',inspecting=false
  const f=await managerFixture(t,async turn=>{
    if (inspecting) {
      const isLead=turn.bot.id===f.lead
      const expected=isLead?source:target
      const info=rows((await invoke(turn,'bot_work_list',{active:true})).items).find(row=>row.itemId===expected)
      assert.ok(info)
      assert.equal(info.goalComplete,false)
      assert.equal(info.complete,false)
      assert.equal(info.localComplete,!isLead)
      assert.equal(!!info.reportDue,!isLead)
      assert.doesNotMatch(turn.managerInstructions ?? '',/仅接管人可见/)
      assert.equal(names(turn).includes('orchestration_handoff_report'),!isLead)
      const state=await action(turn,'run_check')
      assert.equal(state.complete,false)
      const [record]=rows(state.items)
      assert.equal(record?.itemId,expected)
      assert.equal(record.complete,false)
      assert.equal(record.localComplete,!isLead)
      if (!isLead) await assert.rejects(action(turn,'handoff_report',{
        itemId:expected,version:record?.version,conclusion:'未经明确选择的旧工作'}),/权限/)
      return '请在对应事项下确认下一步'
    }
    if (turn.bot.id===f.lead) {
      if (++lead===1) source=id((await action(turn,'send',{type:'handoff',to:'bot:QA',body:'核实',requireReport:true})).itemId)
      return '等待接管'
    }
    const record=rows((await action(turn,'run_check')).items)[0]!
    if (++qa===1) {
      target=id(record.itemId)
      await item(turn,{action:'update',itemId:target,version:record.version,status:'done',note:'仅接管人可见'})
    }
    return '仍未回报'
  })
  await f.ws.handle('botConfigure',{id:f.qa,proactiveDelegation:true})
  await f.send('@Lead 请移交核对',f.group)
  await f.drain()
  await f.restart()
  const current=f.ws.botProfiles.items.get(f.qa,target).delivery
  assert.equal(current?.complete,false)
  assert.equal(current?.localComplete,true)
  assert.equal(current?.goalComplete,false)
  assert.equal(current?.reportDue,true)
  assert.equal(f.ws.botProfiles.items.get(f.lead,source).delivery?.goalComplete,false)
  inspecting=true
  for (const name of ['QA','Lead']) {
    await f.send('@'+name+' 检查待办',f.group)
    await f.drain()
  }
})
