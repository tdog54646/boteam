import type { Payload } from '../shared/ipc.mts'
import { fixtureAdapter } from './fixtures/agent-adapter.mts'
import type { AgentTask } from '../desktop/adapters/types.mts'
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, readFile, symlink, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Workspace } from '../desktop/workspace.mts'

async function fixture(t: TestContext) {
  const root=await mkdtemp(join(tmpdir(),'boteam-memory-ledger-'))
  const adapter=fixtureAdapter({})
  const ws=new Workspace({root,adapters:{codex:adapter}})
  t.after(async()=>{await ws.close();await rm(root,{recursive:true,force:true})})
  ws.db.run("INSERT INTO accounts(id,provider,identity,info) VALUES('a','codex','fixture',?)",JSON.stringify({status:'ready'}))
  const id=await ws.handle('createBot',{accountId:'a',name:'Cedar'})
  const home=await ws.handle('botHome',{id})
  const ledger=ws.botProfiles.maintenance.memory
  const files=()=>ws.botProfiles.files(id)
  const change=(next: string,fields?: Parameters<typeof ledger.commitChange>[3])=>ledger.commitChange(id,files(),next,fields)
  const say=(text: string | undefined)=>{
    const key=randomUUID()
    ws.db.run("INSERT INTO messages(id,chatId,author,name,text,createdAt,recipients) VALUES(?,?,'user','owner',?,?,?)",
      key,home,text!,new Date().toISOString(),JSON.stringify([id]))
    return key
  }
  return {ws,id,ledger,files,change,say,adapter}
}

test('undo removes only the earlier turn, and a separate reversal can itself be undone',async t=>{
  const {id,ledger,files,change}=await fixture(t)
  const original='# Notes\r\n- durable\r\n'
  change(original)
  const frontend=change(original+'- frontend to Pear\r\n',{source:'turn',learned:['frontend to Pear']})
  change(files().memory+'- review backend personally\r\n')
  ledger.undo(id,frontend!)
  assert.equal(files().memory,original+'- review backend personally\r\n')
  const history=ledger.history(id)
  assert.equal(history[0]!.source,'undo')
  assert.equal(history[0]!.undoOf,frontend)
  assert.equal(history.find(row=>row.id===frontend)!.undone,true)
  assert.equal(ledger.suppressed(id).has('frontend to pear'),true)
  ledger.undo(id,history[0]!.id)
  assert.equal(files().memory,original+'- frontend to Pear\r\n- review backend personally\r\n')
  assert.equal(ledger.suppressed(id).has('frontend to pear'),false)
})

test('undo of an owner edit never resurrects superseded content even when a later writer restores identical text',async t=>{
  const {id,ledger,files,change}=await fixture(t)
  change('# A\n- older\n')
  const edit=change('# A\n- newer\n')
  change('# A\n- superseded\n')
  change('# A\n- newer\n')
  assert.throws(()=>ledger.undo(id,edit!),/修改|撤销/)
  assert.equal(files().memory,'# A\n- newer\n')
  const multi=change('# A\n- keep first\n- keep second\n')
  change('# A\n- replacement\n- keep second\n')
  ledger.undo(id,multi!)
  assert.equal(files().memory,'# A\n- replacement\n')
})

test('undo of a forget restores the old line outside fenced examples without dropping other edits',async t=>{
  const {id,ledger,files,change}=await fixture(t)
  const notes='## Review\n- First\n- Second\n```md\n## Review\n- First\n```\n'
  change(notes)
  const forgotten=change(notes.replace('- Second\n',''),{source:'turn',removed:['Second']})
  change(files().memory+'- Newer\n')
  ledger.undo(id,forgotten!)
  assert.equal(files().memory,notes+'- Newer\n')
})

test('partial undo reverses surviving corrections as pairs and keeps their identity across redo',async t=>{
  const {ws,id,ledger,files,change,adapter}=await fixture(t)
  const lang='周报默认语言是中文。', format='周报默认格式是表格。'
  const newLang='周报默认语言是英文。', newFormat='周报默认格式是列表。'
  const latestFormat='周报默认格式是图表。'
  const before='# Reports\r\n* 2026-12-01 '+lang+' · from: Private\r\n- '+format+'\n'
  change(before)
  const liveIds=()=>ws.db.all('SELECT factId FROM bot_memory_versions WHERE botId=? AND deletedAt IS NULL ORDER BY factId',id)
  const originalIds=liveIds()
  adapter.permissionModes=['default','full']
  adapter.run=async ({itemTool,emit}: AgentTask)=>{
    emit({type:'identity',key:'fixture',value:'Fixture'})
    const tool=itemTool!.companions!.find(tool=>tool.definition.name==='bot_memory')
    for(const [fact,replacement] of [[lang,newLang],[format,newFormat]])
      tool!.call({action:'replace',fact,replacement})
    emit({type:'text',value:'Done'})
  }
  const chatId=await ws.handle('botHome',{id})
  await ws.handle('send',{chatId,recipients:[id],permission:'full',
    text:'请把记忆「'+lang+'」改为「'+newLang+'」。请把记忆「'+format+'」改为「'+newFormat+'」。'} as Payload<'send'>)
  await Promise.all(ws.lanes.values())
  const [turn]=ledger.history(id)
  assert.equal(files().memory,before.replace(lang,newLang).replace(format,newFormat))
  assert.deepEqual(liveIds(),originalIds)
  const updated=files().memory.replace(newFormat,latestFormat)
  change(updated)
  const currentIds=liveIds()
  const undo=ledger.undo(id,turn!.id)
  assert.equal(files().memory,updated.replace(newLang,lang))
  assert.deepEqual(liveIds(),currentIds)
  assert.deepEqual(ledger.history(id)[0]!.change,{added:[lang],removed:[newLang]})
  change(files().memory+'- Another\r\n')
  ledger.undo(id,undo!)
  assert.equal(files().memory,updated+'- Another\r\n')
})

