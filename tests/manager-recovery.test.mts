import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { applyWorkspaceRestore, exportWorkspaceBackup, stageWorkspaceRestore } from '../desktop/settings-data.mts'
import { action, decide, done, id, invoke, managerFixture, names, rows, worker, type Turn } from './fixtures/project-manager.mts'

function untilCancelled(turn: Turn) {
  return new Promise<void>(resolve=>{
    if (turn.signal.aborted) resolve()
    else turn.signal.addEventListener('abort',()=>resolve(),{once:true})
  })
}

test('a committed unstarted manager dispatch and its MCP receipt survive restarts exactly once',async t=>{
  let start: Record<string,unknown>
  const request={spec:'检查恢复',requestId:'dispatch-a'}
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) {
      assert.ok(turn.prompt.includes('"dispatchId":"'+start.dispatchId+'"'))
      assert.ok(turn.prompt.includes('"taskId":"'+start.taskId+'"'))
      await done(turn,'已核验')
    } else if (!turn.threadId) start=await action(turn,'worker_start',request)
    else {
      assert.deepEqual((await action(turn,'request_show',{requestId:request.requestId})).receipt,start)
      assert.deepEqual(await action(turn,'worker_start',request),start)
      assert.match(turn.prompt,/已核验/)
    }
    return '恢复检查'
  })
  const queue=f.ws.queueTask.bind(f.ws)
  t.mock.method(f.ws,'queueTask',(...args:Parameters<typeof queue>)=>args[0].managed ? undefined : queue(...args))
  await f.send()
  await f.drain(false)
  assert.equal(f.turns.length,1)
  for (let i=0;i<2;i++) {
    await f.restart()
    await f.drain()
    assert.equal(f.turns.length,3)
    assert.deepEqual(f.jobs().map(j=>j.state),['succeeded'])
    assert.equal(f.used(),1)
  }
})

for (const tampered of [false,true]) test('upgrading an unstarted P4 manager reservation checks the entire persisted prompt · '+
  (tampered?'modified':'original'),async t=>{
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) {
      assert.match(turn.managerInstructions ?? '',/verification/)
      await done(turn,'已复核旧任务')
    } else if (!turn.threadId) await action(turn,'worker_start',{spec:'升级前的核验',mode:'verify'})
    else if (!tampered) assert.match(turn.prompt,/已复核旧任务/)
    return '升级检查'
  })
  const queue=f.ws.queueTask.bind(f.ws)
  t.mock.method(f.ws,'queueTask',(...args:Parameters<typeof queue>)=>args[0].managed ? undefined : queue(...args))
  await f.send()
  await f.drain(false)
  assert.equal(f.turns.length,1)
  const job=f.jobs()[0]!
  const {taskId,runId,attemptId}=f.ws.db.required<{taskId:string;runId:string;attemptId:string}>(`
    SELECT d.taskId,t.runId,a.taskId AS attemptId FROM orchestration_dispatches d
    JOIN orchestration_tasks t ON t.id=d.taskId JOIN worker_dispatches a ON a.jobId=d.id WHERE d.id=?`,job.id)
  const prompt='只在当前工作区执行所列步骤。只读执行。用 orchestration_send 给 coordinator 发送 worker_done，报告实际结果和依据。\n'+
    JSON.stringify({runId,taskId,dispatchId:job.id,attemptId,depth:job.depth,spec:'升级前的核验',mode:'verify'})
  f.ws.db.run('UPDATE worker_dispatches SET prompt=? WHERE taskId=?',prompt+(tampered?'\n额外指令':''),attemptId)
  f.ws.db.db.exec(`DROP TABLE orchestration_wakes;
    DROP TABLE orchestration_dispatch_sources;
    DROP TABLE orchestration_reviews;
    DROP TABLE orchestration_criteria;
    DROP TABLE orchestration_folders;
    DROP TABLE orchestration_run_scopes;
    DROP INDEX collaboration_contact;
    CREATE UNIQUE INDEX collaboration_contact ON collaboration_turns(rootId,actorId) WHERE kind<>'return';`)
  for (let i=0;i<2;i++) {
    await f.restart()
    await f.drain(false)
    assert.deepEqual(f.jobs().map(j=>j.state),[tampered?'failed':'succeeded'])
    assert.equal(f.turns.filter(worker).length,tampered?0:1)
    assert.equal(f.used(),1)
  }
})

