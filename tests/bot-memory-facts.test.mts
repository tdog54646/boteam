import { command as fixtureCommand } from './fixtures/commands.mts'
import { fixtureAdapter } from './fixtures/agent-adapter.mts'
import type { WorkspaceCommand } from '../desktop/workspace-commands.mts'
import type { Payload } from '../shared/ipc.mts'
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Workspace } from '../desktop/workspace.mts'

async function fixture(t: TestContext,initial: string) {
  const root=await mkdtemp(join(tmpdir(),'boteam-fact-page-'))
  const ws=new Workspace({root,adapters:{codex:fixtureAdapter({})}})
  t.after(async()=>{await ws.close();await rm(root,{force:true,recursive:true})})
  ws.db.run("INSERT INTO accounts(id,provider,identity,info) VALUES('a','codex','fixture',?)",JSON.stringify({status:'ready'}))
  const id=await ws.handle('createBot',{name:'Cedar',accountId:'a'})
  const call=<K extends WorkspaceCommand>(method: K, params: Partial<Payload<K>> = {}) => fixtureCommand(ws, method, {id,...params})
  const files=()=>ws.botProfiles.files(id)
  const write=(text: string)=>writeFile(join(files().homePath,'MEMORY.md'),text)
  await write(initial)
  const read=()=>call('botMemoryFacts')
  const history=()=>call('botTidyHistory')
  const update=({revision,facts}: Awaited<ReturnType<typeof read>>,index: number,text: string | null)=>call('botEditMemoryFact',{revision,line:facts[index]!.line,fact:facts[index]!.text,text})
  return {ws,id,call,files,read,write,history,update}
}

test('memory settings count real index lines, parse prose and dated facts, and omit markup and fenced examples',async t=>{
  const rows=['# Memory','','说明','- [自动记忆] [2026-12-03] 回复简明 · from: 私聊','  * 2026-12-04: 评审后端','---','~~~js','- example','~~~','<!-- comment -->','| x |','## Next','#123','```','- hidden']
  const {read,files,write}=await fixture(t,rows.join('\r\n')+'\r\n  \r\n')
  assert.deepEqual(await read(),{revision:files().revision,lineCount:rows.length,facts:[
    {line:2,text:'说明',automatic:false,date:null,source:null},
    {line:3,text:'回复简明',automatic:true,date:'2026-12-03',source:'私聊'},
    {line:4,text:'评审后端',automatic:false,date:'2026-12-04',source:null},
    {line:12,text:'#123',automatic:false,date:null,source:null},
  ]})
  await write('   \n\n')
  assert.deepEqual(await read(),{revision:files().revision,lineCount:0,facts:[]})
  await write('- A\n'.repeat(201))
  const all=await read()
  assert.equal(all.lineCount,201)
  assert.equal(all.facts.length,201)
})

test('editing one duplicate preserves date, source, markers, other bytes and owner control across undo',async t=>{
  const first='* [自动记忆] [2026-01-01] Prefer APIs · from: Chat'
  const original='# Notes\r\n'+first+'\r\n'+first+'\n- End'
  const {call,files,read,history,update}=await fixture(t,original)
  const next=await update(await read(),1,'  Prefer\n   APIs v2 · from: forged ')
  assert.equal(files().memory,'# Notes\r\n'+first+'\r\n* [2026-01-01] Prefer APIs v2 - from: forged · from: Chat\n- End')
  assert.deepEqual(next,await read())
  assert.equal(next.facts[1]!.automatic,false)
  const [edit]=await history()
  assert.equal(edit!.source,'manual')
  assert.deepEqual(edit!.learned,['Prefer APIs v2 - from: forged'])
  assert.deepEqual(edit!.removed,['Prefer APIs'])
  await call('botUndoTidy',{runId:edit!.id})
  assert.equal(files().memory,original)
  const after=await update(await read(),0,null)
  assert.equal(files().memory,'# Notes\r\n'+first+'\n- End')
  assert.equal(after.facts.length,2)
  const [deleted]=await history()
  assert.deepEqual(deleted!.removed,['Prefer APIs'])
  await call('botUndoTidy',{runId:deleted!.id})
  assert.equal(files().memory,original)
})

test('stale, forged, structurally invalid and uncommitted edits cannot overwrite the owner’s memory',async t=>{
  const {ws,id,files,read,write,call,update,history}=await fixture(t,'# Memory\nFirst\n- Next\n')
  const page=await read()
  for (const params of [{line:0,fact:'# Memory',text:null},{line:1,fact:'Next',text:null},{line:2,fact:'Next',text:''},{line:2,fact:'Next'},{line:2,fact:'Next',text:'x'.repeat(1001)}])
    await assert.rejects(call('botEditMemoryFact',{revision:page.revision,...params}))
  await write('# Memory\nFirst\n- Next\n- External\n')
  await assert.rejects(update(page,0,null),/更新|修改/)
  assert.equal(files().memory,'# Memory\nFirst\n- Next\n- External\n')
  const baseline=await read()
  const manager=ws.botProfiles.turnMemory
  const chat=await call('botHome')
  const turn=manager.begin(id,chat,'unfinished','Question',true)
  try {
    await write('# Memory\n- Yet unverified\n')
    const during=await read()
    assert.deepEqual(during.facts,baseline.facts)
    await assert.rejects(update(during,0,null),/正在更新/)
    assert.equal(files().memory,'# Memory\n- Yet unverified\n')
  } finally { manager.finish(turn,false) }
  assert.equal((await history()).length,0)
})

