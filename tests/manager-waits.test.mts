import assert from 'node:assert/strict'
import test from 'node:test'
import { stopCollaboration } from '../desktop/collaboration.mts'
import { action, done, id, invoke, managerFixture, rows, worker } from './fixtures/project-manager.mts'
import { connectGitHub, githubState, item } from './fixtures/manager-github.mts'

const minute=60_000
const day=1440*minute
type Fixture=Awaited<ReturnType<typeof managerFixture>>
async function poll(f:Fixture) {
  f.ws.db.run('UPDATE orchestration_pr_watches SET nextCheck=0')
  await Promise.all([f.ws.workers.checkPullRequests(),f.ws.workers.checkPullRequests()])
  await f.drain()
}

test('watch an existing PR with no manufactured Worker or Run and reuse the exact observation after restart',async t=>{
  let stage=0,itemId='',watchId='',ready=false
  const f=await managerFixture(t,async turn=>{
    assert.ok(!worker(turn))
    if (++stage===1) {
      const receipt=await invoke(turn,'automations_watch_pr',{pr:'Example/Demo#79'})
      itemId=id(receipt.itemId)
      watchId=id(receipt.watchId)
      assert.equal(receipt.dispatchId,null)
      assert.equal(receipt.identity,'external')
      assert.equal((await action(turn,'run_check')).complete,false)
    } else {
      assert.match(turn.prompt,/ci_passed/)
      assert.ok(!turn.prompt.includes('dispatch:null'))
      const state=await action(turn,'run_check')
      assert.equal(state.readyToClose,true)
      assert.equal(state.complete,false)
      const current=await item(turn,{action:'get',itemId})
      await item(turn,{action:'update',itemId,version:current.version,status:'done',note:'检查通过且可合并'})
      assert.equal((await action(turn,'run_check')).complete,true)
      assert.equal(rows((await invoke(turn,'automations_watch_list')).watches)[0]?.watchId,watchId)
    }
    return '已核对'
  },{serviceRequest:async()=>githubState({ci:ready?'SUCCESS':'PENDING'})})
  connectGitHub(f)
  await f.send('只跟进 https://github.com/Example/Demo/pull/79 的状态')
  await f.drain()
  await f.restart()
  ready=true
  await poll(f)
  await poll(f)
  assert.equal(stage,2)
  assert.equal(f.jobs().length,0)
  assert.equal(f.ws.db.required('SELECT count(*) AS n FROM orchestration_runs').n,0)
  assert.equal(f.ws.botProfiles.items.get(f.lead,itemId).status,'done')
})

for (const timing of ['simultaneous','staggered','cancel'] as const)
  test('independent PR waits keep one owner and preserve remaining observations · '+timing,async t=>{
    let stage=0,itemId='',a='',b='',step=0
    const f=await managerFixture(t,async turn=>{
      if (++stage===1) {
        itemId=id((await item(turn,{action:'create',title:'两个 PR'})).id)
        const args={itemId,pr:'example/demo#79'}
        a=id((await invoke(turn,'automations_watch_pr',args)).watchId)
        b=id((await invoke(turn,'automations_watch_pr',{itemId,pr:'example/demo#80'})).watchId)
        assert.notEqual(a,b)
        assert.equal((await invoke(turn,'automations_watch_pr',args)).watchId,a)
        await assert.rejects(invoke(turn,'automations_watch_pr',{...args,requestId:'duplicate'}),/重复|等待/)
        if (timing==='cancel') await invoke(turn,'automations_watch_cancel',{watchId:a})
        assert.equal((await item(turn,{action:'get',itemId})).status,'waiting')
      } else {
        const status=await action(turn,'run_check')
        assert.equal(rows(status.pullRequests).length,2)
        const events=rows((await invoke(turn,'automations_watch_list')).watches)
        if (timing==='staggered' && stage===2) {
          assert.ok(turn.prompt.includes(a))
          assert.equal(status.readyToClose,false)
          assert.equal(events.find(r=>r.watchId===b)?.event,null)
          const note=f.ws.botProfiles.items.get(f.lead,itemId).waitNote
          assert.ok(!note.includes('demo#79') && note.includes('demo#80'))
        } else {
          assert.ok(turn.prompt.includes(b))
          if (timing==='simultaneous') assert.ok(turn.prompt.includes(a))
          assert.equal(status.readyToClose,timing!=='cancel')
          assert.equal(events.find(r=>r.watchId===a)?.event,timing==='cancel'?'cancelled':'ci_passed')
        }
      }
      return 'ok'
    },{serviceRequest:async (_url,init)=>{
      const {variables:{number}}=JSON.parse(String(init?.body))
      const green=step>0 && (number===79 || timing!=='staggered' || step>1)
      return githubState({number,ci:green?'SUCCESS':'PENDING'})
    }})
    connectGitHub(f)
    await f.send()
    await f.drain()
    step++
    await poll(f)
    assert.equal(stage,2)
    await f.restart()
    step++
    await poll(f)
    assert.equal(stage,timing==='staggered'?3:2)
  })