test('a worker which reported before crashing cannot complete its dependency or be automatically redelivered',async t=>{
  const reported=Promise.withResolvers<void>()
  let taskId='',dispatchId=''
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) {
      await done(turn,'不可采信的成功报告')
      reported.resolve()
      await untilCancelled(turn)
    } else if (!taskId) {
      const initial=await action(turn,'worker_start',{spec:'检查崩溃'})
      taskId=id(initial.taskId)
      dispatchId=id(initial.dispatchId)
      await action(turn,'task_create',{spec:'依赖下一步',deps:[taskId]})
    } else {
      assert.doesNotMatch(turn.prompt,/不可采信的成功报告/)
      assert.deepEqual(rows((await action(turn,'task_list')).tasks).map(task=>task.status),['failed','blocked'])
      assert.deepEqual((await action(turn,'worker_read',{dispatchId})).reports,[])
      assert.deepEqual((await action(turn,'inbox')).messages,[])
      await assert.rejects(action(turn,'worker_start',{taskId,retryOf:dispatchId,changed:'再次登录'}))
    }
    return '恢复检查'
  })
  await f.send()
  await reported.promise
  await f.restart()
  await f.drain(false)
  assert.equal(f.turns.length,3)
  assert.deepEqual(f.jobs().map(j=>j.state),['failed'])
})

test('stopping the root cancels all active and pending workers, blocks stale reports and prevents further wakes',async t=>{
  const executing=Promise.withResolvers<Turn>()
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) {
      executing.resolve(turn)
      await untilCancelled(turn)
    } else {
      for (const spec of ['工作 A','工作 B']) await action(turn,'worker_start',{spec})
    }
    return '本轮结束'
  },{concurrency:1})
  await f.send()
  const current=await executing.promise
  const parent=f.ws.db.required<{parentTaskId:string}>('SELECT parentTaskId FROM worker_batches').parentTaskId
  f.ws.cancel(parent)
  await f.drain(false)
  await assert.rejects(done(current,'迟到的报告'))
  assert.deepEqual(f.jobs().map(j=>j.state),['cancelled','cancelled'])
  assert.equal(f.ws.db.required('SELECT stopped FROM collaboration_roots').stopped,1)
  assert.equal(f.ws.db.required('SELECT count(*) AS n FROM orchestration_messages').n,0)
  await f.restart()
  await f.drain(false)
  assert.equal(f.turns.length,2)
})

test('automatic recovery cannot start a reserved worker after the original owner disables delegation',async t=>{
  const f=await managerFixture(t,async turn=>{
    assert.ok(!worker(turn))
    if (!turn.threadId) await action(turn,'worker_start',{spec:'尚未启动'})
    else assert.ok(!names(turn).includes('orchestration_worker_start'))
    return '处理完毕'
  })
  const queue=f.ws.queueTask.bind(f.ws)
  t.mock.method(f.ws,'queueTask',(...args:Parameters<typeof queue>)=>args[0].managed ? undefined : queue(...args))
  await f.send()
  await f.drain(false)
  await f.ws.handle('botConfigure',{id:f.lead,proactiveDelegation:false})
  await f.restart()
  await f.drain(false)
  assert.deepEqual(f.jobs().map(j=>j.state),['failed'])
  assert.equal(f.turns.filter(worker).length,0)
})

test('three failed launches for the same Task trip the breaker even after changing the proposed conditions',async t=>{
  let taskId='',retryOf='',failures=0
  const f=await managerFixture(t,async turn=>{
    assert.ok(!worker(turn))
    if (!taskId) {
      const operation=action(turn,'worker_start',{spec:'修复文件',mode:'implement'})
      await decide(f.ws,turn,operation,true)
      const start=await operation
      taskId=id(start.taskId)
      retryOf=id(start.dispatchId)
    } else {
      const retry=action(turn,'worker_start',{taskId,retryOf,mode:'implement',changed:'已更换条件 '+failures})
      if (failures>=3) await assert.rejects(retry,/三次/)
      else {
        await decide(f.ws,turn,retry,true)
        retryOf=id((await retry).dispatchId)
      }
    }
    return '正在核实'
  })
  const claim=f.ws.claimNativeTurn.bind(f.ws)
  t.mock.method(f.ws,'claimNativeTurn',(...args:Parameters<typeof claim>)=>{
    if (args[1].startsWith('worker:')) {
      failures++
      throw new Error('模拟启动失败')
    }
    return claim(...args)
  })
  await f.send()
  await f.drain(false)
  assert.equal(failures,3)
  assert.equal(f.used(),3)
  assert.equal(f.turns.length,4)
})

