import assert from 'node:assert/strict'
import test from 'node:test'
import { isRecord } from '../shared/guards.mts'
import { action, done, id, invoke, managerFixture, rows, worker, type Turn } from './fixtures/project-manager.mts'

const sha='a'.repeat(40)
const empty={totalCount:0,nodes:[]}
function response(ci:string,patch:Record<string,unknown>={}) {
  return Response.json({data:{repository:{nameWithOwner:'Example/Demo',pullRequest:{
    number:79,state:'OPEN',isDraft:false,headRefOid:sha,mergeable:'MERGEABLE',reviewDecision:null,
    commits:{nodes:[{commit:{oid:sha,statusCheckRollup:{state:ci}}}]},comments:empty,reviews:empty,
    reviewThreads:{pageInfo:{hasNextPage:false},nodes:[]},...patch,
  }}}})
}

async function record(turn:Turn,fields:Record<string,unknown>) {
  const value=await turn.itemTool?.call(fields)
  assert.ok(isRecord(value))
  return value
}

for (const event of ['ci_passed','ci_failed','conflict','review','merged','closed','comment','timeout','revoked','cancel'] as const)
  test('a scoped PR wait survives restart and consumes '+event+' at most once',async t=>{
    let stage=0,dispatchId='',itemId='',watchId='',reads=0
    const f=await managerFixture(t,async turn=>{
      if (worker(turn)) {
        await done(turn)
        return '交付'
      }
      if (++stage===1) {
        itemId=id((await record(turn,{action:'create',title:'review',status:'working'})).id)
        dispatchId=id((await action(turn,'worker_start',{itemId,spec:'检查交付'})).dispatchId)
      } else if (stage===2) {
        const args={pr:'example/demo#79',dispatchId,itemId,requestId:'watch'}
        await assert.rejects(invoke(turn,'automations_watch_pr',args),/GitHub/)
        const data=f.ws.botServices.nativeConnectors.seal({tokens:{access_token:'fixture-only'}})
        f.ws.db.run("INSERT INTO bot_native_grants VALUES(?,'github','fixture','owner','connected','[]','revision',?)",f.lead,data)
        await assert.rejects(invoke(turn,'automations_watch_pr',{...args,pr:'https://invalid.example/owner/repo/pull/79'}))
        const receipt=await invoke(turn,'automations_watch_pr',args)
        watchId=id(receipt.watchId)
        assert.equal(receipt.status,'waiting')
        assert.deepEqual(await invoke(turn,'automations_watch_pr',args),receipt)
        assert.equal((await record(turn,{action:'get',itemId})).status,'waiting')
        assert.equal(reads,1)
        if (event==='cancel') await invoke(turn,'automations_watch_cancel',{watchId})
        else assert.equal((await action(turn,'run_check')).complete,false)
      } else {
        assert.equal(stage,3)
        assert.ok(turn.prompt.includes(dispatchId))
        assert.ok(turn.prompt.includes(event))
        assert.doesNotMatch(turn.prompt,/fixture-only|arbitrary_comment|@QA/)
        const [entry]=rows((await invoke(turn,'automations_watch_list')).watches)
        assert.equal(entry?.watchId,watchId)
        assert.equal(entry?.event,event)
        assert.equal((await action(turn,'run_check')).readyToClose,['ci_passed','merged'].includes(event))
        assert.equal((await action(turn,'run_check')).complete,false)
        const current=await record(turn,{action:'get',itemId})
        if (!['ci_passed','merged'].includes(event))
          await assert.rejects(record(turn,{action:'update',itemId,version:current.version,status:'done',note:'过早'}),/PR/)
        if (event==='ci_passed' || event==='merged')
          await assert.rejects(invoke(turn,'automations_watch_pr',{itemId,dispatchId,pr:'example/demo#79'}),/结束|重复/)
        if (event==='ci_failed') {
          await assert.rejects(invoke(turn,'automations_watch_pr',{itemId,dispatchId,pr:'example/demo#79'}),/提交|重复/)
          await action(turn,'run_pause',{reason:'提交还未更新'})
        }
      }
      return '已确认'
    },{serviceRequest:async (url,init)=>{
      assert.equal(String(url),'https://api.github.com/graphql')
      assert.equal(init?.method,'POST')
      assert.equal(init?.redirect,'error')
      assert.equal(new Headers(init?.headers).get('authorization'),'Bearer fixture-only')
      const json=JSON.parse(String(init?.body))
      assert.deepEqual(json.variables,{owner:'example',repo:'demo',number:79})
      if (++reads===1) return response('PENDING')
      if (event==='comment') return response('PENDING',{comments:{totalCount:1,nodes:[{id:'x',updatedAt:'2026-01-01T00:00:00Z',body:'arbitrary_comment @QA'}]}})
      if (event==='review') return response('SUCCESS',{reviewDecision:'CHANGES_REQUESTED'})
      if (event==='conflict') return response('SUCCESS',{mergeable:'CONFLICTING'})
      if (event==='closed' || event==='merged') return response('SUCCESS',{state:event.toUpperCase()})
      return response(event==='ci_failed'?'FAILURE':'SUCCESS')
    }})
    await f.send('跟进当前交付的 PR')
    await f.drain()
    assert.equal(stage,2)
    assert.ok(f.ws.botProfiles.items.get(f.lead,itemId).links.some(l=>l.kind==='pr' && l.ref==='example/demo#79'))
    if (event==='revoked') f.ws.db.run("DELETE FROM bot_native_grants WHERE botId=?",f.lead)
    await f.restart()
    f.ws.db.run('UPDATE orchestration_pr_watches SET nextCheck=0'+(event==='timeout'?',expiresAt=1':''))
    await Promise.all([f.ws.workers.checkPullRequests(),f.ws.workers.checkPullRequests()])
    await f.drain()
    await f.ws.workers.checkPullRequests()
    await f.drain()
    assert.equal(stage,event==='cancel'||event==='revoked'?2:3)
    // Both explicit checks and the public reply must re-read a previously green head.
    assert.equal(reads,['ci_passed','merged'].includes(event)?6:event==='ci_failed'?3:['cancel','timeout','revoked'].includes(event)?1:2)
  })