for (const event of ['late','revoked','timeout'] as const)
  test('a long observation survives restart and hands back '+event+' without extending write authority',async t=>{
    let phase=0,itemId='',reads=0
    const f=await managerFixture(t,async turn=>{
      assert.equal(++phase,1)
      const before=Date.now()
      const receipt=await invoke(turn,'automations_watch_pr',{pr:'example/demo#79',minutes:2*1440})
      assert.ok(Number(receipt.expiresAt)>=before+2*day)
      itemId=id(receipt.itemId)
      const deadline=Number(f.ws.db.required("SELECT json_extract(policy,'$.manager.deadline') AS d FROM collaboration_roots").d)
      assert.ok(deadline<=Date.now()+120*minute)
      return 'ok'
    },{serviceRequest:async()=>githubState({ci:++reads===1?'PENDING':'SUCCESS'})})
    connectGitHub(f)
    await f.send()
    await f.drain()
    await f.restart()
    f.ws.db.run("UPDATE collaboration_roots SET policy=json_set(policy,'$.manager.deadline',1)")
    if (event==='revoked') f.ws.db.run('DELETE FROM bot_native_grants')
    if (event==='timeout') f.ws.db.run('UPDATE orchestration_pr_watches SET expiresAt=1')
    await poll(f)
    await poll(f)
    const current=f.ws.botProfiles.items.get(f.lead,itemId)
    assert.equal(current.status,'needs_you')
    assert.match(current.ask,/example\/demo#79/)
    assert.equal(phase,1)
    assert.equal(reads,event==='late'?2:1)
  })

test('note-only waiting receives a local check-back once per episode after three days, including across a restart',async t=>{
  const f=await managerFixture(t,()=>'不应调用模型')
  const {items}=f.ws.botProfiles
  const {id:itemId}=items.create({botId:f.lead,chatId:f.home,title:'等待外部材料'})
  const wait=()=>f.ws.botProfiles.items.update({botId:f.lead,itemId,status:'waiting',waitNote:'等待报告'})
  const first=wait()
  const check=async(now:number,expected:number)=>{
    await f.ws.botProfiles.maintenance.tick(now)
    const current=f.ws.botProfiles.items.get(f.lead,itemId)
    assert.equal(current.status,'waiting')
    assert.equal(current.activity.filter(e=>e.kind==='comment' && e.actor==='bot').length,expected)
    assert.equal(f.turns.length,0)
  }
  await check(first.updatedAt+3*day-16*minute,0)
  await check(first.updatedAt+3*day,1)
  await f.restart()
  await check(first.updatedAt+8*day,1)
  f.ws.botProfiles.items.update({botId:f.lead,itemId,status:'working'})
  const next=wait()
  await f.restart()
  await check(next.updatedAt+4*day,2)
})

test('reopen a P6 database with an active one-PR batch, preserving its old public ID and observing exactly once',async t=>{
  let stage=0,itemId='',dispatchId='',ready=false,oldId=''
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) await done(turn)
    else if (++stage===1) {
      itemId=id((await item(turn,{action:'create',title:'已存在的等待'})).id)
      dispatchId=id((await action(turn,'worker_start',{itemId,spec:'核实'})).dispatchId)
    } else if (stage===2) await invoke(turn,'automations_watch_pr',{itemId,dispatchId,pr:'example/demo#79'})
    else {
      const [current]=rows((await invoke(turn,'automations_watch_list')).watches)
      assert.equal(current?.watchId,oldId)
      assert.equal(current?.event,'ci_passed')
    }
    return 'ok'
  },{serviceRequest:async()=>githubState({ci:ready?'SUCCESS':'PENDING'})})
  connectGitHub(f)
  await f.send()
  await f.drain()
  const {db}=f.ws
  oldId=id(db.required('SELECT batchId FROM orchestration_pr_watches').batchId)
  db.db.exec(`CREATE TABLE fixture_pr(
    batchId TEXT PRIMARY KEY REFERENCES worker_batches(id) ON DELETE CASCADE,
    itemId TEXT NOT NULL REFERENCES bot_items(id) ON DELETE CASCADE,
    dispatchId TEXT NOT NULL REFERENCES orchestration_dispatches(id) ON DELETE CASCADE,
    pr TEXT NOT NULL,revision TEXT NOT NULL,snapshot TEXT NOT NULL,itemVersion INTEGER NOT NULL,
    expiresAt INTEGER NOT NULL,nextCheck INTEGER NOT NULL,failures INTEGER NOT NULL DEFAULT 0,event TEXT,createdAt INTEGER NOT NULL);
    INSERT INTO fixture_pr SELECT batchId,itemId,dispatchId,pr,revision,json_remove(snapshot,'$.branch','$.headRepo'),
      itemVersion,expiresAt,nextCheck,failures,event,createdAt
      FROM orchestration_pr_watches;
    DROP TABLE orchestration_pr_watches;
    ALTER TABLE fixture_pr RENAME TO orchestration_pr_watches;`)
  await f.restart()
  ready=true
  await poll(f)
  await f.restart()
  await poll(f)
  assert.equal(stage,3)
  assert.deepEqual(f.ws.db.all('SELECT * FROM orchestration_worker_prs'),[])
  assert.deepEqual(f.ws.db.all('PRAGMA foreign_key_check'),[])
})

