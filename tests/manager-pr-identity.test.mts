import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { action, decide, done, id, invoke, managerFixture, rows, worker } from './fixtures/project-manager.mts'
import { connectGitHub, githubState, item } from './fixtures/manager-github.mts'

function git(cwd:string,...args:string[]) {
  return execFileSync('git',['-c','user.name=Fixture','-c','user.email=fixture@example.invalid','-c','commit.gpgsign=false',
    '-c','core.hooksPath=/dev/null',...args],{cwd,encoding:'utf8'}).trim()
}
async function repository(t:TestContext) {
  const cwd=await realpath(await mkdtemp(join(tmpdir(),'boteam-pr-')))
  t.after(()=>rm(cwd,{recursive:true,force:true}))
  git(cwd,'init','-q','-b','feature')
  git(cwd,'remote','add','origin','https://fictional:fixture-only@github.com/Example/Demo.git')
  git(cwd,'commit','--allow-empty','-qm','initial')
  return cwd
}

test('the verified Worker branch resolves its own GitHub PR, survives restart and can arm a wait without a supplied PR',async t=>{
  const cwd=await repository(t)
  let stage=0,dispatchId='',itemId='',head='',branch='',requests=0
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) {
      branch=git(turn.cwd,'branch','--show-current')
      git(turn.cwd,'commit','--allow-empty','-qm','delivery')
      head=git(turn.cwd,'rev-parse','HEAD')
      await done(turn)
    } else if (++stage===1) {
      itemId=id((await item(turn,{action:'create',title:'修复'})).id)
      dispatchId=id((await decide(f.ws,turn,action(turn,'worker_start',{itemId,spec:'修复',mode:'implement'}),true)).dispatchId)
    } else if (stage===2) {
      await assert.rejects(invoke(turn,'bot_work_pr',{dispatchId}),/GitHub/)
      connectGitHub(f)
      const match=await invoke(turn,'bot_work_pr',{dispatchId})
      assert.equal(match.pr,'example/demo#79')
      assert.equal(match.branch,branch)
      assert.equal(match.head,head)
      assert.doesNotMatch(JSON.stringify(match),/fixture-only|boteam-pr-|https:\/\//)
      const wait=await invoke(turn,'automations_watch_pr',{itemId,dispatchId})
      assert.equal(wait.pr,match.pr)
      assert.equal(wait.head,match.head)
      assert.equal(wait.identity,'worker')
    } else if (stage===3) {
      const work=rows((await invoke(turn,'bot_work_list')).work)[0]!
      assert.equal(work.head,head)
      assert.equal(work.repository,'example/demo')
      assert.equal(work.branch,branch)
      assert.deepEqual(work.pullRequests,['example/demo#79'])
    }
    return 'ok'
  },{cwd,serviceRequest:async (_url,init)=>{
    requests++
    const {variables,query}=JSON.parse(String(init?.body))
    assert.ok(!JSON.stringify(variables).includes('fixture-only'))
    if (variables.number) return githubState({head,branch})
    assert.deepEqual(variables,{owner:'example',repo:'demo',branch})
    assert.match(query,/headRefName/)
    const record={headRefName:branch,headRefOid:head,headRepository:{nameWithOwner:'Example/Demo'}}
    return Response.json({data:{repository:{nameWithOwner:'Example/Demo',pullRequests:{pageInfo:{hasNextPage:false},
      nodes:[{...record,number:72,state:'CLOSED',headRefOid:'b'.repeat(40)},{...record,number:79,state:'OPEN'}]}}}})
  }})
  await f.send()
  await f.drain()
  await f.restart()
  await f.send('现在进展如何')
  await f.drain()
  assert.equal(stage,3)
  assert.ok(requests>=2)
  assert.match(branch,/^boteam\/worker-/)
})