test('a legacy batch without correction identities cannot partially remove a surviving replacement',async t=>{
  const {id,ledger,files,change}=await fixture(t)
  change('- A\n- B\n')
  const edit=change('- C\n- D\n',{source:'turn'})
  change('- C\n- E\n')
  assert.throws(()=>ledger.undo(id,edit!),/撤销/)
  assert.equal(files().memory,'- C\n- E\n')
})

test('a later case-only rewrite and revert supersede a correction even if the normalized key never changed',async t=>{
  const {id,ledger,files,change}=await fixture(t)
  change('- package A\n')
  const edit=change('- package B\n',{_ownerRow:true})
  change('- package b\n')
  change('- package B\n')
  assert.throws(()=>ledger.undo(id,edit!),/撤销/)
  assert.equal(files().memory,'- package B\n')
})

test('a reviewed turn is not learned again from its original words on scheduled and manual checks',async t=>{
  const {id,ledger,files,change,say,adapter}=await fixture(t)
  const requests=[
    ['你记住如果我让你写前端，你就派哈吉米去写','前端默认派给哈吉米。','explicit'],
    ['你记住如果reviewer后端代码，你就要亲自去，你的后端能力很强','后端代码审查由 codex 亲自完成。','statement'],
  ]
  for (const [prompt,text,kind] of requests) {
    const key=say(prompt)
    const run=change(files().memory+'- '+text+'\n',{source:'turn',learned:[text!],evidence:[{text: text!,kind: kind!,messageIds:[key]}]})
    assert.equal(ledger.evidence(id,{runId:run})[0]!.text,prompt)
  }
  adapter.followupSuggestion=async()=>assert.fail('must not sample a consumed turn')
  const before=files().memory
  for(const recheck of [false,true]) {
    const result=await ledger.collect(id,Date.now(),{recheck})
    assert.equal(result!.changes,0)
    assert.equal(files().memory,before)
  }
})

test('for 14 days a retired note is archived on reappearance unless the owner asked for it again',async t=>{
  const {id,ledger,files,change}=await fixture(t)
  const lines=['- 2026-01-01 build clients prefer local caches','- 2026-01-01 后端编译采用本地缓存']
  change('# Notes\n'+lines.join('\n')+'\n')
  change('# Notes\n',{source:'tidy',retired:lines.map(line=>({line,reason:'done'}))})
  assert.ok(ledger.suppressed(id).has('后端编译采用本地缓存'))
  assert.ok(!ledger.suppressed(id,undefined,undefined,undefined,{ownerOnly:true}).has('后端编译采用本地缓存'))
  const fresh=['- 2026-12-01 build client prefers local caches','后端编译采用本地缓存','- unrelated']
  assert.deepEqual([...ledger.keepOut(id,fresh,'继续')],fresh.slice(0,2))
  const archive=await readFile(join(files().homePath,'memory','archive.md'),'utf8')
  assert.match(archive,/build client prefers local caches/)
  assert.match(archive,/后端编译采用本地缓存/)
  assert.deepEqual([...ledger.keepOut(id,fresh,'请记住后端编译采用本地缓存')],[fresh[0]])
  assert.deepEqual([...ledger.keepOut(id,fresh,'继续',Date.now()+15*86400000)],[])
  assert.deepEqual([...ledger.keepOut(id,fresh,'build clients prefer local caches')],[fresh[1]])
})

test('a failed archive or unrelated owner removal never silently drops a fresh line',async t=>{
  const {id,ledger,files,change}=await fixture(t)
  change('- old cache note\n- owner deleted preference\n')
  change('- old cache note\n')
  change('',{source:'tidy'})
  assert.ok(ledger.suppressed(id,undefined,undefined,undefined,{ownerOnly:true}).has('owner deleted preference'))
  const outside=join(files().homePath,'protected.md')
  await writeFile(outside,'unchanged')
  await symlink(outside,join(files().homePath,'memory','archive.md'))
  assert.deepEqual([...ledger.keepOut(id,['old cache note','owner deleted preference'],'继续')],[])
  assert.equal(await readFile(outside,'utf8'),'unchanged')
})

test('manual and inverse history show dated facts without exposing fenced examples',async t=>{
  const {id,ledger,change}=await fixture(t)
  const manual=change('# Role\n- 2026-11-01 Review API changes personally\n```markdown\n- Fenced example\n```\n')
  assert.deepEqual(ledger.history(id)[0]!.learned,['Review API changes personally'])
  ledger.undo(id,manual!)
  assert.deepEqual(ledger.history(id)[0]!.removed,['Review API changes personally'])
})