test('a red observation only authorizes one correction before a new push is verified',async t=>{
  let itemId='',dispatchId='',n=0,red=false
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) await done(turn,'结果 '+n)
    else if (++n===1) {
      itemId=id((await item(turn,{action:'create',title:'验证'})).id)
      dispatchId=id((await action(turn,'worker_start',{itemId,spec:'核实'})).dispatchId)
    } else if (n===2) await invoke(turn,'automations_watch_pr',{itemId,dispatchId,pr:'example/demo#79'})
    else if (n===3) dispatchId=id((await action(turn,'send',{to:'dispatch:'+dispatchId,body:'调查红灯'})).dispatchId)
    else {
      await assert.rejects(action(turn,'send',{to:'dispatch:'+dispatchId,body:'继续修复相同红灯'}),/失败|新提交|跟进/)
      await assert.rejects(action(turn,'worker_start',{itemId,spec:'继续处理',freshReason:'另一个人'}),/失败|新提交|跟进/)
    }
    return 'ok'
  },{serviceRequest:async()=>githubState({ci:red?'FAILURE':'PENDING'})})
  connectGitHub(f)
  await f.send()
  await f.drain()
  red=true
  await poll(f)
  assert.equal(n,4)
  assert.equal(f.jobs().length,2)
})

test('only one decision wake for a silently dropped first step, no automatic Worker selection',async t=>{
  let n=0
  const f=await managerFixture(t,async turn=>{
    if (++n===1) {
      await action(turn,'run_create',{objective:'处理'})
      await action(turn,'task_create',{spec:'尚未启动'})
    } else assert.match(turn.prompt,/仍有/)
    return '已经完成'
  })
  await f.send()
  await f.drain()
  await f.restart()
  await f.drain()
  assert.equal(n,2)
  assert.equal(f.jobs().length,0)
  assert.ok(!f.ws.snapshot().messages.some(m=>m.text.includes('已经完成')))
})

test('recording the owner reply and its acknowledgment does not invalidate the newly registered wait',async t=>{
  let stage=0,itemId='',ready=false
  const f=await managerFixture(t,async turn=>{
    if (++stage===1) await invoke(turn,'automations_watch_pr',{pr:'example/demo#79',itemId})
    else assert.match(turn.prompt,/ci_passed/)
    return '进度已记下'
  },{serviceRequest:async()=>githubState({ci:ready?'SUCCESS':'PENDING'})})
  connectGitHub(f)
  itemId=f.ws.botProfiles.items.create({botId:f.lead,chatId:f.home,title:'继续'}).id
  await f.ws.handle('botItemComment',{id:f.lead,itemId,text:'跟进这个 PR'})
  await f.drain()
  ready=true
  await poll(f)
  assert.equal(f.ws.db.required('SELECT event FROM orchestration_pr_watches').event,'ci_passed')
  assert.equal(stage,2)
})

