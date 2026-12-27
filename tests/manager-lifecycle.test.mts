import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { action, decide, done, id, invoke, managerFixture, names, rows, worker } from './fixtures/project-manager.mts'

test('stopping a pending dispatch requires consent, preserves its sibling, and release preserves the archived report',async t=>{
  let stopped='',kept=''
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) {
      assert.match(turn.bot.name,/kept/)
      // Let the event coalescing window elapse while the retained job runs.
      // The caller already received the pending sibling's cancellation.
      await delay(180)
      await action(turn,'task_update',{note:'进度 1'})
      await done(turn,'核验通过')
      return '原生聊天不能泄露'
    }
    if (!turn.threadId) {
      stopped=id((await action(turn,'worker_start',{spec:'停止这项',name:'stopped'})).dispatchId)
      kept=id((await action(turn,'worker_start',{spec:'保留这项',name:'kept'})).dispatchId)
      assert.equal(rows((await action(turn,'worker_list')).workers).length,2)
      await assert.rejects(decide(f.ws,turn,action(turn,'worker_stop',{dispatchId:stopped}),false))
      assert.equal((await action(turn,'worker_show',{dispatchId:stopped})).state,'pending')
      await decide(f.ws,turn,action(turn,'worker_stop',{dispatchId:stopped}),true)
      await assert.rejects(action(turn,'worker_release',{dispatchId:kept}))
      return '等待保留项'
    }
    assert.doesNotMatch(turn.managerInstructions ?? '',/"wake":"progress"/)
    assert.equal((await action(turn,'worker_show',{dispatchId:stopped})).state,'cancelled')
    const read=await action(turn,'worker_read',{dispatchId:kept})
    const [report]=rows(read.reports)
    assert.equal(report?.taskId,read.taskId)
    assert.equal(report?.dispatchId,kept)
    assert.notEqual(id(report?.attemptId),kept)
    assert.match(JSON.stringify(read),/进度 1/)
    assert.match(JSON.stringify(read),/核验通过/)
    assert.ok(!JSON.stringify(read).includes('原生聊天不能泄露'))
    await decide(f.ws,turn,action(turn,'worker_release',{dispatchId:kept}),true)
    assert.match(JSON.stringify(await action(turn,'worker_read',{dispatchId:kept})),/核验通过/)
    return '已核实'
  })
  await f.send()
  await f.drain()
  assert.deepEqual(f.jobs().map(j=>j.state),['cancelled','succeeded'])
  assert.equal(f.ws.db.required('SELECT count(*) AS n FROM orchestration_wakes').n,0)
  assert.equal(f.used(),2)
})

test('a user-owned gate requires the real approval path and a newly closed preference blocks further admissions',async t=>{
  const f=await managerFixture(t,async turn=>{
    const run=await action(turn,'run_create',{objective:'产品决策'})
    const {taskId}=await action(turn,'task_create',{spec:'执行选项'})
    const {gateId}=await action(turn,'gate_create',{taskId,question:'是否授权？',requiresUser:true,options:['允许']})
    const resolve=()=>action(turn,'gate_resolve',{gateId,decision:'允许',allow:true,evidence:'提议'})
    await assert.rejects(action(turn,'gate_resolve',{gateId,decision:'允许',allow:true,evidence:'伪造',approvedBy:'user'}))
    await assert.rejects(decide(f.ws,turn,resolve(),false))
    assert.equal(rows((await action(turn,'task_list',{ready:true})).tasks).length,0)
    await decide(f.ws,turn,resolve(),true)
    assert.equal(rows((await action(turn,'gate_list')).gates)[0]?.resolvedBy,'user')
    assert.equal(rows((await action(turn,'task_list',{ready:true})).tasks).length,1)
    await f.ws.handle('botConfigure',{id:f.lead,proactiveDelegation:false})
    await assert.rejects(action(turn,'worker_start',{taskId}))
    await assert.rejects(action(turn,'run_use',{runId:run.runId}))
    await assert.rejects(action(turn,'send',{to:'bot:QA',type:'question',body:'禁止'}))
    return '未派出'
  })
  await f.send()
  await f.drain()
  assert.equal(f.used(),0)
  assert.equal(f.turns.length,1)
})