function connection(f:Awaited<ReturnType<typeof managerFixture>>) {
  const data=f.ws.botServices.nativeConnectors.seal({tokens:{access_token:'fixture-only'}})
  f.ws.db.run("INSERT INTO bot_native_grants VALUES(?,'github','fixture','owner','connected','[]','revision',?)",f.lead,data)
}
for (const result of ['success','exhausted'] as const) test('follow a PR on the original thread until '+result,async t=>{
  let itemId='',dispatchId='',attempts=0,events=0,expectEvent=false
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) {
      attempts++
      await done(turn,'交付 '+attempts)
      return 'done'
    }
    if (!itemId) {
      itemId=id((await record(turn,{action:'create',title:'修复 CI'})).id)
      dispatchId=id((await action(turn,'worker_start',{itemId,spec:'核对状态'})).dispatchId)
      return '排队'
    }
    const args={itemId,dispatchId,pr:'example/demo#79'}
    if (!expectEvent) {
      await invoke(turn,'automations_watch_pr',args)
      expectEvent=true
    } else {
      expectEvent=false
      events++
      if (events===3) {
        const current=await record(turn,{action:'get',itemId})
        if (result==='success') {
          assert.match(turn.prompt,/ci_passed/)
          assert.equal((await action(turn,'run_check')).readyToClose,true)
          await record(turn,{action:'update',itemId,version:current.version,status:'done',note:'回归已通过'})
          assert.equal((await action(turn,'run_check')).complete,true)
        } else {
          assert.match(turn.prompt,/"repairsRemaining":0/)
          await assert.rejects(action(turn,'send',{to:'dispatch:'+dispatchId,body:'再次检查'}),/上限/)
          await assert.rejects(invoke(turn,'automations_watch_pr',args),/上限/)
          assert.equal((await action(turn,'run_check')).complete,false)
        }
      } else {
        assert.match(turn.prompt,/ci_failed/)
        const next=await action(turn,'send',{to:'dispatch:'+dispatchId,body:'检查第 '+events+' 次失败'})
        assert.equal(next.priorDispatchId,dispatchId)
        assert.equal(next.itemId,itemId)
        dispatchId=id(next.dispatchId)
      }
    }
    return '进度已记录'
  },{serviceRequest:async()=>{
    const oid=String(attempts).repeat(40)
    const checks=result==='success' && events===3 ? 'SUCCESS' : expectEvent ? result==='success' && attempts===3?'SUCCESS':'FAILURE' : 'PENDING'
    return response(checks,{headRefOid:oid,commits:{nodes:[{commit:{oid,statusCheckRollup:{state:checks}}}]}})
  }})
  connection(f)
  await f.send('跟进 PR 检查')
  await f.drain()
  for (let n=0;n<3;n++) {
    f.ws.db.run('UPDATE orchestration_pr_watches SET nextCheck=0')
    await f.ws.workers.checkPullRequests()
    await f.drain()
  }
  assert.equal(events,3)
  assert.equal(attempts,3)
  assert.equal(f.jobs().length,3)
  assert.equal(new Set(f.turns.filter(worker).slice(1).map(t=>t.threadId)).size,1)
  assert.equal(f.ws.botProfiles.items.get(f.lead,itemId).status,result==='success'?'done':'working')
})