for (const why of ['repo','head','branch','fork','dirty','changed','revoked','ambiguous'] as const)
  test('unrelated or unverifiable PR cannot represent a Worker · '+why,async t=>{
    const cwd=await repository(t)
    const head=git(cwd,'rev-parse','HEAD')
    let stage=0,itemId='',dispatchId=''
    const f=await managerFixture(t,async turn=>{
      if (worker(turn)) await done(turn)
      else if (++stage===1) {
        itemId=id((await item(turn,{action:'create',title:'核验'})).id)
        dispatchId=id((await action(turn,'worker_start',{itemId,spec:'核验'})).dispatchId)
      } else {
        connectGitHub(f)
        if (why==='dirty') await writeFile(join(cwd,'uncommitted'),'not in PR')
        const pr=why==='repo'?'other/app#79':why==='ambiguous'?undefined:'example/demo#79'
        await assert.rejects(invoke(turn,'automations_watch_pr',{itemId,dispatchId,pr}),/仓库|提交|分支|工作树|连接|唯一/)
        assert.equal(rows((await invoke(turn,'automations_watch_list')).watches).length,0)
        assert.equal(f.ws.botProfiles.items.get(f.lead,itemId).links.filter(l=>l.kind==='pr').length,0)
      }
      return 'ok'
    },{cwd,serviceRequest:async ()=>{
      if (why==='revoked') f.ws.db.run('DELETE FROM bot_native_grants WHERE botId=?',f.lead)
      if (why==='changed') git(cwd,'commit','--allow-empty','-qm','changed')
      if (why==='ambiguous') {
        const record={headRefName:'feature',headRefOid:head,state:'OPEN',headRepository:{nameWithOwner:'Example/Demo'}}
        return Response.json({data:{repository:{nameWithOwner:'Example/Demo',pullRequests:{pageInfo:{hasNextPage:false},
          nodes:[{...record,number:78},{...record,number:79}]}}}})
      }
      return githubState({head:why==='head'?'c'.repeat(40):head,branch:why==='branch'?'other':'feature',
        repository:why==='repo'?'other/app':'example/demo',headRepo:why==='fork'?'fork/demo':'example/demo'})
    }})
    await f.send()
    await f.drain()
    assert.equal(stage,2)
  })

test('a GitHub proof is bound to a live passing observation of this exact dispatch',async t=>{
  const cwd=await repository(t)
  const head=git(cwd,'rev-parse','HEAD')
  let stage=0,itemId='',dispatchId='',taskId='',ci='PENDING'
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) await done(turn)
    else if (++stage===1) {
      itemId=id((await item(turn,{action:'create',title:'核实提交'})).id)
      const start=await action(turn,'worker_start',{itemId,spec:'检查当前分支',evidenceSource:'github'})
      dispatchId=id(start.dispatchId)
      taskId=id(start.taskId)
    } else if (stage===2) {
      await action(turn,'worker_read',{dispatchId})
      await invoke(turn,'automations_watch_pr',{dispatchId,itemId,pr:'example/demo#79'})
      await assert.rejects(action(turn,'task_review',{taskId,dispatchId,verdict:'accept',reason:'刚开始'}),/PR/)
    } else {
      const accept={taskId,dispatchId,verdict:'accept',reason:'已核对该提交及检查'}
      ci='FAILURE'
      await assert.rejects(action(turn,'task_review',accept),/PR/)
      ci='SUCCESS'
      assert.equal((await action(turn,'task_review',accept)).status,'completed')
      const current=await item(turn,{action:'get',itemId})
      await item(turn,{action:'update',itemId,status:'done',version:current.version,note:'交付通过'})
      assert.equal((await action(turn,'run_check')).complete,true)
    }
    return '完成'
  },{cwd,serviceRequest:async()=>githubState({ci,head})})
  connectGitHub(f)
  await f.send('检查 PR 并跟进')
  await f.drain()
  ci='SUCCESS'
  f.ws.db.run('UPDATE orchestration_pr_watches SET nextCheck=0')
  await f.ws.workers.checkPullRequests()
  await f.drain()
  assert.equal(stage,3)
})

test('an explicit PR work reference cannot be redirected to another repository even for an external check',async t=>{
  let stage=0,dispatchId='',calls=0
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) await done(turn)
    else if (++stage===1) dispatchId=id((await action(turn,'worker_start',{
      spec:'跟进指定 PR',workRef:'pr:example/demo#79',
    })).dispatchId)
    else {
      await assert.rejects(invoke(turn,'automations_watch_pr',{dispatchId,pr:'another/demo#79'}),/PR/)
      assert.equal(calls,0)
      assert.equal((await invoke(turn,'automations_watch_pr',{dispatchId,pr:'example/demo#79'})).status,'waiting')
    }
    return 'ok'
  },{serviceRequest:async()=>{calls++;return githubState()}})
  connectGitHub(f)
  await f.send()
  await f.drain()
  assert.equal(stage,2)
})