test('partial success does not mint new slots, and only the final public response can relay',async t=>{
  // Force an intermediate wake even on fast machines. The last delivery
  // waits for that wake rather than relying on scheduler timing.
  const progress=Promise.withResolvers<void>()
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) {
      if (turn.bot.name.endsWith('job7')) await Promise.race([progress.promise,delay(5000,undefined,{ref:false})])
      await done(turn,'报告 @Dev')
      return '报告 @QA'
    }
    if (turn.bot.name==='Lead' && !turn.threadId) {
      const run=await action(turn,'run_create',{objective:'上限'})
      for (let i=0;i<8;i++) await action(turn,'worker_start',{name:'job'+i,spec:'检查 '+i,requestId:'w'+i})
      await assert.rejects(action(turn,'worker_start',{spec:'超限'}))
      const result=await action(turn,'request_show',{requestId:'w0'})
      assert.ok(result.receipt)
      assert.equal(rows((await action(turn,'worker_list',{runId:run.runId})).workers).length,8)
      return '已发出 @QA'
    }
    assert.ok(!names(turn).includes('orchestration_worker_start'))
    if (turn.managerInstructions?.includes('"wake":"progress"')) {
      progress.resolve()
      assert.match(turn.managerInstructions,/即使.*仍须等待.*summary/)
      assert.equal((await action(turn,'run_check')).awaitSummary,true)
      return '内部跟进 @QA'
    }
    assert.equal((await action(turn,'run_check')).awaitSummary,false)
    return '已完成 @QA'
  })
  await f.send('@Lead 请核查',f.group)
  await f.drain()
  assert.equal(f.used(),8)
  const wakes=f.turns.filter(t=>t.managerInstructions?.includes('"wake":"progress"'))
  assert.ok(wakes.length>0 && wakes.length<8)
  assert.equal(f.turns.filter(worker).length,8)
  assert.equal(f.turns.length-wakes.length,10)
  assert.equal(f.ws.db.required("SELECT count(DISTINCT taskId) AS n FROM orchestration_wakes").n,wakes.length)
  assert.equal(f.ws.db.required("SELECT count(*) AS n FROM worker_dispatches WHERE role='summary'").n,1)
  assert.equal(f.ws.db.required("SELECT count(*) AS n FROM messages WHERE text='内部跟进 @QA'").n,0)
  assert.equal(f.ws.db.required("SELECT count(*) AS n FROM messages WHERE text='已完成 @QA'").n,1)
  assert.ok(!f.turns.some(t=>t.bot.id===f.qa || t.bot.id===f.dev))
})

test('workers and runs are not addressable by an unrelated chat or a changed account binding',async t=>{
  let runId='',dispatchId=''
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) {
      await done(turn)
      return ''
    }
    if (!runId) {
      const started=await action(turn,'worker_start',{spec:'私聊任务',requestId:'private'})
      runId=id(started.runId)
      dispatchId=id(started.dispatchId)
    } else if (turn.chatId===f.group || turn.account.identity==='different-user') {
      await assert.rejects(action(turn,'run_show',{runId}))
      await assert.rejects(action(turn,'worker_read',{dispatchId}))
      await assert.rejects(action(turn,'send',{to:'dispatch:'+dispatchId,body:'换聊天'}))
      assert.equal((await action(turn,'request_show',{requestId:'private'})).found,false)
      assert.deepEqual((await invoke(turn,'bot_work_list')).work,[])
    }
    return 'ok'
  })
  await f.send()
  await f.drain()
  await f.send('查一下进度',f.group)
  await f.drain()
  f.ws.db.run("UPDATE accounts SET identity='different-user' WHERE id='local'")
  await f.send('同一个账户记录被换绑后检查')
  await f.drain()
  assert.equal(f.turns.at(-1)?.account.identity,'different-user')
  assert.equal(f.jobs().length,1)
})

