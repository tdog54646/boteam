import type { Payload } from '../shared/ipc.mts'
import { fixtureAdapter } from './fixtures/agent-adapter.mts'
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp,rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setImmediate as settle } from 'node:timers/promises'
import { Workspace } from '../desktop/workspace.mts'

const day=86400000
const now=+new Date(2026,11,10,5)
async function fixture(t: TestContext,count=1) {
  const root=await mkdtemp(join(tmpdir(),'boteam-slots-'))
  const adapter=fixtureAdapter({})
  const ws=new Workspace({root,adapters:{codex:adapter}})
  t.after(async()=>{if (!ws.closed) await ws.close();await rm(root,{recursive:true,force:true})})
  ws.db.run("INSERT INTO accounts(id,provider,identity,info) VALUES('a','codex','fixture',?)",JSON.stringify({status:'ready'}))
  const ids=[]
  for (let i=0;i<count;i++) {
    const id=await ws.handle('createBot',{name:'Fir '+i,accountId:'a'})
    const home=await ws.handle('botHome',{id})
    ws.db.run('INSERT INTO messages(id,chatId,author,name,text,createdAt,recipients) VALUES(?,?,?,?,?,?,?)',
      'm'+i,home,'user','Owner','我偏好用中文写周报。',new Date(now-day).toISOString(),JSON.stringify([id]))
    ids.push(id)
  }
  ws.db.run('UPDATE bot_profiles SET tidySince=0')
  return {ws,adapter,ids,maintenance:ws.botProfiles.maintenance,profile:(id: string | undefined)=>ws.snapshot().bots.find(bot=>bot.id===id)}
}

test('two Bots at most run concurrently, manual work promotes a waiting Bot, paused jobs are not started',async t=>{
  const {ws,adapter,ids,maintenance,profile}=await fixture(t,5)
  const seen: (string | undefined)[]=[],gates=ids.map(()=>Promise.withResolvers<void>())
  adapter.followupSuggestion=async({bot})=>{seen.push(bot.id);await gates[ids.indexOf(bot.id!)]!.promise;return '[]'}
  const all=maintenance.tick(now)
  try {
    await settle()
    assert.equal(seen.length,2)
    const waiting=ids.filter(id=>!seen.includes(id))
    const last=waiting.at(-1)
    assert.equal(profile(last)!.tidyRunning,false)
    const promoted=maintenance.run(last!,'tidy',now+1)
    assert.equal(profile(last)!.tidyRunning,true)
    await ws.handle('botConfigure',{id:waiting[0],paused:true} as Payload<'botConfigure'>)
    gates[ids.indexOf(seen[0]!)]!.resolve()
    await settle()
    assert.equal(seen[2],last)
    gates[ids.indexOf(last!)]!.resolve()
    await promoted
    assert.equal(profile(last)!.tidyRuns[0]!.trigger,'manual')
    assert.equal(seen.filter(id=>id===last).length,1)
    assert.ok(!seen.includes(waiting[0]))
  } finally {for (const gate of gates) gate.resolve();await all}
  assert.equal(seen.length,4)
})

test('failed weekly upkeep can retry next night, pauses after ten real failures, and resets after re-enable',async t=>{
  const {ws,adapter,ids:[id],maintenance,profile}=await fixture(t)
  await ws.handle('botConfigure',{id,tidyUp:{every:'week'}} as Payload<'botConfigure'>)
  let calls=0
  adapter.followupSuggestion=async()=>{calls++;throw Object.assign(new Error('hidden'),{code:calls===2?'CLAUDE_LIMIT':'CLAUDE_NETWORK'})}
  for(let i=0;i<10;i++) await maintenance.tick(now+i*day)
  assert.equal(calls,10)
  assert.equal(profile(id)!.tidyUp.on,true)
  await maintenance.tick(now+10*day)
  assert.equal(profile(id)!.tidyUp.on,false)
  assert.equal(profile(id)!.tidyStopped,true)
  assert.equal(profile(id)!.tidyUp.autoLearn,true)
  await maintenance.tick(now+11*day)
  assert.equal(calls,11)
  // Re-enabling stamps tidySince with Date.now(). Stay on the tick timeline.
  t.mock.timers.enable({apis:['Date'],now:now+11*day})
  await ws.handle('botConfigure',{id,tidyUp:{on:true}} as Payload<'botConfigure'>)
  await maintenance.tick(now+12*day)
  assert.equal(profile(id)!.tidyUp.on,true)
  assert.equal(profile(id)!.tidyStopped,false)
  adapter.followupSuggestion=async()=>{calls++;return '[]'}
  await maintenance.tick(now+13*day)
  assert.equal(calls,13)
  assert.equal(profile(id)!.tidyRuns[0]!.status,'done')
  assert.equal(ws.botProfiles.row(id!).tidyFailures,0)
})

