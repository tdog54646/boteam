import { partial } from './fixtures/partial.mts'
import type { Payload } from '../shared/ipc.mts'
import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,rm,readFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {randomUUID} from 'node:crypto'
import {Workspace} from '../desktop/workspace.mts'
import {botTemplate,prepareBotShare,botShareLink,templateFromLink} from '../desktop/bot-sharing.mts'
import {buildShareArchive,readShareArchive,sha256} from '../desktop/bot-share-archive.mts'
import {localScheduleRule} from '../desktop/bot-shared-automations.mts'

const original={format:'boteam.bot' as const,version:1 as const,name:'Atlas',provider:'codex',files:{soul:''}}
const schedule={id:'s1',name:'Weekly recap',prompt:'Write a recap',rrule:'FREQ=WEEKLY;BYDAY=MO,FR;BYHOUR=9;BYMINUTE=15',results:'chat' as const}
const event={id:'e1',name:'Slack reaction',source:'slack',event:'reaction',textContains:'todo',prompt:'Summarize the topic',results:'thread' as const}
test('share manifest validates template parts, preserves untrusted setup text and never reinterprets unsupported recurrence',()=>{
  const value={...original,setupNote:'<b>Plain text</b>',schedules:[schedule],eventSuggestions:[event]}
  const {archive,manifest}=buildShareArchive(partial(value),randomUUID())
  assert.deepEqual(readShareArchive(archive,{packageId:manifest.packageId,versionId:manifest.versionId,
    packageDigest:manifest.botDigest,archiveSha256:sha256(archive),compressedBytes:archive.length}),{...value,omitted:[]})
  assert.deepEqual(templateFromLink(botShareLink(partial(value))),value)
  assert.deepEqual(localScheduleRule(schedule),{frequency:'weekly',time:'09:15',days:[1,5]})
  for (const row of [{timezone:'No/such-zone'}, {results:'slack-channel'}, {rrule:schedule.rrule+';INTERVAL=2'},
    {rrule:'FREQ=MONTHLY;BYMONTHDAY=-1;BYHOUR=9;BYMINUTE=15'}])
    assert.equal(localScheduleRule({...schedule,...row}),null)
  for (const malformed of [{eventSuggestions:[{...event,event:'opened'}]}, {eventSuggestions:[{...event,source:'webhook',event:'call'}]},
    {schedules:[schedule,schedule]}, {setupNote:'X'.repeat(2001)}]) assert.throws(()=>botTemplate({...original,...malformed}),/分享包/)
})
test('local automation drafts use the share validator without exposing extra fields or breaking other Bots',async t=>{
  const root=await mkdtemp(join(tmpdir(),'boteam-automation-read-'))
  const ws=new Workspace({root,adapters:{}})
  t.after(async()=>{await ws.close();await rm(root,{recursive:true,force:true})})
  ws.db.run("INSERT INTO accounts(id,provider,identity,info) VALUES('a','codex','fixture','{\"status\":\"ready\"}')")
  const first=await ws.handle('createBot',{name:'First',accountId:'a'})
  const second=await ws.handle('createBot',{name:'Second',accountId:'a'})
  ws.db.run('INSERT INTO bot_shared_automation VALUES(?,?)',first,JSON.stringify({schedules:[{...schedule,private:'omit'}],private:'omit'}))
  ws.db.run('INSERT INTO bot_shared_automation VALUES(?,?)',second,'{"schedules":[],"eventSuggestions":[]}')
  assert.deepEqual(ws.snapshot().bots.find(bot=>bot.id===second)!.sharedAutomation,{schedules:[],eventSuggestions:[]})
  for(const draft of ['{','null','{"schedules":[{}]}','{"eventSuggestions":[{"source":"bad"}]}']){
    ws.db.run('INSERT OR REPLACE INTO bot_shared_automation VALUES(?,?)',second,draft)
    const bots=ws.snapshot().bots
    assert.deepEqual(bots.find(bot=>bot.id===first)!.sharedAutomation,{schedules:[schedule]})
    assert.equal(bots.find(bot=>bot.id===second)!.sharedAutomation,undefined)
    const choices=await ws.handle('botShareAutomationChoices',{id:second})
    assert.deepEqual(choices.schedules,[])
    assert.deepEqual(choices.eventSuggestions,[])
    assert.equal(ws.db.get('SELECT draft FROM bot_shared_automation WHERE botId=?',second)!.draft,draft)
  }
})

test('imports supported recurrences paused, configures a draft once and republishes only explicitly selected current entries',async t=>{
  const root=await mkdtemp(join(tmpdir(),'boteam-import-plan-'))
  const ws=new Workspace({root,adapters:{}})
  t.after(async()=>{await ws.close();await rm(root,{recursive:true,force:true})})
  ws.db.run("INSERT INTO accounts(id,provider,identity,info) VALUES('a','codex','fixture','{\"status\":\"ready\"}')")
  const unsupported={...schedule,id:'s2',name:'Complex schedule',rrule:'FREQ=WEEKLY;INTERVAL=3',results:'linear-issue'}
  const template={...original,setupNote:'Display these words only.',schedules:[schedule,unsupported],eventSuggestions:[event]}
  const botId=await ws.handle('createBot',{name:'Test',accountId:'a',template} as Payload<'createBot'>)
  const jobs=ws.snapshot().schedules.filter(job=>job.botId===botId)
  assert.equal(jobs.length,1)
  assert.equal(jobs[0]!.enabled,false)
  assert.equal(jobs[0]!.nextRunAt,null)
  const setup=ws.snapshot().bots.find(b=>b.id===botId)!.sharedAutomation!
  assert.deepEqual(setup.schedules,[unsupported])
  assert.deepEqual(setup.eventSuggestions,[event])
  const {homePath,revision}=await ws.handle('botFiles',{id:botId} as Payload<'botFiles'>)
  const file=JSON.parse(await readFile(join(homePath,'import','shared-setup.json'),'utf8'))
  assert.equal(file.sharerNote,template.setupNote)
  assert.deepEqual(file.schedulesOff,[schedule.name])
  const payload={id:botId,revision}
  assert.equal(prepareBotShare(ws,partial(payload)).schedules,undefined)
  const choices=await ws.handle('botShareAutomationChoices',{id:botId} as Payload<'botShareAutomationChoices'>)
  const pick={schedules:[choices.schedules[0]!],eventSuggestions:[choices.eventSuggestions[0]!],setupNote:template.setupNote}
  const shared=prepareBotShare(ws,partial({...payload,automationSelection:pick}))
  assert.equal(shared.schedules!.length,1)
  assert.equal(shared.schedules![0]!.name,schedule.name)
  assert.equal(shared.setupNote,undefined)
  assert.equal(prepareBotShare(ws,partial({...payload,automationSelection:{...pick,includeSetupNote:true}})).setupNote,template.setupNote)
  const configure={id:botId,partId:unsupported.id,rule:{frequency:'daily',time:'16:10'},name:'Local plan',prompt:'Local instructions'}
  const id=await ws.handle('botConfigureSharedSchedule',configure as Payload<'botConfigureSharedSchedule'>)
  assert.equal(ws.schedules.get(id).enabled,false)
  await assert.rejects(ws.handle('botConfigureSharedSchedule',configure as Payload<'botConfigureSharedSchedule'>))
  ws.db.run("UPDATE schedules SET prompt='edited' WHERE id=?",jobs[0]!.id)
  assert.throws(()=>prepareBotShare(ws,partial({...payload,automationSelection:pick})),/重新勾选/)
  assert.equal(ws.db.get('SELECT count(*) AS count FROM schedule_runs')!.count,0)
})