for (const stale of [false,true]) test('group consultation binds a fresh QA worker to the submitted Git artifact · stale='+stale,async t=>{
  const cwd=await realpath(await mkdtemp(join(tmpdir(),'boteam-manager-git-')))
  t.after(()=>rm(cwd,{force:true,recursive:true}))
  const git=(...args:string[])=>execFileSync('git',['-C',cwd,...args],{stdio:'pipe'})
  git('init','-q')
  await writeFile(join(cwd,'export.txt'),'original')
  git('add','export.txt')
  git('-c','user.name=Tests','-c','user.email=fixture@example.test','-c','commit.gpgSign=false','commit','-qm','base')
  let dispatchId='',writer='',questionId='',leadTurns=0,qaTurns=0,checked=0
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) {
      if (turn.bot.name.includes('edit')) {
        writer=turn.cwd
        assert.notEqual(writer,cwd)
        assert.equal(turn.permission,'ask')
        await writeFile(join(writer,'export.txt'),'modified')
        await writeFile(join(writer,'dirty.txt'),'untracked')
        await done(turn,'交付未提交补丁')
      } else {
        assert.equal(turn.cwd,writer)
        assert.equal(await readFile(join(turn.cwd,'dirty.txt'),'utf8'),'untracked')
        assert.equal(turn.threadId,null)
        assert.equal(turn.permission,'read-only')
        assert.ok(!names(turn).includes('orchestration_worker_start'))
        checked++
        await done(turn,'已核对完整补丁')
      }
      return '完成'
    }
    if (turn.bot.id===f.qa) {
      qaTurns++
      assert.equal(turn.permission,'read-only')
      assert.ok(!names(turn).includes('bot_list'))
      if (qaTurns===1) {
        await assert.rejects(action(turn,'worker_start',{spec:'不相关',for:'forged'}))
        await assert.rejects(action(turn,'worker_start',{spec:'扩大权限',for:questionId,mode:'implement'}))
        await assert.rejects(action(turn,'worker_start',{spec:'无效引用',for:questionId,mode:'review',artifactFrom:'forged'}))
        const start=await action(turn,'worker_start',{name:'inspect',spec:'核实补丁',for:questionId,mode:'review'})
        assert.equal(start.questionId,questionId)
        assert.equal(start.worktree,'dispatch:'+dispatchId)
        if (stale) await writeFile(join(writer,'dirty.txt'),'changed after grant')
        return '正在核对'
      }
      assert.ok(!names(turn).includes('orchestration_worker_start'))
      assert.match(turn.prompt,stale?/版本已经变化|失效/:/已核对完整补丁/)
      await action(turn,'reply',{messageId:questionId,body:stale?'必须重验':'共同版本核验通过'})
      return '已答复'
    }
    leadTurns++
    if (leadTurns===1) {
      await decide(f.ws,turn,action(turn,'worker_start',{name:'edit',spec:'修复导出',mode:'implement'}),true)
      dispatchId=f.jobs()[0]!.id
      return '已派出'
    }
    if (leadTurns===2) {
      const mail=await action(turn,'send',{to:'bot:QA',type:'question',body:'核验补丁，提供证据',artifactFrom:dispatchId})
      questionId=id(mail.messageId)
      return '已请 QA 验证'
    }
    assert.equal(qaTurns,2)
    assert.match(turn.prompt,stale?/必须重验/:/共同版本核验通过/)
    assert.doesNotMatch(turn.prompt,/正在核对|已答复/)
    assert.match(JSON.stringify(await action(turn,'inbox')),stale?/必须重验/:/共同版本核验通过/)
    return '已汇总'
  },{cwd})
  await f.send('@Lead 修好后由 QA 复核',f.group)
  await f.drain(!stale)
  assert.equal(leadTurns,3)
  assert.equal(checked,stale?0:1)
  assert.equal(f.used(),3)
  assert.deepEqual(f.jobs().map(j=>j.state),['succeeded',stale?'failed':'succeeded'])
  assert.equal(await readFile(join(cwd,'export.txt'),'utf8'),'original')
})

test('a malformed continuation never becomes a new dispatch and blocked tasks reserve their slots across runs',async t=>{
  const f=await managerFixture(t,async turn=>{
    if (turn.prompt.includes('当前计划仍有就绪')) {
      const open=rows((await action(turn,'run_check')).unfinished)
      assert.equal(open.length,8)
      assert.ok(open.every(task=>task.status==='ready'))
      await assert.rejects(action(turn,'task_create',{spec:'不能借提醒绕过额度'}),/额度/)
      return '待处理'
    }
    for (const to of ['dispatch:','dispatch:  ','dispatch:x'])
      await assert.rejects(action(turn,'send',{to,body:'不可新建'}))
    const tasks=[]
    for (let i=0;i<8;i++) {
      if (i%4===0) await action(turn,'run_create',{objective:'项目 '+i})
      const taskId=id((await action(turn,'task_create',{spec:'检查 '+i})).taskId)
      await action(turn,'task_update',{taskId,status:'blocked'})
      tasks.push(taskId)
    }
    await assert.rejects(action(turn,'task_create',{spec:'第九项'}),/额度/)
    for (const taskId of tasks) assert.equal((await action(turn,'task_update',{taskId,status:'ready'})).ready,true)
    return '待处理'
  })
  await f.send()
  await f.drain()
  assert.equal(f.used(),0)
  assert.equal(f.jobs().length,0)
})

test('a worker reusing its actual thread cannot recycle an earlier delivery receipt',async t=>{
  let first='',second='',attempts=0
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) {
      const report={to:'coordinator',type:'worker_done',body:'已检查',outcome:'succeeded',requestId:'done'}
      if (++attempts===2) {
        assert.ok(turn.threadId)
        await assert.rejects(action(turn,'send',report),/编号/)
        report.requestId='followup-done'
      }
      const accepted=await action(turn,'send',report)
      assert.equal(accepted.dispatchId,second || first)
      assert.deepEqual(await action(turn,'send',report),accepted)
    } else if (!first) first=id((await action(turn,'worker_start',{spec:'核对结果'})).dispatchId)
    else if (!second) second=id((await action(turn,'send',{to:'dispatch:'+first,body:'复查同一项'})).dispatchId)
    return '完成'
  })
  await f.send()
  await f.drain()
  assert.equal(attempts,2)
  assert.deepEqual(f.jobs().map(j=>j.state),['succeeded','succeeded'])
})