for (const reason of ['item_changed','permission_changed','during_fetch','corrupt','unavailable'] as const)
  test('fail closed for '+reason+' PR watch',async t=>{
    let n=0,reads=0,itemId='',dispatchId=''
    const f=await managerFixture(t,async turn=>{
      if (worker(turn)) await done(turn)
      else if (++n===1) {
        itemId=id((await record(turn,{action:'create',title:'复查'})).id)
        dispatchId=id((await action(turn,'worker_start',{itemId,spec:'检查'})).dispatchId)
      } else if (n===2) await invoke(turn,'automations_watch_pr',{itemId,dispatchId,pr:'example/demo#79'})
      else {
        assert.equal(reason,'unavailable')
        assert.match(turn.prompt,/unavailable/)
      }
      return 'ok'
    },{serviceRequest:async()=>{
      if (++reads===1) return response('PENDING')
      if (reason==='during_fetch') f.ws.db.run("DELETE FROM bot_native_grants WHERE botId=?",f.lead)
      if (reason==='unavailable') return response('SUCCESS',{headRefOid:'b'.repeat(40)})
      return response('SUCCESS')
    }})
    connection(f)
    await f.send()
    await f.drain()
    if (reason==='item_changed') f.ws.db.run("UPDATE bot_items SET version=version+1,waitNote='其他等待' WHERE id=?",itemId)
    if (reason==='permission_changed')
      await f.ws.handle('setComposerSettings',{chatId:f.home,botId:f.lead,permission:'read-only'})
    if (reason==='corrupt') f.ws.db.run("UPDATE orchestration_pr_watches SET snapshot='invalid'")
    for (let i=0;i<4;i++) {
      f.ws.db.run('UPDATE orchestration_pr_watches SET nextCheck=0')
      await f.ws.workers.checkPullRequests()
      await f.drain()
    }
    assert.equal(reads,reason==='unavailable'?4:reason==='during_fetch'?2:1)
    assert.equal(n,reason==='unavailable'?3:2)
    if (reason==='item_changed') assert.equal(f.ws.botProfiles.items.get(f.lead,itemId).waitNote,'其他等待')
  })