test('a verified Worker PR cannot be left out of the Run by omitting the item',async t=>{
  const cwd=await repository(t)
  const head=git(cwd,'rev-parse','HEAD')
  let stage=0,dispatchId=''
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) await done(turn)
    else if (++stage===1) dispatchId=id((await action(turn,'worker_start',{spec:'检查分支'})).dispatchId)
    else {
      await invoke(turn,'bot_work_pr',{dispatchId,pr:'example/demo#79'})
      const status=await action(turn,'run_check')
      assert.equal(status.complete,false)
      assert.equal(status.readyToClose,false)
      assert.equal(rows(status.pullRequests)[0]?.pr,'example/demo#79')
      assert.equal(rows(status.pullRequests)[0]?.event,'unverified')
    }
    return 'ok'
  },{cwd,serviceRequest:async()=>githubState({head,ci:'SUCCESS'})})
  connectGitHub(f)
  await f.send()
  await f.drain()
  assert.equal(stage,2)
})

test('a standalone observation cannot silently supersede a verified Worker commit',async t=>{
  const cwd=await repository(t)
  const head=git(cwd,'rev-parse','HEAD')
  const pr='example/demo#79'
  let stage=0,itemId='',dispatchId=''
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) await done(turn)
    else if (++stage===1) {
      itemId=id((await item(turn,{action:'create',title:'检查提交'})).id)
      dispatchId=id((await action(turn,'worker_start',{itemId,spec:'检查分支'})).dispatchId)
    } else {
      await invoke(turn,'bot_work_pr',{dispatchId,pr})
      await item(turn,{action:'link',itemId,refs:[pr],purpose:'reference'})
      assert.equal((await action(turn,'run_check')).readyToClose,false)
      await assert.rejects(invoke(turn,'automations_watch_pr',{itemId,pr}),/Worker|派发/)
      assert.equal((await invoke(turn,'automations_watch_pr',{itemId,pr,dispatchId})).identity,'worker')
    }
    return 'ok'
  },{cwd,serviceRequest:async()=>githubState({head})})
  connectGitHub(f)
  await f.send()
  await f.drain()
  assert.equal(stage,2)
})

test('a discovered PR reuses its existing commitment even when the Worker had no item yet',async t=>{
  const cwd=await repository(t)
  const head=git(cwd,'rev-parse','HEAD')
  let phase=0,dispatchId='',itemId=''
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) await done(turn)
    else if (++phase===1) {
      itemId=id((await item(turn,{action:'create',title:'核实交付'})).id)
      await item(turn,{action:'link',itemId,refs:['example/demo#79'],purpose:'merge'})
      dispatchId=id((await action(turn,'worker_start',{spec:'核对原提交'})).dispatchId)
    } else {
      connectGitHub(f)
      const receipt=await invoke(turn,'automations_watch_pr',{dispatchId})
      assert.equal(receipt.itemId,itemId)
      assert.equal(receipt.pr,'example/demo#79')
      assert.equal(receipt.identity,'worker')
      const state=await action(turn,'run_check')
      assert.equal(rows(state.items).length,1)
      assert.equal(rows(state.pullRequests)[0]?.purpose,'merge')
    }
    return 'ok'
  },{cwd,serviceRequest:async(_url,init)=>{
    const {variables}=JSON.parse(String(init?.body))
    if (variables.number) return githubState({head,branch:'feature'})
    const match={headRefName:'feature',headRefOid:head,number:79,state:'OPEN',headRepository:{nameWithOwner:'Example/Demo'}}
    return Response.json({data:{repository:{nameWithOwner:'Example/Demo',pullRequests:{pageInfo:{hasNextPage:false},nodes:[match]}}}})
  }})
  await f.send()
  await f.drain()
  assert.equal(phase,2)
})