test('a portable backup retains public history without restoring live orchestration or thread authority',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'boteam-p4-backup-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) await done(turn,'Worker 证据')
    else if (!turn.threadId) await action(turn,'worker_start',{spec:'测试备份'})
    return '可移植的交付摘要'
  },{concurrency:2})
  await f.send()
  await f.drain()
  const {items}=f.ws.botProfiles
  const {id:itemId}=items.create({botId:f.lead,chatId:f.home,title:'检查交付与参考链接'})
  for (const [i,purpose] of (['reference','merge','delivery'] as const).entries())
    items.link({botId:f.lead,itemId,refs:['example/demo#'+(i+1)],purpose})
  const archive=join(dir,'history.boteam')
  await exportWorkspaceBackup(f.root,archive)
  await stageWorkspaceRestore(f.root,archive)
  await f.ws.close()
  await applyWorkspaceRestore(f.root)
  await f.restart()
  await f.drain()
  assert.equal(f.turns.length,3)
  assert.ok(f.ws.snapshot().messages.some(m=>m.text==='可移植的交付摘要'))
  assert.equal(f.ws.db.required("SELECT json_extract(config,'$.workerConcurrency') AS n FROM bot_profiles WHERE botId=?",f.lead).n,2)
  const restored=f.ws.botProfiles.items.get(f.lead,itemId)
  assert.deepEqual(restored.links.map(l=>l.kind==='pr' && [l.ref,l.purpose]),
    [['example/demo#1','reference'],['example/demo#2','merge'],['example/demo#3','delivery']])
  assert.deepEqual(f.ws.db.all('PRAGMA foreign_key_check'),[])
  for (const table of ['worker_jobs','worker_sessions','orchestration_sessions','orchestration_runs','orchestration_tasks',
    'orchestration_dispatches','orchestration_messages','orchestration_requests','orchestration_artifacts',
    'orchestration_wakes','orchestration_dispatch_sources','orchestration_reviews','orchestration_criteria',
    'orchestration_folders','orchestration_run_scopes','orchestration_run_items','orchestration_coordination',
    'orchestration_pr_watches','orchestration_followups','orchestration_requirements','orchestration_report_reads',
    'orchestration_evidence','orchestration_proof_sources','orchestration_independent_checks',
    'orchestration_worker_prs','orchestration_pr_repairs','orchestration_task_work'])
    assert.equal(f.ws.db.required('SELECT count(*) AS n FROM '+table).n,0,table)
  assert.equal(f.ws.db.required("SELECT count(*) AS n FROM threads WHERE botId LIKE 'worker:%'").n,0)
})

for (const operation of ['stop','abandon']) test('control a running dispatch from the next user request · '+operation,async t=>{
  const executing=Promise.withResolvers<Turn>(),finish=Promise.withResolvers<void>()
  let dispatchId='',handled=false
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) {
      executing.resolve(turn)
      await Promise.race([finish.promise,untilCancelled(turn)])
      await assert.rejects(done(turn,'不要采纳'))
    } else if (!dispatchId) {
      dispatchId=id((await action(turn,'worker_start',{spec:'等待明确决定'})).dispatchId)
    } else if (turn.prompt.endsWith('终止这次工作')) {
      try {
        const prior=rows((await invoke(turn,'bot_work_list')).work).find(row=>row.dispatchId===dispatchId)
        assert.equal(prior?.status,'running')
        await decide(f.ws,turn,action(turn,'worker_'+operation,{dispatchId}),true)
        const info=await action(turn,'worker_show',{dispatchId})
        assert.ok(operation==='stop'?['stopping','stopped'].includes(id(info.control)):info.control==='abandoned')
        assert.equal((await executing.promise).signal.aborted,operation==='stop')
        handled=true
      } finally {finish.resolve()}
    }
    return '状态已更新'
  })
  await f.send()
  await executing.promise
  await f.send('终止这次工作')
  await f.drain(false)
  assert.ok(handled)
  assert.deepEqual(f.jobs().map(j=>j.state),['cancelled'])
  assert.equal(f.ws.db.required('SELECT count(*) AS n FROM orchestration_messages').n,0)
})

