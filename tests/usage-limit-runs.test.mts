import { partial } from './fixtures/partial.mts'
import { fixtureAdapter } from './fixtures/agent-adapter.mts'
import type { AgentTask, QuotaWindow } from '../desktop/adapters/types.mts'
import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Workspace} from '../desktop/workspace.mts'
import {agyUsageStop,codexUsageStop, ClaudeUsageStop} from '../desktop/adapters/usage-limit-stop.mts'
import {nativeError} from '../desktop/adapters/codex-rpc.mts'

test('subscription cut requires a failed root turn, distinguish overload and all spent windows',()=>{
  const now = Date.now(), hour=3_600_000
  const spent = [1,2].map(h=>partial<QuotaWindow>({remainingPercent:0,resetsAt:now+h*hour}))
  assert.equal(codexUsageStop('usageLimitExceeded','',spent,now)!.resetsAt,now+2*hour)
  assert.equal(nativeError('429','other',spent).code,undefined)
  assert.equal(nativeError('failed','usageLimitExceeded',spent).code,'USAGE_LIMIT_REACHED')
  assert.equal(codexUsageStop('usageLimitExceeded','',[...spent,partial<QuotaWindow>({remainingPercent:0})],now)!.resetsAt,null)
  assert.equal(agyUsageStop('⚠ Individual quota reached. Resets in 2h30m0s.',true,now)!.resetsAt,now+2.5*hour)
  assert.equal(agyUsageStop('⚠ my app returned RESOURCE_EXHAUSTED',true,now),null)
  const tracker = new ClaudeUsageStop()
  tracker.observe({type:'rate_limit_event',rate_limit_info:{status:'allowed_warning',resetsAt:now/1000+1}})
  assert.equal(tracker.failure(partial({is_error:true,result:'HTTP 429',api_error_status:429})),null)
  tracker.observe({type:'assistant',parent_tool_use_id:'agent',api_error:'usage_limit_reached'})
  assert.equal(tracker.failure(partial({is_error:true,result:'HTTP 429',api_error_status:429})),null)
  tracker.observe({type:'rate_limit_event',rate_limit_info:{status:'rejected',rateLimitType:'five_hour',resetsAt:(now+hour)/1000}})
  tracker.observe({type:'assistant',api_error:'usage_limit_reached',error:'rate_limit'})
  assert.equal(tracker.failure(partial({is_error:true,result:'HTTP 429'}))!.resetsAt,now+hour)
  tracker.observe({type:'assistant',api_error:'server_busy',error:'rate_limit'})
  assert.equal(tracker.failure(partial({is_error:true,result:'HTTP 429',api_error_status:429})),null)
})

test('Claude infers the year of a January reset using the provider’s local December date', () => {
  const now = Date.parse('2027-01-01T04:15:00Z') // Still Dec 31 in Los Angeles.
  const reset = (when: string) => new ClaudeUsageStop().failure(partial({
    is_error: true, result: "You've hit your limit · resets " + when + ' (America/Los_Angeles)',
  }), now)!.resetsAt
  assert.equal(reset('Jan 1, 3am'), Date.parse('2027-01-01T11:00:00Z'))
  assert.equal(reset('Dec 31, 10pm'), Date.parse('2027-01-01T06:00:00Z'))
  assert.equal(reset('Jan 1, 2028, 3am'), null)
})

test('the completion check probes sparse quota records without scanning unrelated tasks', async t => {
  const { fixture } = await import('./fixtures/workspace-views.mts')
  const { ws, db } = await fixture(t, [400])
  const reads = t.mock.method(db, 'all')
  ws.usageLimits.refresh()
  const check = reads.mock.calls.find(call => call.arguments[0].includes('FROM usage_limit_runs'))
  assert.ok(check)
  const [sql, ...values] = check.arguments
  const plan = db.all<{detail: string}>('EXPLAIN QUERY PLAN ' + sql, ...values).map(row => row.detail)
  assert.ok(!plan.some(step => /^SCAN (t|tasks)\b/i.test(step)), plan.join('\n'))
  assert.deepEqual(check.result, [])

  // A historical record for a completed task must not become resumable.
  for (const id of ['t0-3', 't0-222']) {
    db.run(`INSERT INTO usage_limit_runs(taskId,threadId,cwd,chain,endedAt,context)
      VALUES(?,'thread','cwd',0,1,'{}')`, id)
  }
  db.run("UPDATE tasks SET status='quota' WHERE id='t0-222'")
  assert.deepEqual(db.all(sql, ...values).map(row => row.taskId), ['t0-222'])
  assert.equal(ws.usageLimits.cut('t0-3'), undefined)
  assert.equal(ws.usageLimits.cut('t0-222')!.replyId, 'r0-222')
})