test('the two worker questions are shared by every dispatch for the logical task',async t=>{
  let asks=0,taskId='',dispatchId='',retried=false
  const f=await managerFixture(t,async turn=>{
    if (names(turn).includes('orchestration_reply')) {
      const [question]=rows((await action(turn,'inbox',{pending:true})).messages)
      await action(turn,'reply',{messageId:question?.messageId,body:'答复'})
    } else if (worker(turn)) {
      if (retried) {
        await assert.rejects(action(turn,'ask',{question:'第三问'}),/上限/)
        await done(turn,'按已有答复复查完毕')
      } else if (asks<2) await action(turn,'ask',{question:'范围 '+(++asks)})
      else await done(turn,'前置条件不满足','failed')
    } else if (!dispatchId) {
      const initial=await action(turn,'worker_start',{spec:'检查范围'})
      taskId=id(initial.taskId)
      dispatchId=id(initial.dispatchId)
    } else if (!retried) {
      retried=true
      await action(turn,'worker_start',{taskId,retryOf:dispatchId,changed:'补齐了条件'})
    }
    return '本轮结束'
  })
  await f.send()
  await f.drain()
  assert.equal(asks,2)
  assert.deepEqual(f.jobs().map(j=>j.state),['failed','succeeded'])
})

for (const legacy of [false,true]) test('version-bound verification requires a fresh dispatch even after a restart · legacy='+legacy,async t=>{
  const cwd=await realpath(await mkdtemp(join(tmpdir(),'boteam-manager-folder-')))
  t.after(()=>rm(cwd,{force:true,recursive:true}))
  const file=join(cwd,'export.txt')
  let checked=false
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) {
      assert.equal(turn.cwd,cwd)
      assert.equal(turn.threadId,null)
      if (turn.bot.name.includes('edit')) await writeFile(file,'delivered')
      else {
        assert.equal(turn.permission,'read-only')
        assert.equal(await readFile(file,'utf8'),'delivered')
        checked=true
      }
      if (legacy) {
        const dispatch=f.ws.db.required<{jobId:string;taskId:string}>(
          "SELECT jobId,taskId FROM worker_dispatches WHERE role='work' ORDER BY rowid DESC LIMIT 1")
        await invoke(turn,'worker_report',{taskId:dispatch.jobId,dispatchId:dispatch.taskId,
          type:'worker_done',outcome:'succeeded',body:'已完成'})
      } else await done(turn)
    } else if (!turn.threadId) {
      if (legacy) await invoke(turn,'worker_plan',{steps:[
        {key:'edit',task:'修复导出',mode:'implement'},
        {key:'check',task:'验证导出',mode:'verify',dependsOn:['edit'],artifactFrom:'edit'},
      ]})
      else await decide(f.ws,turn,action(turn,'worker_start',{name:'edit',spec:'修复导出',mode:'implement'}),true)
    } else if (!checked) {
      await action(turn,'worker_start',{spec:'验证导出',mode:'verify',artifactFrom:f.jobs()[0]!.id})
    } else if (turn.prompt.endsWith('再次核对交付')) {
      const [verify,writer]=rows((await invoke(turn,'bot_work_list')).work)
      assert.ok(verify?.version)
      assert.equal(verify.version,writer?.version)
      assert.equal(verify.canContinue,false)
      await assert.rejects(action(turn,'send',{to:'dispatch:'+verify.dispatchId,body:'复测'}),/续办/)
      await action(turn,'worker_start',{spec:'复测交付',mode:'verify',artifactFrom:writer?.dispatchId})
    } else if (f.jobs().length===3) assert.match(turn.prompt,/版本已经变化/)
    return '已核实'
  },{cwd})
  f.ws.adapters.codex!.managerTools=!legacy
  await f.send('使用 Worker 修复导出并验证')
  await f.drain()
  assert.ok(checked)
  f.ws.adapters.codex!.managerTools=true
  await f.restart()
  await writeFile(file,'changed')
  await f.send('再次核对交付')
  await f.drain(false)
  assert.deepEqual(f.jobs().map(j=>j.state),['succeeded','succeeded','failed'])
  assert.equal(new Set(f.jobs().map(j=>j.sessionId)).size,3)
  assert.equal(f.turns.filter(worker).length,2)
})