test('a merged PR with an unresolved review blocks GitHub acceptance without waking the manager again',async t=>{
  const cwd=await repository(t)
  const head=git(cwd,'rev-parse','HEAD')
  let phase=0,itemId='',dispatchId='',taskId='',merged=false
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) await done(turn)
    else if (++phase===1) {
      itemId=id((await item(turn,{action:'create',title:'跟进发布'})).id)
      const started=await action(turn,'worker_start',{itemId,spec:'核实提交',evidenceSource:'github'})
      dispatchId=id(started.dispatchId)
      taskId=id(started.taskId)
    } else if (phase===2) {
      await action(turn,'worker_read',{dispatchId})
      await invoke(turn,'automations_watch_pr',{dispatchId,itemId,pr:'example/demo#79'})
    } else {
      const check=await action(turn,'run_check')
      const observed=rows(check.pullRequests)[0]
      assert.equal(observed?.event,'merged')
      assert.equal(observed?.passed,false)
      await assert.rejects(action(turn,'task_review',{taskId,dispatchId,verdict:'accept',reason:'只看合并'}),/PR/)
      await assert.rejects(invoke(turn,'automations_watch_pr',{dispatchId,itemId,pr:'example/demo#79'}),/结束/)
      await assert.rejects(item(turn,{action:'update',itemId,version:(await item(turn,{action:'get',itemId})).version,
        status:'done',note:'不能结案'}))
      return '我宣布交付完成'
    }
    return '等待'
  },{cwd,serviceRequest:async()=>githubState({head,branch:'feature',ci:merged?'SUCCESS':'PENDING',
    state:merged?'MERGED':'OPEN',unresolved:merged?1:0})})
  connectGitHub(f)
  await f.send('检查 PR 并跟进')
  await f.drain()
  merged=true
  f.ws.db.run('UPDATE orchestration_pr_watches SET nextCheck=0')
  await f.ws.workers.checkPullRequests()
  await f.drain()
  assert.equal(phase,3)
  assert.equal(f.ws.db.required("SELECT count(*) AS n FROM orchestration_followups WHERE kind='decision'").n,0)
  const replies=f.ws.snapshot().messages
  assert.ok(replies.some(m=>m.text.includes('example/demo#79') && m.text.includes('未解决')))
  assert.ok(!replies.some(m=>m.text.includes('我宣布')))
})

for (const revoke of ['never','before','during'] as const)
  test('a Worker PR retains only the approved second project folder · remove '+revoke,async t=>{
    const sibling=await repository(t)
    const cwd=await realpath(await mkdtemp(join(tmpdir(),'boteam-main-')))
    t.after(()=>rm(cwd,{recursive:true,force:true}))
    const head=git(sibling,'rev-parse','HEAD')
    let stage=0,dispatchId='',reads=0
    const f=await managerFixture(t,async turn=>{
      if (worker(turn)) {
        assert.equal(turn.cwd,sibling)
        await done(turn)
      } else if (++stage===1) {
        const repo=rows((await invoke(turn,'repo_list')).repos)[1]?.repoId
        dispatchId=id((await decide(f.ws,turn,action(turn,'worker_start',{repo,spec:'inspect'}),true)).dispatchId)
      } else if (stage===2) {
        const receipt=await invoke(turn,'automations_watch_pr',{dispatchId,pr:'example/demo#79'})
        assert.equal(receipt.identity,'worker')
      }
      return 'ok'
    },{cwd,serviceRequest:async()=>{
      if (++reads===2 && revoke==='during') remove()
      return githubState({head,ci:reads===1?'PENDING':'SUCCESS'})
    }})
    const remove=()=>f.ws.db.run("DELETE FROM project_folders WHERE projectId='example' AND path=?",sibling)
    connectGitHub(f)
    f.ws.db.run("INSERT INTO projects(id,name) VALUES('example','产品')")
    f.ws.db.run("INSERT INTO chat_projects(chatId,projectId,cwd) VALUES(?,'example',?)",f.home,cwd)
    f.ws.db.run("INSERT INTO project_folders VALUES('example',?,0),('example',?,1)",cwd,sibling)
    await f.send('确认服务端格式')
    await f.drain()
    await f.restart()
    if (revoke==='before') remove()
    f.ws.db.run('UPDATE orchestration_pr_watches SET nextCheck=0')
    await f.ws.workers.checkPullRequests()
    await f.drain()
    assert.equal(f.ws.db.required('SELECT event FROM orchestration_pr_watches').event,revoke==='never'?'ci_passed':'revoked')
    // A live green result receives a final independent read before publication.
    assert.equal(reads,revoke==='before'?1:revoke==='during'?2:3)
    assert.equal(stage,revoke==='never'?3:2)
  })