test('the quota read stops forcing per-record lookups on large archives without dropping active waits', async t => {
  const { fixture } = await import('./fixtures/workspace-views.mts')
  const { ws, db } = await fixture(t, [700])
  const { mock } = t.mock.method(db, 'all')
  function refresh() {
    ws.usageLimits.refresh()
    const call = mock.calls.findLast(c => c.arguments[0].includes('FROM usage_limit_runs'))
    assert.ok(call)
    return { sql: call.arguments[0], ids: call.result!.map(row => (row as {taskId: string}).taskId).sort() }
  }
  db.run(`INSERT INTO usage_limit_runs(taskId,threadId,cwd,chain,endedAt,context)
    SELECT id,'thread','cwd',0,1,'{}' FROM tasks ORDER BY rowid LIMIT 512`)
  db.run("UPDATE tasks SET status='quota' WHERE id IN ('t0-2','t0-511','t0-512')")
  const small = refresh()
  assert.deepEqual(small.ids, ['t0-2','t0-511'])
  db.run(`INSERT INTO usage_limit_runs(taskId,threadId,cwd,chain,endedAt,context)
    VALUES('t0-512','thread','cwd',0,1,'{}')`)
  const large = refresh()
  assert.notEqual(large.sql, small.sql)
  assert.deepEqual(large.ids, ['t0-2','t0-511','t0-512'])
  db.run("DELETE FROM usage_limit_runs WHERE taskId='t0-2'")
  const reduced = refresh()
  assert.equal(reduced.sql, small.sql)
  assert.deepEqual(reduced.ids, ['t0-511','t0-512'])
})

test('a quota-stopped dispatch survives restart and finishes once in its original chat and item',async t=>{
  const root = await mkdtemp(join(tmpdir(),'boteam-quota-'))
  let botId: string, thread!: string, item, attempts=0, returns=0, ws: Workspace
  const adapter = fixtureAdapter({
    async run(scope: AgentTask) {
      scope.emit({type:'identity',key:scope.account.identity,value:'verified'})
      const session = scope.threadId || randomUUID()
      scope.emit({type:'session',value:session})
      if (scope.prompt.endsWith('dispatch a fixture')) {
        await scope.reviewDelegation!.request!({botId,task:'fixture worker'},'call-1')
      } else if (scope.bot.id===botId) {
        attempts++
        if (attempts===1) {
          thread=session
          const task = ws.db.get<{chatId: string; id: string}>("SELECT * FROM tasks WHERE botId=? AND status='running'",botId)
          item = ws.botProfiles.items.create(partial({botId,chatId:task!.chatId,taskId:task!.id,title:'test',status:'working'}))
          scope.emit({type:'text',value:'first part',itemId:'1'})
          throw codexUsageStop('usageLimitExceeded','',[partial<QuotaWindow>({remainingPercent:0,resetsAt:Date.now()+3_600_000})])
        }
        assert.equal(scope.threadId,thread)
        assert.equal(scope.prompt,'Continue where you left off.')
        scope.emit({type:'text',value:'finished',itemId:'1'})
      } else { returns++; scope.emit({type:'text',value:'received'}) }
    }
  })
  const open = ()=>new Workspace(partial({root,adapters:{codex:adapter},locate:async()=>({bin:process.execPath,source:root})}))
  const drain = async()=>{ while(ws.lanes.size) await Promise.all([...ws.lanes.values()]) }
  ws=open()
  t.after(async()=>{await ws.close();await rm(root,{recursive:true,force:true})})
  const accountId = await ws.handle('agentLaunchAccount',{provider:'codex'})
  botId=await ws.handle('createBot',{name:'Worker',accountId})
  const source=await ws.handle('createChat',{kind:'agent',provider:'codex'})
  await ws.handle('send',{chatId:source,text:'dispatch a fixture'})
  await drain()
  const [delivery]=ws.snapshot().botDelegations
  const id=delivery!.childTaskId
  assert.equal(delivery!.childStatus,'quota')
  assert.equal(delivery!.resumeTaskId,null)
  assert.equal(ws.botProfiles.items.get(botId,item!.id).status,'waiting')
  assert.equal(ws.botProfiles.items.get(botId,item!.id).activity.at(-1)!.actor,'usage_limit')
  const items = ws.botProfiles.items
  const manual = items.create({botId,chatId:delivery!.childChatId,taskId:id,title:'manual',status:'working'})
  ws.usageLimits.refresh()
  assert.equal(items.get(botId,manual.id).status,'waiting')
  items.update({botId,itemId:manual.id,status:'waiting',waitNote:'等待验收',actor:'user'})
  const mixed = items.create({botId,chatId:delivery!.childChatId,taskId:id,title:'also working',status:'working'})
  // A missing worker is unknown and may still be working.
  ws.db.run("INSERT INTO bot_item_links VALUES(?,'dispatch','unreadable-worker')",mixed.id)
  ws.usageLimits.refresh()
  assert.equal(items.get(botId,mixed.id).status,'working')
  await ws.close()
  ws=open()
  assert.equal(ws.usageLimits.cut(id)!.threadId,thread)
  // Advance the persisted reset to a due instant without waiting an hour.
  ws.db.run('UPDATE usage_limit_runs SET resetsAt=?,endedAt=? WHERE taskId=?',Date.now()-16_000,Date.now()-20_000,id)
  await Promise.all([ws.usageLimits.tick(),ws.usageLimits.tick()])
  await drain()
  const snap=ws.snapshot()
  assert.equal(attempts,2)
  assert.equal(returns,1)
  assert.deepEqual(snap.botDelegations.map(d=>d.childTaskId),[id])
  assert.equal(snap.botDelegations[0]!.childStatus,'done')
  assert.equal(snap.messages.find(m=>m.taskId===id)!.text,'first part\n\nfinished')
  assert.equal(snap.messages.find(m=>m.taskId===snap.botDelegations[0]!.resumeTaskId)!.chatId,source)
  assert.equal(ws.botProfiles.items.get(botId,item!.id).status,'working')
  assert.equal(ws.botProfiles.items.get(botId,manual.id).waitNote,'等待验收')
})