test('a waiting session that was signed out cannot resume and the owner learns why',async t=>{
  let reads=0,itemId=''
  const f=await managerFixture(t,async turn=>{
    itemId=id((await invoke(turn,'automations_watch_pr',{pr:'example/demo#79'})).itemId)
    return 'ok'
  },{serviceRequest:async()=>{reads++;return githubState()}})
  connectGitHub(f)
  await f.send()
  await f.drain()
  f.ws.db.run("UPDATE threads SET threadId='replaced' WHERE chatId=?",f.home)
  await poll(f)
  assert.equal(reads,1)
  assert.equal(f.turns.length,1)
  const current=f.ws.botProfiles.items.get(f.lead,itemId)
  assert.equal(current.status,'needs_you')
  assert.match(current.ask,/授权|会话|工作区/)
})

for (const enabled of [true,false]) test('local waiting check-backs follow the group setting, independent of private delegation · '+enabled,async t=>{
  const f=await managerFixture(t,()=>'不能调用模型')
  await f.ws.handle('botConfigure',{id:f.lead,proactiveDelegation:!enabled})
  await f.ws.handle('botSetGroupReply',{id:f.group,replyMode:{kind:'bot',botId:f.lead,proactiveDelegation:enabled}})
  const {items}=f.ws.botProfiles
  const {id:itemId}=items.create({botId:f.lead,chatId:f.group,title:'等待团队资料'})
  const record=items.update({botId:f.lead,itemId,status:'waiting',waitNote:'等报告'})
  await f.ws.botProfiles.maintenance.tick(record.updatedAt+4*day)
  const current=items.get(f.lead,itemId)
  assert.equal(current.activity.filter(e=>e.kind==='comment' && e.actor==='bot').length,Number(enabled))
  assert.equal(f.turns.length,0)
})

for (const actual of [false,true]) test('a standalone watch ignores supporting links when choosing its item · existing='+actual,async t=>{
  const pr='example/demo#79'
  const f=await managerFixture(t,async turn=>{
    const note=id((await item(turn,{action:'create',title:'阅读材料'})).id)
    await item(turn,{action:'link',itemId:note,refs:[pr],purpose:'reference'})
    if (actual) {
      const target=id((await item(turn,{action:'create',title:'跟进合并'})).id)
      await item(turn,{action:'link',itemId:target,refs:[pr],purpose:'merge'})
      assert.equal((await invoke(turn,'automations_watch_pr',{pr})).itemId,target)
    } else {
      const wait=await invoke(turn,'automations_watch_pr',{pr})
      assert.notEqual(wait.itemId,note)
    }
    const reference=await item(turn,{action:'get',itemId:note})
    assert.equal(rows(reference.links)[0]?.purpose,'reference')
    assert.equal(reference.status,'planned')
    return '等待'
  },{serviceRequest:async()=>githubState()})
  connectGitHub(f)
  await f.send()
  await f.drain()
  assert.equal(f.turns.length,1)
})