for (const change of ['commit','branch','repository','after receipt','missing legacy receipt'] as const)
  test('a read-only Worker cannot certify Git facts first seen after its report · '+change,async t=>{
    const cwd=await repository(t)
    const original=git(cwd,'rev-parse','HEAD')
    let stage=0,dispatchId='',taskId='',itemId='',reads=0
    const f=await managerFixture(t,async turn=>{
      if (worker(turn)) {
        await done(turn,'核对了 '+original)
        if (change==='after receipt') git(cwd,'commit','--allow-empty','-qm','changed before adapter exit')
      } else if (++stage===1) {
        itemId=id((await item(turn,{action:'create',title:'核对已交付的提交'})).id)
        const start=await action(turn,'worker_start',{itemId,spec:'核对当前提交',evidenceSource:'github'})
        taskId=id(start.taskId)
        dispatchId=id(start.dispatchId)
      } else {
        if (change==='missing legacy receipt') f.ws.db.run('DELETE FROM orchestration_report_heads WHERE dispatchId=?',dispatchId)
        if (change==='commit') git(cwd,'commit','--allow-empty','-qm','unrelated commit')
        if (change==='branch') git(cwd,'branch','-m','other')
        if (change==='repository') git(cwd,'remote','set-url','origin','https://github.com/Other/Demo.git')
        const pr=change==='repository'?'other/demo#79':'example/demo#79'
        await assert.rejects(invoke(turn,'bot_work_pr',{dispatchId,pr}),/提交|交付|报告|版本/)
        await assert.rejects(invoke(turn,'automations_watch_pr',{dispatchId,pr}),/提交|交付|报告|版本/)
        await action(turn,'worker_read',{dispatchId})
        await assert.rejects(action(turn,'task_review',{taskId,dispatchId,verdict:'accept',reason:'旧回报'}),/PR/)
        const check=await action(turn,'run_check')
        assert.equal(check.complete,false)
        assert.equal(rows(check.unfinished)[0]?.next,'inspect_pr')
      }
      return 'ok'
    },{cwd,serviceRequest:async()=>{
      reads++
      return githubState({head:git(cwd,'rev-parse','HEAD'),branch:git(cwd,'branch','--show-current'),
        repository:change==='repository'?'other/demo':'example/demo',ci:'SUCCESS'})
    }})
    connectGitHub(f)
    await f.send()
    await f.drain()
    assert.equal(stage,2)
    assert.equal(reads,0)
    assert.deepEqual(f.ws.db.all('SELECT * FROM orchestration_worker_prs'),[])
    assert.notEqual(f.ws.botProfiles.items.get(f.lead,itemId).status,'done')
  })

test('a successful continuation supersedes only the prior Git version and retains historical evidence',async t=>{
  const cwd=await repository(t)
  let head=git(cwd,'rev-parse','HEAD')
  let stage=0,dispatchId='',first='',itemId='',runId='',ci='PENDING'
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) await done(turn,'核对了 '+head)
    else if (++stage===1) {
      itemId=id((await item(turn,{action:'create',title:'二次交付'})).id)
      const start=await action(turn,'worker_start',{itemId,spec:'检查 GitHub',evidenceSource:'github'})
      first=dispatchId=id(start.dispatchId)
      runId=id(start.runId)
    } else if (stage===2 || stage===5) {
      assert.equal((await invoke(turn,'automations_watch_pr',{dispatchId,pr:'example/demo#79'})).identity,'worker')
    } else if (stage===4) {
      await action(turn,'run_use',{runId})
      dispatchId=id((await action(turn,'send',{to:'dispatch:'+first,body:'核验新的提交'})).dispatchId)
    } else {
      const {taskId}=await action(turn,'worker_read',{dispatchId})
      const review=await action(turn,'task_review',{taskId,dispatchId,verdict:'accept',reason:'检查通过'})
      assert.equal(review.status,'completed')
      assert.equal((await action(turn,'run_check')).readyToClose,true)
      if (stage===6) {
        const {db}=f.ws
        assert.equal(db.all('SELECT * FROM orchestration_reviews').length,2)
        const {digest}=db.required<{digest:string}>('SELECT digest FROM orchestration_evidence WHERE dispatchId=?',first)
        db.run("UPDATE orchestration_evidence SET digest='invalid' WHERE dispatchId=?",first)
        assert.equal((await action(turn,'run_check')).readyToClose,false)
        db.run('UPDATE orchestration_evidence SET digest=? WHERE dispatchId=?',digest,first)
        db.run('UPDATE orchestration_dispatches SET priorId=NULL WHERE id=?',dispatchId)
        assert.equal((await action(turn,'run_check')).readyToClose,false)
        db.run('UPDATE orchestration_dispatches SET priorId=? WHERE id=?',first,dispatchId)
        const current=await item(turn,{action:'get',itemId})
        await item(turn,{action:'update',itemId,status:'done',version:current.version,note:'新提交已通过复核'})
        assert.equal((await action(turn,'run_check')).complete,true)
      }
    }
    return 'ok'
  },{cwd,serviceRequest:async()=>githubState({head,ci})})
  connectGitHub(f)
  for (const message of ['核实提交','继续核验新版本']) {
    await f.send(message)
    await f.drain()
    ci='SUCCESS'
    f.ws.db.run('UPDATE orchestration_pr_watches SET nextCheck=0')
    await f.ws.workers.checkPullRequests()
    await f.drain()
    if (stage===3) {
      await f.restart()
      git(cwd,'commit','--allow-empty','-qm','follow-up')
      head=git(cwd,'rev-parse','HEAD')
      ci='PENDING'
    }
  }
  assert.equal(stage,6)
  assert.equal(f.ws.botProfiles.items.get(f.lead,itemId).status,'done')
})

