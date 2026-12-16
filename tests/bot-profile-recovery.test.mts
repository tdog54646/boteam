import { fixtureAdapter } from './fixtures/agent-adapter.mts'
import type { AgentTask } from '../desktop/adapters/types.mts'
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile, readFile, readdir, link, unlink } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Workspace } from '../desktop/workspace.mts'

async function fixture(t: TestContext) {
  const root=await mkdtemp(join(tmpdir(),'boteam-profile-'))
  const adapter=fixtureAdapter({permissionModes:['default','read-only','plan','full']})
  const ws=new Workspace({root,adapters:{codex:adapter}})
  t.after(async()=>{await ws.close();await rm(root,{recursive:true,force:true})})
  ws.db.run("INSERT INTO accounts(id,provider,identity,info) VALUES('a','codex','fixture',?)",JSON.stringify({status:'ready'}))
  const id=await ws.handle('createBot',{accountId:'a',name:'Pear'})
  const chatId=await ws.handle('botHome',{id})
  const files=()=>ws.botProfiles.files(id)
  const save=(patch: { soul: string; memory: string; })=>ws.handle('botSaveFiles',{id,revision:files().revision,...patch})
  await save({soul:'Review.',memory:'- Use pnpm.\n'})
  return {ws,root,adapter,id,chatId,files,save}
}

for (const mode of ['read-only','plan'])
test('native '+mode+' permission never rolls back edits made by an external editor',async t=>{
  const {ws,adapter,id,chatId,files}=await fixture(t)
  const started=Promise.withResolvers(), end=Promise.withResolvers<void>()
  adapter.run=async ({emit,permission}: AgentTask)=>{
    emit({type:'identity',key:'fixture',value:'Fixture'})
    started.resolve(permission)
    await end.promise
    emit({type:'text',value:'OK'})
  }
  await ws.handle('setComposerSettings',{chatId,botId:id,permission:mode})
  await ws.handle('send',{chatId,recipients:[id],text:'Check the report'})
  try {
    assert.equal(await Promise.race([started.promise,Promise.all(ws.lanes.values())]),mode)
    await writeFile(join(files().homePath,'SOUL.md'),'Editor role.')
    await writeFile(join(files().homePath,'MEMORY.md'),'- Owner edited.\n')
  } finally { end.resolve() }
  await Promise.all(ws.lanes.values())
  assert.equal(ws.snapshot().tasks[0]!.status,'done')
  assert.equal(files().memory,'- Owner edited.\n')
  assert.equal(files().soul,'Editor role.')
})

test('interrupted native edits are isolated before the next private recall, preserving the latest settings',async t=>{
  const {ws,root,id,chatId}=await fixture(t)
  await ws.close()
  const module=new URL('../desktop/workspace.mts',import.meta.url).href
  const child=spawnSync(process.execPath,['--input-type=module','-e',`
    import { Workspace } from ${JSON.stringify(module)}
    import { writeFileSync } from 'node:fs'
    import { join } from 'node:path'
    const [root,id,chatId]=process.argv.slice(1)
    const adapter={permissionModes:['default','full'],async run({emit}){
      emit({type:'identity',key:'fixture',value:'Fixture'})
      const {homePath,revision}=ws.botProfiles.files(id)
      await ws.handle('botSaveFiles',{id,revision,soul:'Updated role.',memory:'- Updated facts.'})
      writeFileSync(join(homePath,'MEMORY.md'),'- Unverified fact.')
      writeFileSync(join(homePath,'SOUL.md'),'Unverified role.')
      process.exit(73)
    }}
    const ws=new Workspace({root,adapters:{codex:adapter}})
    await ws.handle('send',{chatId,recipients:[id],text:'Check the report',permission:'full'})
    await Promise.all(ws.lanes.values())
  `,root,id,chatId],{encoding:'utf8',timeout:15000})
  assert.equal(child.status,73,child.stderr)
  for(let i=0;i<2;i++) {
    const reopened=new Workspace({root,adapters:{codex:fixtureAdapter({})}})
    try {
      const side=await reopened.handle('botSideChat',{id})
      const prompt=reopened.botProfiles.runPrompt(reopened.bot(id),side,'hello')
      assert.doesNotMatch(prompt,/Unverified/)
      assert.match(prompt,/Updated facts/)
      assert.match(prompt,/Updated role/)
    } finally { await reopened.close() }
  }
})

test('ambiguous writable file conflicts remain recoverable outside the Bot home',async t=>{
  const {ws,root,id,chatId,files}=await fixture(t)
  const manager=ws.botProfiles.turnMemory
  const turn=manager.begin(id,chatId,'unused','',false)
  await writeFile(join(files().homePath,'MEMORY.md'),'- Edited independently.\n')
  manager.finish(turn,false)
  assert.equal(files().memory,'- Use pnpm.\n')
  const dir=join(root,'bot-profile-recovery')
  const copies=(await readdir(dir)).filter(name=>name.endsWith('MEMORY.md'))
  assert.equal(copies.length,1)
  assert.equal(await readFile(join(dir,copies[0]!),'utf8'),'- Edited independently.\n')
  assert.doesNotMatch(ws.botProfiles.runPrompt(ws.bot(id),chatId,'hello'),/Edited independently/)
})