for (const kind of ['question','handoff','relay','new-binding']) test('a queued group contact revalidates its grant before launch · '+kind,async t=>{
  const f=await managerFixture(t,async turn=>{
    if (turn.bot.id!==f.lead) return '不应启动'
    if (!turn.threadId && kind!=='relay') await action(turn,'send',{to:'bot:QA',type:kind==='handoff'?kind:'question',body:'核对这一步'})
    return kind==='relay'?'请 @QA 协助':'已安排'
  })
  const queue=f.ws.queueTask.bind(f.ws)
  let queued:Parameters<typeof queue>|undefined
  t.mock.method(f.ws,'queueTask',(...args:Parameters<typeof queue>)=>{
    if (args[0].bot.id!==f.qa) return queue(...args)
    queued=args
    return undefined
  })
  await f.send('这个情况怎么看',f.group)
  await f.drain(false)
  assert.ok(queued)
  if (kind==='new-binding') f.ws.db.run("UPDATE orchestration_messages SET targetBinding='previous' WHERE targetId=?",queued[0].id)
  else await f.ws.handle('botSetGroupReply',{id:f.group,replyMode:{
    kind:'bot',botId:f.lead,autoRelay:kind!=='relay',proactiveDelegation:kind==='relay',
  }})
  queue(...queued)
  await f.drain(false)
  assert.equal(f.turns.filter(turn=>turn.bot.id===f.qa).length,0)
  assert.equal(f.ws.db.required('SELECT ownerId FROM collaboration_roots').ownerId,f.lead)
  assert.equal(f.ws.db.required('SELECT status FROM tasks WHERE id=?',queued[0].id).status,'failed')
})

test('receipts for claimed messages stay with the original actor and run after a restart',async t=>{
  const held=Promise.withResolvers<void>()
  let checkId='',handled=false
  const f=await managerFixture(t,async turn=>{
    if (turn.bot.id===f.qa) {
      const [q]=rows((await action(turn,'inbox',{pending:true})).messages)
      await action(turn,'reply',{messageId:q?.messageId,body:'已覆盖临界值'})
      return '原生会话中的无关内容'
    }
    if (!turn.threadId) {
      const {runId}=await action(turn,'run_create',{objective:'测试覆盖率'})
      await action(turn,'send',{to:'bot:QA',type:'question',body:'查一下',runId})
      await action(turn,'run_create',{objective:'另一项目'})
      return '等待'
    }
    const result=await action(turn,'check',{requestId:'claim'})
    checkId=id(result.requestId)
    const [answer]=rows(result.messages)
    assert.equal(answer?.body,'已覆盖临界值')
    assert.notEqual(answer?.runId,(await action(turn,'run_current')).runId)
    assert.match(turn.prompt,/已覆盖临界值/)
    assert.doesNotMatch(turn.prompt,/原生会话中的无关内容/)
    handled=true
    held.resolve()
    await untilCancelled(turn)
    return '不应复投'
  })
  await f.send('咨询覆盖率',f.group)
  await Promise.race([held.promise,f.drain(false)])
  assert.ok(handled)
  await f.restart()
  await f.drain(false)
  assert.equal(f.turns.length,3)
  const saved=f.ws.db.required<{sourceId:string;receipt:string}>(
    "SELECT sourceId,receipt FROM orchestration_requests WHERE operation='check' AND requestId=?",checkId)
  assert.match(saved.receipt,/已覆盖临界值/)
  assert.equal(f.ws.db.required("SELECT consumedBy FROM orchestration_messages WHERE type='reply'").consumedBy,saved.sourceId)
})

test('the next user request can queue a follow-up behind an active worker on its verified thread',async t=>{
  const running=Promise.withResolvers<void>(),release=Promise.withResolvers<void>()
  let original='',followup='',crossed=false,thread='',finished=false
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) {
      if (!turn.threadId) {
        thread=f.ws.db.required<{threadId:string}>('SELECT threadId FROM threads WHERE botId=?',turn.bot.id).threadId
        running.resolve()
        await Promise.race([release.promise,untilCancelled(turn)])
        await done(turn,'第一份证据')
        finished=true
      } else {
        assert.equal(turn.threadId,thread)
        assert.equal(finished,true)
        assert.match(turn.prompt,/复查日志/)
        await done(turn,'复查已结束')
        crossed=true
      }
    } else if (!original) {
      original=id((await action(turn,'worker_start',{spec:'检查日志'})).dispatchId)
    } else if (turn.prompt.endsWith('在原任务上继续')) {
      try {
        const result=await action(turn,'send',{to:'dispatch:'+original,body:'复查日志'})
        followup=id(result.dispatchId)
        assert.equal(result.delivery,'queued')
        assert.equal(result.priorDispatchId,original)
        assert.notEqual(followup,original)
        assert.equal(f.turns.filter(worker).length,1)
      } finally {release.resolve()}
    }
    return '已收到'
  })
  await f.send()
  await running.promise
  await f.send('在原任务上继续')
  await f.drain()
  assert.equal(crossed,true)
  assert.deepEqual(f.jobs().map(j=>j.state),['succeeded','succeeded'])
  assert.equal(f.turns.filter(worker).length,2)
})