for (const scenario of ['repair','offline expiry','wake interrupted','manager edit'] as const)
  test('two waits on one item · '+scenario,async t=>{
    let stage=0,ready=false,itemId=''
    const f=await managerFixture(t,async turn=>{
      if (worker(turn)) await done(turn)
      else if (++stage===1) {
        itemId=id((await invoke(turn,'automations_watch_pr',{pr:'example/demo#79'})).itemId)
        await invoke(turn,'automations_watch_pr',{pr:'example/demo#80',itemId})
      } else if (stage===2) {
        if (scenario==='wake interrupted') throw new Error('model interrupted')
        if (scenario==='repair') await action(turn,'worker_start',{itemId,spec:'investigate #79'})
      }
      return 'ok'
    },{serviceRequest:async(_url,init)=>{
      const {variables:{number}}=JSON.parse(String(init?.body))
      return githubState({number,ci:!ready?'PENDING':number===79?scenario==='repair'?'FAILURE':'SUCCESS':stage>2?'SUCCESS':'PENDING'})
    }})
    connectGitHub(f)
    const status=()=>f.ws.botProfiles.items.get(f.lead,itemId).status
    const events=()=>f.ws.db.all('SELECT event FROM orchestration_pr_watches ORDER BY pr').map(w=>w.event)
    await f.send()
    await f.drain()
    ready=true
    if (scenario==='offline expiry') {
      f.ws.db.run('UPDATE worker_batches SET deadline=1')
      f.ws.workers.advance()
      assert.deepEqual(events(),['expired','expired'])
      assert.equal(status(),'needs_you')
      assert.equal(stage,1)
    } else if (scenario==='wake interrupted') {
      f.ws.db.run('UPDATE orchestration_pr_watches SET nextCheck=0')
      await f.ws.workers.checkPullRequests()
      await assert.rejects(f.drain(false),/model interrupted/)
      await f.restart()
      await f.ws.workers.checkPullRequests()
      await assert.rejects(f.drain(false),/model interrupted/)
      assert.deepEqual(events(),['ci_passed','revoked'])
      assert.equal(status(),'needs_you')
      assert.equal(stage,2)
    } else if (scenario==='manager edit') {
      f.ws.botProfiles.items.update({botId:f.lead,itemId,status:'waiting',waitNote:'等待新材料'})
      await poll(f)
      assert.deepEqual(events(),['revoked','revoked'])
      assert.equal(status(),'waiting')
      assert.equal(stage,1)
    } else {
      await poll(f)
      assert.equal(stage,3)
      assert.equal(status(),'waiting')
      await f.restart()
      await poll(f)
      assert.deepEqual(events(),['ci_failed','ci_passed'])
      assert.equal(status(),'working')
      assert.equal(stage,4)
    }
  })