test('a shared item never makes one explicitly addressed PR an alias for its sibling',async t=>{
  let stage=0,client='',server=''
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) await done(turn)
    else if (++stage===1) {
      const itemId=id((await item(turn,{action:'create',title:'两个仓库'})).id)
      await item(turn,{action:'link',itemId,refs:['example/client#79','example/server#79']})
      const start=(name:string)=>action(turn,'worker_start',{itemId,spec:'检查 '+name,workRef:'pr:example/'+name+'#79'})
      client=id((await start('client')).dispatchId)
      server=id((await start('server')).dispatchId)
    } else if (stage===2) {
      const pending=rows((await action(turn,'run_check')).unfinished)
      assert.equal(pending.length,2)
      for (const {taskId,dispatchId} of pending) {
        await action(turn,'worker_read',{dispatchId})
        await action(turn,'task_review',{taskId,dispatchId,verdict:'accept',checks:[{criterion:1,evidenceIndex:1,quote:'line 27',reason:'已核对第 27 行'}],reason:'已分别核对仓库报告'})
      }
    } else if (stage===3) {
      const work=rows((await invoke(turn,'bot_work_list')).work)
      assert.equal(work.find(w=>w.dispatchId===client)?.canContinue,false)
      assert.deepEqual(work.find(w=>w.dispatchId===server)?.pullRequests,['example/server#79'])
      const selected=rows((await invoke(turn,'bot_work_list',{workRef:'pr:example/server#79'})).work)
      assert.deepEqual(selected.map(w=>w.dispatchId),[server])
      await assert.rejects(action(turn,'send',{to:'dispatch:'+client,body:'检查服务端'}),/续办|派发/)
      assert.equal((await action(turn,'send',{to:'dispatch:'+server,body:'检查服务端'})).priorDispatchId,server)
    } else {
      const pending=rows((await action(turn,'run_check')).unfinished)
      assert.equal(pending.length,1)
      const {taskId,dispatchId}=pending[0]!
      assert.equal(pending[0]?.status,'awaiting_acceptance')
      await action(turn,'worker_read',{dispatchId})
      await action(turn,'task_review',{taskId,dispatchId,verdict:'accept',checks:[{criterion:1,evidenceIndex:1,quote:'line 27',reason:'已核对第 27 行'}],reason:'只核实此次服务端的回报'})
    }
    return 'ok'
  })
  await f.send('检查两仓')
  await f.drain()
  await f.send('请继续检查 https://github.com/example/server/pull/79')
  await f.drain()
  assert.equal(stage,4)
  assert.equal(f.jobs().length,3)
})