test('restart completes a verified ledger write interrupted while advancing the native baseline',async t=>{
  const {ws,root,id,chatId,files}=await fixture(t)
  const manager=ws.botProfiles.turnMemory, ledger=ws.botProfiles.maintenance.memory
  manager.begin(id,chatId,'unused','',false)
  const before=files(), verified=before.memory+'- Verified update.\n'
  manager.recovery.checkpoint=()=>{throw new Error('simulated crash')}
  assert.throws(()=>ledger.commitChange(id,before,verified),/simulated crash/)
  await ws.close()
  const reopened=new Workspace({root,adapters:{codex:fixtureAdapter({})}})
  try {
    assert.equal(reopened.botProfiles.files(id).memory,verified)
    assert.equal(reopened.db.get('SELECT state FROM bot_memory_tidy_runs WHERE botId=? ORDER BY rowid DESC LIMIT 1',id)!.state,'applied')
    assert.equal(reopened.db.get('SELECT 1 FROM bot_profile_pending WHERE botId=?',id),undefined)
  } finally { await reopened.close() }
})

test('startup removes orphaned recovery snapshots without removing live ones or unrelated files',async t=>{
  const {ws,root,id,chatId,files}=await fixture(t)
  ws.botProfiles.turnMemory.begin(id,chatId,'unused','',false)
  await writeFile(join(files().homePath,'SOUL.md'),'Unverified role.')
  const dir=join(root,'bot-profile-recovery')
  const orphan='f'.repeat(64)+'.pending'
  const tmp=orphan+'.00000000-0000-4000-8000-000000000000'
  const old=(Date.now()-8*86_400_000)+'-00000000-0000-4000-8000-000000000000-MEMORY.md'
  for (const name of [orphan,tmp,old,'my.pending']) await writeFile(join(dir,name),'private')
  await ws.close()
  const reopened=new Workspace({root,adapters:{codex:fixtureAdapter({})}})
  try {
    assert.equal(reopened.botProfiles.files(id).soul,'Review.')
    const remaining=await readdir(dir)
    assert.deepEqual(remaining.filter(name=>name.includes('.pending')),['my.pending'])
    assert.ok(!remaining.includes(old))
    assert.ok(remaining.some(name=>name.endsWith('-SOUL.md')))
  } finally { await reopened.close() }
})

test('an overlapping read-only turn cannot accept or revert pending native edits',async t=>{
  const {ws,id,chatId,files}=await fixture(t)
  const manager=ws.botProfiles.turnMemory
  const writer=manager.begin(id,chatId,'unused','',false)
  const draft='- Unverified fact.\n'
  await writeFile(join(files().homePath,'MEMORY.md'),draft)
  const reader=manager.begin(id,chatId,'unused','',false,{readOnly:true})
  manager.finish(reader,true)
  assert.equal(files().memory,draft)
  assert.equal(ws.botProfiles.trustedFiles(id).memory,'- Use pnpm.\n')
  manager.finish(writer,false)
  assert.equal(files().memory,'- Use pnpm.\n')
})

test('restart preserves oversized native files byte-for-byte and restores an editable trusted pair',async t=>{
  const {ws,root,id,chatId,files}=await fixture(t)
  const before=files()
  ws.botProfiles.turnMemory.begin(id,chatId,'unused','',false)
  const edits={'MEMORY.md':Buffer.alloc(128*1024+1,0xff),'SOUL.md':Buffer.alloc(500_000,0x61)}
  for (const [name,bytes] of Object.entries(edits)) await writeFile(join(before.homePath,name),bytes)
  await ws.close()
  const reopened=new Workspace({root,adapters:{codex:fixtureAdapter({})}})
  try {
    assert.deepEqual(await reopened.handle('botFiles',{id}),before)
    const dir=join(root,'bot-profile-recovery')
    const copies=await readdir(dir)
    assert.equal(copies.length,2)
    for (const [name,bytes] of Object.entries(edits))
      assert.deepEqual(await readFile(join(dir,copies.find(file=>file.endsWith('-'+name))!)),bytes)
    await reopened.handle('botSaveFiles',{id,revision:before.revision,memory:'- Editable\n'})
    assert.equal(reopened.botProfiles.files(id).memory,'- Editable\n')
  } finally { await reopened.close() }
})

test('oversize recovery never copies a hard link or overwrites data without a verified checkpoint',async t=>{
  const {ws,root,id,chatId,files}=await fixture(t)
  const before=files(), manager=ws.botProfiles.turnMemory
  const path=join(before.homePath,'MEMORY.md'), dir=join(root,'bot-profile-recovery')
  const bytes=Buffer.alloc(128*1024+1,0x62)
  const turn=manager.begin(id,chatId,'unused','',false)
  await writeFile(path,bytes)
  await link(path,join(root,'outside'))
  assert.throws(()=>manager.finish(turn,false))
  assert.throws(files)
  await unlink(join(root,'outside'))
  const [pending]=await readdir(dir)
  const saved=await readFile(join(dir,pending!))
  await writeFile(join(dir,pending!),'{}')
  assert.throws(files,/恢复副本/)
  assert.deepEqual(await readFile(path),bytes)
  assert.deepEqual(await readdir(dir),[pending])
  await writeFile(join(dir,pending!),saved)
  assert.deepEqual(files(),before)
})

test('a failed quarantine leaves the oversized file and checkpoint available for another attempt',async t=>{
  const {ws,root,id,chatId,files}=await fixture(t)
  const before=files(), manager=ws.botProfiles.turnMemory
  const path=join(before.homePath,'MEMORY.md')
  const bytes=Buffer.alloc(200_000,0x65)
  const turn=manager.begin(id,chatId,'unused','',false)
  await writeFile(path,bytes)
  assert.throws(()=>manager.finish(turn,false))
  const directory=manager.recovery.directory
  manager.recovery.directory=()=>join(root,'unavailable')
  try {
    assert.throws(files,/bot-profile-recovery.*重试/)
    assert.deepEqual(await readFile(path),bytes)
    assert.ok(manager.recovery.pending.has(id))
    assert.ok((await readdir(join(root,'bot-profile-recovery'))).some(file=>file.endsWith('.pending')))
  } finally { manager.recovery.directory=directory }
  assert.deepEqual(files(),before)
})
