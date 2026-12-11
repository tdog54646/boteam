import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, readFile, symlink, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Workspace } from '../desktop/workspace.mjs'

async function fixture(t) {
  const root=await mkdtemp(join(tmpdir(),'boteam-memory-ledger-'))
  const adapter={}
  const ws=new Workspace({root,adapters:{codex:adapter}})
  t.after(async()=>{await ws.close();await rm(root,{recursive:true,force:true})})
  ws.db.run("INSERT INTO accounts(id,provider,identity,info) VALUES('a','codex','fixture',?)",JSON.stringify({status:'ready'}))
  const id=await ws.handle('createBot',{accountId:'a',name:'Cedar'})
  const home=await ws.handle('botHome',{id})
  const ledger=ws.botProfiles.maintenance.memory
  const files=()=>ws.botProfiles.files(id)
  const change=(next,fields)=>ledger.commitChange(id,files(),next,fields)
  const say=text=>{
    const key=randomUUID()
    ws.db.run("INSERT INTO messages(id,chatId,author,name,text,createdAt,recipients) VALUES(?,?,'user','owner',?,?,?)",
      key,home,text,new Date().toISOString(),JSON.stringify([id]))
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
  ledger.undo(id,frontend)
  assert.equal(files().memory,original+'- review backend personally\r\n')
  const history=ledger.history(id)
  assert.equal(history[0].source,'undo')
  assert.equal(history[0].undoOf,frontend)
  assert.equal(history.find(row=>row.id===frontend).undone,true)
  assert.equal(ledger.suppressed(id).has('frontend to pear'),true)
  ledger.undo(id,history[0].id)
  assert.equal(files().memory,original+'- frontend to Pear\r\n- review backend personally\r\n')
  assert.equal(ledger.suppressed(id).has('frontend to pear'),false)
})

test('undo of an owner edit never resurrects superseded content even when a later writer restores identical text',async t=>{
  const {id,ledger,files,change}=await fixture(t)
  change('# A\n- older\n')
  const edit=change('# A\n- newer\n')
  change('# A\n- superseded\n')
  change('# A\n- newer\n')
  assert.throws(()=>ledger.undo(id,edit),/修改|撤销/)
  assert.equal(files().memory,'# A\n- newer\n')
  const multi=change('# A\n- keep first\n- keep second\n')
  change('# A\n- replacement\n- keep second\n')
  ledger.undo(id,multi)
  assert.equal(files().memory,'# A\n- replacement\n')
})

test('undo of a forget restores the old line outside fenced examples without dropping other edits',async t=>{
  const {id,ledger,files,change}=await fixture(t)
  const notes='## Review\n- First\n- Second\n```md\n## Review\n- First\n```\n'
  change(notes)
  const forgotten=change(notes.replace('- Second\n',''),{source:'turn',removed:['Second']})
  change(files().memory+'- Newer\n')
  ledger.undo(id,forgotten)
  assert.equal(files().memory,notes+'- Newer\n')
})

test('a reviewed turn is not learned again from its original words on scheduled and manual checks',async t=>{
  const {id,ledger,files,change,say,adapter}=await fixture(t)
  const requests=[
    ['你记住如果我让你写前端，你就派哈吉米去写','前端默认派给哈吉米。','explicit'],
    ['你记住如果reviewer后端代码，你就要亲自去，你的后端能力很强','后端代码审查由 codex 亲自完成。','statement'],
  ]
  for (const [prompt,text,kind] of requests) {
    const key=say(prompt)
    const run=change(files().memory+'- '+text+'\n',{source:'turn',learned:[text],evidence:[{text,kind,messageIds:[key]}]})
    assert.equal(ledger.evidence(id,{runId:run})[0].text,prompt)
  }
  adapter.followupSuggestion=async()=>assert.fail('must not sample a consumed turn')
  const before=files().memory
  for(const recheck of [false,true]) {
    const result=await ledger.collect(id,Date.now(),{recheck})
    assert.equal(result.changes,0)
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
  assert.deepEqual(ledger.history(id)[0].learned,['Review API changes personally'])
  ledger.undo(id,manual)
  assert.deepEqual(ledger.history(id)[0].removed,['Review API changes personally'])
})