for (const type of ['draft','bot_comment','approval','head_changed','same_owner'] as const)
  test('PR watch considers '+type+' before waking its owner',async t=>{
    let stage=0,reads=0,dispatchId='',itemId=''
    const f=await managerFixture(t,async turn=>{
      if (worker(turn)) await done(turn)
      else if (++stage===1) {
        itemId=id((await record(turn,{action:'create',title:'校验 PR'})).id)
        dispatchId=id((await action(turn,'worker_start',{itemId,spec:'核对状态'})).dispatchId)
      } else if (stage===2) await invoke(turn,'automations_watch_pr',{itemId,dispatchId,pr:'example/demo#79'})
      else {
        if (type==='head_changed') {
          assert.match(turn.prompt,/head_changed/)
          await assert.rejects(action(turn,'send',{to:'dispatch:'+dispatchId,body:'继续'}),/接管|新提交/)
          await assert.rejects(invoke(turn,'automations_watch_pr',{itemId,dispatchId,pr:'example/demo#79'}),/接管|新提交/)
        } else assert.match(turn.prompt,/ci_passed/)
      }
      return 'ok'
    },{serviceRequest:async()=>{
      if (++reads===1) return response('PENDING')
      if (reads===2) {
        if (type==='draft') return response('FAILURE',{isDraft:true})
        if (type==='bot_comment') return response('PENDING',{comments:{totalCount:1,nodes:[
          {id:'bot-1',updatedAt:'2026-10-11T00:00:00Z',author:{__typename:'Bot'}}]}})
        if (type==='head_changed') {
          const oid='d'.repeat(40)
          return response('FAILURE',{headRefOid:oid,commits:{nodes:[{commit:{oid,statusCheckRollup:{state:'FAILURE'}}}]}})
        }
        if (type==='approval') return response('SUCCESS',{reviewDecision:'APPROVED',reviews:{totalCount:1,nodes:[
          {id:'human-1',updatedAt:'2026-10-12T00:00:00Z',author:{__typename:'User'}}]}})
      }
      return response('SUCCESS')
    }})
    connection(f)
    await f.send('请跟进 PR')
    await f.drain()
    const poll=async()=>{
      f.ws.db.run('UPDATE orchestration_pr_watches SET nextCheck=0')
      await f.ws.workers.checkPullRequests()
      await f.drain()
    }
    if (type==='same_owner') {
      f.ws.db.run("UPDATE worker_sessions SET binding='replacement'")
      await poll()
      assert.equal(reads,1)
      assert.equal(stage,2)
      return
    }
    await poll()
    if (type==='draft' || type==='bot_comment') {
      assert.equal(stage,2)
      await poll()
    }
    assert.equal(stage,3)
  })

for (const extra of ['open_thread','failed_ci'] as const)
  test('merged is terminal even when delivery evidence is still incomplete · '+extra,async t=>{
    let stage=0,merged=false,itemId=''
    const pr='example/demo#79'
    const f=await managerFixture(t,async turn=>{
      if (++stage===1) itemId=id((await invoke(turn,'automations_watch_pr',{pr})).itemId)
      else {
        const [watch]=rows((await invoke(turn,'automations_watch_list')).watches)
        assert.equal(watch?.event,'merged')
        assert.ok(turn.prompt.includes('"repairsRemaining":0'))
        const check=await action(turn,'run_check')
        assert.equal(check.readyToClose,false)
        assert.equal(check.complete,false)
        await assert.rejects(invoke(turn,'automations_watch_pr',{pr,itemId}),/结束/)
      }
      return '核实结果'
    },{serviceRequest:async()=>!merged ? response('PENDING') :
      response(extra==='failed_ci'?'FAILURE':'SUCCESS',{state:'MERGED',reviewThreads:{pageInfo:{hasNextPage:false},
        nodes:extra==='open_thread'?[{isResolved:false,comments:empty}]:[]}})})
    connection(f)
    await f.send()
    await f.drain()
    merged=true
    f.ws.db.run('UPDATE orchestration_pr_watches SET nextCheck=0')
    await f.ws.workers.checkPullRequests()
    await f.drain()
    assert.equal(stage,2)
  })