test('closing the workspace releases stalled and queued tidy jobs even if an adapter ignores cancellation',async t=>{
  const {ws,adapter,maintenance}=await fixture(t,3)
  const gate=Promise.withResolvers<string>()
  let started=0
  adapter.followupSuggestion=async()=>{started++;return gate.promise}
  const running=maintenance.tick(now)
  await settle()
  const closed=ws.close()
  try {
    await settle()
    assert.equal(maintenance.memory.running.size,0)
    assert.equal(started,2)
  } finally {gate.resolve('[]');await Promise.all([closed,running])}
})

test('the same night allows a new opt-in until 08:00, then only catches up eligible nights',async t=>{
  const {ws,maintenance,ids:[id]}=await fixture(t)
  const hour=3600000
  const slot=now-2*hour
  const check=async (since: number,at: number)=>{
    ws.db.run('UPDATE bot_profiles SET tidySince=?,tidyCheckedAt=0,lastTidy=0,memoryCheckpoint=NULL WHERE botId=?',since,id!)
    await maintenance.tick(at)
    return ws.botProfiles.row(id!).lastTidy
  }
  assert.equal(await check(slot+hour,slot+5*hour-1),slot+5*hour-1)
  assert.equal(await check(slot+hour,slot+5*hour),0)
  assert.equal(await check(slot,slot+day-1),slot+day-1)
  assert.equal(await check(slot+hour,slot+day-1),0)
})

test('checking a new Bot with no conversations leaves no run or weekly success',async t=>{
  const {ws,maintenance,ids:[id]}=await fixture(t)
  ws.db.run('DELETE FROM messages')
  await maintenance.tick(now)
  const row=ws.botProfiles.row(id!)
  assert.equal(row.tidyCheckedAt,now)
  assert.equal(row.lastTidy,0)
  assert.equal(row.tidyLastSuccess,0)
  assert.equal(row.tidyRuns,'[]')
})

test('a usage cutoff waits 15 minutes, then retries that night without counting a failure',async t=>{
  const {ws,adapter,maintenance,ids:[id]}=await fixture(t)
  let calls=0
  adapter.followupSuggestion=async()=>{
    if (++calls===1) throw Object.assign(new Error('usage limited'),{code:'CLAUDE_LIMIT'})
    return '[]'
  }
  await maintenance.tick(now)
  const row=()=>ws.botProfiles.row(id!)
  assert.equal(row().tidyFailures,0)
  assert.equal(row().tidyCheckedAt,0)
  assert.ok(row().tidyRetryAt>=now+900000)
  await maintenance.tick(row().tidyRetryAt-1)
  assert.equal(calls,1)
  await maintenance.tick(row().tidyRetryAt)
  assert.equal(calls,2)
  assert.equal(row().tidyRetryAt,0)
  assert.equal(row().tidyCheckedAt,row().lastTidy)
})

test('sleep cancels a running sampler, defers queued work and does not consume a night',async t=>{
  const {ws,maintenance,adapter,ids}=await fixture(t,3)
  const gates: { gate: PromiseWithResolvers<string>, signal: AbortSignal }[]=[],seen=[]
  adapter.followupSuggestion=async({bot,signal})=>{
    seen.push(bot.id)
    const gate=Promise.withResolvers<string>()
    gates.push({gate,signal})
    return await gate.promise
  }
  const first=maintenance.tick(now)
  try {
    await settle()
    assert.equal(gates.length,2)
    maintenance.onSuspend()
    await first
    assert.ok(gates.every(({signal})=>signal.aborted))
    assert.equal(gates.length,2)
    const rows=ids.map(id=>ws.botProfiles.row(id))
    assert.ok(rows.every(row=>!row.tidyFailures && !row.tidyCheckedAt && !row.memoryCheckpoint))
    assert.equal(rows.filter(row=>row.tidyRetryAt).length,2)
    await maintenance.tick(now+day)
    assert.equal(gates.length,2)
    adapter.followupSuggestion=async({bot})=>{seen.push(bot.id);return '[]'}
    maintenance.onResume(now+60000)
    await maintenance.tick(now+179999)
    assert.equal(seen.length,2)
    await maintenance.tick(now+180000)
    assert.equal(seen.length,3)
    await maintenance.tick(Math.max(...rows.map(row=>row.tidyRetryAt)))
    assert.equal(seen.length,5)
    assert.ok(ids.every(id=>ws.botProfiles.row(id).tidyLastSuccess))
  } finally {
    adapter.followupSuggestion=async()=>'[]'
    for (const {gate} of gates) gate.resolve('[]')
    await first
  }
})