for (const automatic of [false,true]) test('a real worktree survives a failed check, rework of the same task and a new passing commit · auto='+automatic,async t=>{
  const cwd=await repository(t)
  let stage=0,dispatchId='',taskId='',itemId='',branch='',head='',ci='PENDING',first=''
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) {
      git(turn.cwd,'commit','--allow-empty','-qm','trial '+stage)
      head=git(turn.cwd,'rev-parse','HEAD')
      branch=git(turn.cwd,'branch','--show-current')
      await done(turn,'提交 '+head)
    } else if (++stage===1) {
      itemId=id((await item(turn,{action:'create',title:'两次构建'})).id)
      const start=await decide(f.ws,turn,action(turn,'worker_start',{itemId,spec:'修复',mode:'implement',evidenceSource:'github'}),true)
      dispatchId=id(start.dispatchId)
      taskId=id(start.taskId)
    } else if (stage===2 || stage===4) {
      if (!automatic || stage===2)
        assert.equal((await invoke(turn,'automations_watch_pr',{dispatchId,pr:'example/demo#79'})).head,head)
      if (stage===2) first=head
      else assert.notEqual(head,first)
    } else {
      const {version}=await action(turn,'worker_read',{dispatchId})
      const review={dispatchId,taskId,version,verdict:'accept',reason:'通过'}
      if (stage===3) {
        await assert.rejects(action(turn,'task_review',review),/PR/)
        await action(turn,'task_review',{...review,verdict:'rework',reason:'CI 未通过'})
        ci='PENDING'
        const retry=await decide(f.ws,turn,action(turn,'send',{to:'dispatch:'+dispatchId,body:'针对失败修正，交付新提交'}),true)
        assert.equal(retry.taskId,taskId)
        dispatchId=id(retry.dispatchId)
      } else {
        assert.equal((await action(turn,'task_review',review)).status,'completed')
        const current=await item(turn,{action:'get',itemId})
        await item(turn,{action:'update',version:current.version,itemId,status:'done',note:'复核成功'})
        assert.equal((await action(turn,'run_check')).complete,true)
      }
    }
    return 'ok'
  },{cwd,serviceRequest:async()=>githubState({head,ci,branch})})
  connectGitHub(f)
  await f.send('核实 PR 并跟进交付')
  await f.drain()
  for (const outcome of ['FAILURE','SUCCESS']) {
    await f.restart()
    ci=outcome
    if (automatic && ci==='SUCCESS') {
      const records=f.ws.db.all('SELECT dispatchId,event,expiresAt FROM orchestration_pr_watches ORDER BY rowid')
      assert.equal(records.length,2)
      assert.equal(records[1]?.dispatchId,dispatchId)
      assert.equal(records[0]?.expiresAt,records[1]?.expiresAt)
      assert.equal(records[1]?.event,null)
    }
    f.ws.db.run('UPDATE orchestration_pr_watches SET nextCheck=0')
    await f.ws.workers.checkPullRequests()
    await f.drain()
  }
  assert.equal(stage,5)
  assert.equal(f.jobs().length,2)
  assert.equal(new Set(f.turns.filter(worker).map(r=>r.bot.id)).size,1)
  assert.equal(f.ws.botProfiles.items.get(f.lead,itemId).status,'done')
})

test('discover proposes a matching workspace PR without claiming it or starting a watch',async t=>{
  const cwd=await repository(t)
  const head=git(cwd,'rev-parse','HEAD')
  let stage=0,dispatchId='',reads=0
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) await done(turn)
    else if (++stage===1) {
      await item(turn,{action:'create',title:'发版'})
      dispatchId=id((await action(turn,'worker_start',{spec:'核对交付'})).dispatchId)
    } else {
      const check=await action(turn,'run_check',{discover:true})
      const [candidate]=rows(check.candidates)
      assert.equal(candidate?.pr,'example/demo#79')
      assert.deepEqual(candidate?.origins,['workspace'])
      assert.equal(candidate?.reportedHead,head)
      assert.equal(candidate?.status,'unconfirmed')
      assert.equal(check.readyToClose,false)
      assert.equal(f.ws.db.all('SELECT * FROM orchestration_worker_prs').length,0)
      assert.equal(f.ws.db.all('SELECT * FROM orchestration_pr_watches').length,0)
      await action(turn,'run_check',{discover:true})
      assert.equal(reads,2)
      const match=await invoke(turn,'bot_work_pr',{dispatchId,pr:candidate?.pr})
      assert.equal(match.head,head)
      const next=await action(turn,'run_check')
      assert.equal(rows(next.candidates)[0]?.status,'verified')
      assert.equal(next.readyToClose,false)
    }
    return '核对中'
  },{cwd,serviceRequest:async (_url,init)=>{
    reads++
    const {variables}=JSON.parse(String(init?.body))
    if (variables.number) return githubState({head})
    return Response.json({data:{repository:{nameWithOwner:'example/demo',pullRequests:{pageInfo:{hasNextPage:false},
      nodes:[{headRefName:'feature',headRefOid:head,headRepository:{nameWithOwner:'example/demo'},number:79,state:'OPEN'}]}}}})
  }})
  connectGitHub(f)
  await f.send()
  await f.drain()
  assert.equal(stage,2)
})