for (const when of ['queued','recovered','user edit'] as const)
  test('the execution lease expires after PR delivery but before the summary starts · '+when,async t=>{
    let stage=0,ready=false,itemId=''
    const f=await managerFixture(t,async turn=>{
      if (++stage===1) itemId=id((await invoke(turn,'automations_watch_pr',{pr:'example/demo#79'})).itemId)
      else return '过期后仍认定全部完成'
      return 'ok'
    },{serviceRequest:async()=>githubState({ci:ready?'FAILURE':'PENDING'})})
    connectGitHub(f)
    const queue=f.ws.queueTask.bind(f.ws)
    let queued:Parameters<typeof queue>|undefined
    t.mock.method(f.ws,'queueTask',(...args:Parameters<typeof queue>)=>{
      if (args[0].managed!=='summary') return queue(...args)
      queued=args
      return undefined
    })
    await f.send()
    await f.drain()
    ready=true
    f.ws.db.run('UPDATE orchestration_pr_watches SET nextCheck=0')
    await f.ws.workers.checkPullRequests()
    await f.drain(false)
    assert.ok(queued)
    assert.equal(f.ws.db.required('SELECT event FROM orchestration_pr_watches').event,'ci_failed')
    f.ws.db.run("UPDATE collaboration_roots SET policy=json_set(policy,'$.manager.deadline',1)")
    if (when==='user edit') f.ws.botProfiles.items.update({botId:f.lead,itemId,status:'waiting',waitNote:'等待用户指定的资料'})
    if (when==='recovered') await f.restart()
    else queue(...queued)
    await f.drain(false)
    assert.equal(stage,1)
    const current=f.ws.botProfiles.items.get(f.lead,itemId)
    assert.equal(current.status,when==='user edit'?'waiting':'needs_you')
    if (when!=='user edit') assert.match(current.ask,/example\/demo#79/)
    assert.ok(!f.ws.snapshot().messages.some(m=>m.text.includes('过期后仍认定全部完成')))
    await f.restart()
    await f.drain(false)
    assert.equal(stage,1)
  })

for (const result of ['passed','expired'] as const)
  test('the 16 PR limit is independent of the wait-note length · '+result,async t=>{
    let stage=0,itemId='',ready=false,reads=0
    const refs=Array.from({length:16},(_,i)=>'example/demo#'+(100+i))
    const f=await managerFixture(t,async turn=>{
      if (++stage===1) {
        itemId=id((await item(turn,{action:'create',title:'核对发布'})).id)
        for (const pr of refs) await invoke(turn,'automations_watch_pr',{pr,itemId})
        await assert.rejects(invoke(turn,'automations_watch_pr',{pr:'example/demo#116',itemId}),/上限/)
        const current=f.ws.botProfiles.items.get(f.lead,itemId)
        assert.ok(current.waitNote.length<=200)
        assert.ok(current.waitNote.includes('16'))
        assert.deepEqual(current.links.map(l=>l.ref).sort(),refs)
      } else {
        const view=await action(turn,'run_check')
        assert.equal(rows(view.pullRequests).length,16)
        if (view.readyToClose) {
          const {version}=await item(turn,{action:'get',itemId})
          await item(turn,{action:'update',itemId,version,status:'done',note:'全部已核实'})
        }
      }
      return 'ok'
    },{serviceRequest:async(_url,init)=>{
      reads++
      return githubState({number:JSON.parse(String(init?.body)).variables.number,ci:ready?'SUCCESS':'PENDING'})
    }})
    connectGitHub(f)
    await f.send()
    await f.drain()
    assert.equal(reads,16)
    await f.restart()
    ready=true
    if (result==='expired') {
      f.ws.db.run('UPDATE worker_batches SET deadline=1')
      f.ws.workers.advance()
      assert.equal(stage,1)
    } else {
      await poll(f)
      await poll(f)
      assert.equal(stage,3)
    }
    const settled=f.ws.db.required('SELECT count(*) AS n FROM orchestration_pr_watches WHERE event=?',
      result==='expired'?'expired':'ci_passed')
    assert.equal(settled.n,16)
    assert.equal(f.ws.botProfiles.items.get(f.lead,itemId).status,result==='expired'?'needs_you':'done')
    assert.deepEqual(f.ws.db.all('PRAGMA foreign_key_check'),[])
  })

test('a valid long PR URL retains its exact identity even when the item needs a shorter label',async t=>{
  const repo='a'.repeat(39)+'/'+'b'.repeat(100)
  const pr=repo+'#123456'
  const f=await managerFixture(t,async turn=>{
    const receipt=await invoke(turn,'automations_watch_pr',{pr:'https://github.com/'+repo+'/pull/123456'})
    assert.equal(receipt.pr,pr)
    assert.equal(f.ws.botProfiles.items.get(f.lead,id(receipt.itemId)).links[0]?.ref,pr)
    return 'ok'
  },{serviceRequest:async()=>githubState({repository:repo,number:123456})})
  connectGitHub(f)
  await f.send()
  await f.drain()
  assert.equal(f.ws.db.required('SELECT pr FROM orchestration_pr_watches').pr,pr)
})

test('a stopped request leaves no phantom wait when the user restarts the same PR on the item',async t=>{
  let stage=0,itemId='',ready=false
  const f=await managerFixture(t,async turn=>{
    if (++stage<=2) {
      const result=await invoke(turn,'automations_watch_pr',{pr:'example/demo#79',...(itemId && {itemId})})
      itemId=id(result.itemId)
    }
    return 'ok'
  },{serviceRequest:async()=>githubState({ci:ready?'SUCCESS':'PENDING'})})
  connectGitHub(f)
  await f.send()
  await f.drain()
  const {parentTaskId}=f.ws.db.required<{parentTaskId:string}>('SELECT parentTaskId FROM worker_batches')
  assert.ok(stopCollaboration(f.ws.db,parentTaskId))
  await f.restart()
  await f.send('重新跟进这个 PR')
  await f.drain()
  ready=true
  await poll(f)
  assert.equal(stage,3)
  assert.equal(f.ws.botProfiles.items.get(f.lead,itemId).status,'working')
})

test('a scheduler tick between two GitHub replies cannot consume the batch before the poll finishes',async t=>{
  let stage=0,ready=false,reads=0
  const f=await managerFixture(t,async turn=>{
    if (++stage===1) {
      const {itemId}=await invoke(turn,'automations_watch_pr',{pr:'example/demo#79'})
      await invoke(turn,'automations_watch_pr',{itemId,pr:'example/demo#80'})
    }
    return 'ok'
  },{serviceRequest:async(_url,init)=>{
    if (ready && ++reads===2) f.ws.workers.advance()
    return githubState({number:JSON.parse(String(init?.body)).variables.number,ci:ready?'SUCCESS':'PENDING'})
  }})
  connectGitHub(f)
  await f.send()
  await f.drain()
  ready=true
  await poll(f)
  const events=f.ws.db.all('SELECT event FROM orchestration_pr_watches ORDER BY pr').map(w=>w.event)
  assert.deepEqual(events,['ci_passed','ci_passed'])
  assert.equal(stage,2)
})