test('each parent answer only claims its own child question when siblings ask in parallel',async t=>{
  let replies=0
  const f=await managerFixture(t,async turn=>{
    if (names(turn).includes('orchestration_reply')) {
      const inbox=rows((await action(turn,'inbox',{pending:true})).messages)
      assert.equal(inbox.length,1)
      assert.ok(turn.prompt.includes(id(inbox[0]?.messageId)))
      assert.deepEqual((await action(turn,'request_show',{requestId:'private-command'})).found,false)
      await action(turn,'reply',{messageId:inbox[0]?.messageId,body:'只读核实'})
      replies++
    } else if (worker(turn)) {
      if (turn.threadId) await done(turn)
      else await action(turn,'ask',{question:'本项范围 '+turn.bot.name})
    } else if (!turn.threadId) {
      await action(turn,'worker_start',{spec:'核对日志',requestId:'private-command'})
      await action(turn,'worker_start',{spec:'核对数据'})
    }
    return '已处理'
  })
  await f.send()
  await f.drain()
  assert.equal(replies,2)
  assert.deepEqual(f.jobs().map(j=>j.state),['succeeded','succeeded'])
})

test('an old unstarted worker_plan recovers with only legacy tools after adding the orchestration tables',async t=>{
  let old=true
  const f=await managerFixture(t,async turn=>{
    if (old) {
      assert.equal(turn.managerInstructions,undefined)
      assert.ok(!names(turn).some(name=>name.startsWith('orchestration_')))
      if (!turn.threadId && !worker(turn))
        await invoke(turn,'worker_plan',{steps:[{key:'legacy',task:'升级之前的任务'}]})
      else if (worker(turn)) {
        const queued=f.ws.db.required<{jobId:string;taskId:string}>("SELECT jobId,taskId FROM worker_dispatches WHERE role='work'")
        await invoke(turn,'worker_report',{taskId:queued.jobId,dispatchId:queued.taskId,
          type:'worker_done',outcome:'succeeded',body:'旧任务完成'})
      } else assert.match(turn.prompt,/旧任务完成/)
    } else {
      assert.ok(names(turn).includes('bot_list'))
      assert.ok(!names(turn).includes('worker_plan'))
    }
    return '升级检查'
  })
  const adapter=f.ws.adapters.codex!
  adapter.managerTools=false
  const queue=f.ws.queueTask.bind(f.ws)
  t.mock.method(f.ws,'queueTask',(...args:Parameters<typeof queue>)=>args[0].managed ? undefined : queue(...args))
  await f.send('使用 Worker 调查日志')
  await f.drain(false)
  assert.equal(f.jobs().length,1)
  assert.equal(f.turns.length,1)
  // Reproduce the old on-disk schema in this one disposable test profile.
  // Keep the legacy worker rows and native reservation exactly as persisted.
  f.ws.db.db.exec(`DROP VIEW worker_session_jobs;
    DROP TABLE orchestration_artifacts;
    DROP TABLE orchestration_messages;
    DROP TABLE orchestration_requests;
    DROP TABLE orchestration_sessions;
    DROP TABLE orchestration_notes;
    DROP TABLE orchestration_dispatches;
    DROP TABLE orchestration_dependencies;
    DROP TABLE orchestration_gates;
    DROP TABLE orchestration_tasks;
    DROP TABLE orchestration_runs;`)
  adapter.managerTools=true
  await f.restart()
  await f.drain()
  assert.equal(f.turns.length,3)
  assert.deepEqual(f.jobs().map(j=>j.state),['succeeded'])
  assert.equal(f.ws.db.required('SELECT count(*) AS n FROM orchestration_dispatches').n,0)
  old=false
  await f.send('升级后的普通消息')
  await f.drain()
  assert.equal(f.turns.length,4)
})