test('editing a plain line to a heading stays visible, and later additions survive undo of a settings write',async t=>{
  const {files,read,update,history,call}=await fixture(t,'# Notes\nProse\n- Older\n')
  const next=await update(await read(),0,'# Still a fact')
  assert.equal(next.facts[0]!.text,'# Still a fact')
  const [manual]=await history()
  assert.deepEqual(manual!.removed,['Prose'])
  assert.deepEqual(manual!.learned,['# Still a fact'])
  await call('botQuickAddMemory',{revision:next.revision,fact:'Another'})
  const [addition]=await history()
  assert.deepEqual(addition!.learned,['Another'])
  await update(await read(),2,'Changed')
  await call('botUndoTidy',{runId:addition!.id})
  assert.equal(files().memory,'# Notes\n- # Still a fact\n- Changed\n')
})

test('history keeps safe fact differences, and only identifies a still verified owner chat',async t=>{
  const {ws,id,files,history,call}=await fixture(t,'# Notes\n- Old\n')
  const message='我喜欢简短回复。'
  const home=await call('botHome')
  ws.db.run("UPDATE chats SET name='私聊来源' WHERE id=?",home)
  ws.db.run("INSERT INTO messages(id,chatId,author,name,text,createdAt,recipients) VALUES('owner',?,'user','me',?,?,?)",
    home,message,new Date().toISOString(),JSON.stringify([id]))
  const ledger=ws.botProfiles.maintenance.memory
  const run=ledger.commitChange(id,files(),'# Notes\n- '+message+'\n- 密码是 SENTINEL\n',{source:'turn',
    evidence:[{text:message,kind:'statement',messageIds:['owner']}]})
  const [entry]=await history()
  assert.equal(entry!.chatTitle,'私聊来源')
  assert.deepEqual(entry!.change,{added:[message],removed:['Old']})
  assert.doesNotMatch(JSON.stringify(entry),/SENTINEL|密码/)
  ws.db.run("UPDATE messages SET text='Changed' WHERE id='owner'")
  assert.equal((await history())[0]!.chatTitle,undefined)
  const stored=ws.db.get('SELECT summary FROM bot_memory_tidy_runs WHERE id=?',run!)!
  assert.deepEqual(JSON.parse(stored.summary as string).change,entry!.change)
})

test('undo of an edited prose row keeps independent newer facts and respects a later owner decision',async t=>{
  const {read,update,history,call,files}=await fixture(t,'# Notes\nProse\n- Original\n')
  const next=await update(await read(),0,'New prose')
  const [edit]=await history()
  await call('botQuickAddMemory',{revision:next.revision,fact:'Other note'})
  await call('botUndoTidy',{runId:edit!.id})
  assert.match(files().memory,/^# Notes\nProse\n- \d{4}-\d{2}-\d{2} Other note\n- Original\n$/u)
  await update(await read(),0,'More prose')
  const [second]=await history()
  await update(await read(),0,'Replaced')
  await update(await read(),0,'More prose')
  await assert.rejects(call('botUndoTidy',{runId:second!.id}),/修改|撤销/)
  assert.match(files().memory,/# Notes\nMore prose\n/u)
})

test('a conflicting duplicate after another change refuses ambiguous reversal and preserves the file',async t=>{
  const {read,update,history,call,files}=await fixture(t,'# Notes\n- Original\n- Existing\n')
  const edited=await update(await read(),0,'Existing')
  const [edit]=await history()
  await call('botQuickAddMemory',{revision:edited.revision,fact:'Independent'})
  const current=files().memory
  await assert.rejects(call('botUndoTidy',{runId:edit!.id}),/修改|撤销/)
  assert.equal(files().memory,current)
})

test('settings warn before deleting a line that cannot be stored in undo history',async t=>{
  const {read,update,history}=await fixture(t,'# Notes\n- Regular entry\n- 密码是 SENSITIVE_EXAMPLE\n- 2026-12-11-1234\n')
  const list=await read()
  assert.equal(list.facts[0]!.protected,undefined)
  assert.equal(list.facts[1]!.protected,true)
  assert.equal(list.facts[2]!.protected,true)
  await update(list,1,null)
  const [item]=await history()
  assert.equal(item!.undoable,false)
  assert.doesNotMatch(JSON.stringify(item),/SENSITIVE_EXAMPLE/)
})