test('a limit after the sender committed a dispatch keeps the child pending and sends only once after manual resume',async t=>{
  const root = await mkdtemp(join(tmpdir(),'boteam-limited-sender-'))
  let botId: string, sends=0, workerRuns=0
  const adapter=fixtureAdapter({async run(scope: AgentTask){
    scope.emit({type:'identity',value:'verified',key:scope.account.identity})
    scope.emit({type:'session',value:scope.threadId || randomUUID()})
    if (scope.bot.id===botId) { workerRuns++;scope.emit({type:'text',value:'worker answer'}); return }
    if (sends++===0) {
      await scope.reviewDelegation!.request!({botId,task:'only once'},'first')
      throw codexUsageStop('usageLimitExceeded','',[partial<QuotaWindow>({remainingPercent:0,resetsAt:Date.now()+3600_000})])
    }
    scope.emit({type:'text',value:'ok'})
  }})
  const open=()=>new Workspace(partial({root,adapters:{codex:adapter},locate:async()=>({bin:process.execPath,source:root})}))
  let ws=open()
  t.after(async()=>{await ws.close();await rm(root,{recursive:true,force:true})})
  const acct=await ws.handle('agentLaunchAccount',{provider:'codex'})
  botId=await ws.handle('createBot',{name:'Target',accountId:acct})
  const chatId=await ws.handle('createChat',{kind:'agent',provider:'codex'})
  await ws.handle('send',{chatId,text:'send work'})
  const drain=async()=>{while(ws.lanes.size) await Promise.all([...ws.lanes.values()])}
  await drain()
  const [d]=ws.snapshot().botDelegations
  assert.equal(d!.childStatus,'waiting_parent')
  assert.equal(workerRuns,0)
  await ws.handle('cancelUsageLimitContinue',{taskId:d!.parentTaskId})
  await ws.close()
  ws=open()
  assert.equal(ws.usageLimits.enabled(ws.usageLimits.cut(d!.parentTaskId)!),false)
  await ws.handle('continueUsageLimit',{taskId:d!.parentTaskId})
  await drain()
  const [result]=ws.snapshot().botDelegations
  assert.ok(result!.resumeTaskId)
  assert.equal(result!.childTaskId,d!.childTaskId)
  assert.equal(workerRuns,1)
  assert.equal(sends,3)
})

test('a damaged continuation context cannot reserve the task or inject an unrelated queued field', async t => {
  const root = await mkdtemp(join(tmpdir(), 'boteam-continue-'))
  let runs = 0
  const adapter = fixtureAdapter({async run(scope: AgentTask) {
    scope.emit({type:'identity', value:'verified', key:scope.account.identity})
    scope.emit({type:'session', value:scope.threadId || randomUUID()})
    if (!runs++) throw codexUsageStop('usageLimitExceeded', '', [{minutes:60,remainingPercent:0, resetsAt:Date.now() + 3_600_000}])
    scope.emit({type:'text', value:'continued'})
  }})
  const ws = new Workspace(partial({root, adapters:{codex:adapter}, locate:async () => ({bin:process.execPath, source:root})}))
  t.after(async () => { await ws.close(); await rm(root, {recursive:true, force:true}) })
  const chatId = await ws.handle('createChat', {kind:'agent', provider:'codex'})
  const drain = async () => { while (ws.lanes.size) await Promise.all(ws.lanes.values()) }
  await ws.handle('send', {chatId, text:'resume fixture'})
  await drain()
  const {id:taskId} = ws.snapshot().tasks.find(task => task.status === 'quota')!
  const original = ws.usageLimits.cut(taskId)!.context
  const setContext = (text: string) => ws.db.run('UPDATE usage_limit_runs SET context=? WHERE taskId=?', text, taskId)
  for (const bad of ['{', 'null', '[]', '{"sharedDirect":"no"}']) {
    setContext(bad)
    await assert.rejects(ws.handle('continueUsageLimit', {taskId}))
    assert.equal(ws.usageLimits.queued.has(taskId), false)
  }
  setContext(JSON.stringify({...JSON.parse(original), slashCommand:'not-a-command'}))
  const queue = ws.queueTask.bind(ws)
  let queued
  ws.queueTask = (task, ...args) => { queued = task; return queue(task, ...args) }
  await ws.handle('continueUsageLimit', {taskId})
  await drain()
  assert.equal(queued!.slashCommand, undefined)
  assert.equal(runs, 2)
  assert.equal(ws.snapshot().tasks.find(task => task.id === taskId)!.status, 'done')
})
