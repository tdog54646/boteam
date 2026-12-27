import { mutable, partial } from './fixtures/partial.mts'
import type { ItemTask } from './fixtures/task.mts'
import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Workspace } from '../desktop/workspace.mts'
import { appendBotJournal, appendItemClosure } from '../desktop/bot-home-template.mts'
import { installItemJournal } from '../desktop/bot-item-journal.mts'

async function fixture(t: TestContext,adapter={}) {
  const root = await mkdtemp(join(tmpdir(),'boteam-close-journal-'))
  const ws = new Workspace(partial({root,adapters:{codex:adapter}}))
  t.after(async()=>{await ws.close();await rm(root,{recursive:true,force:true})})
  ws.db.run("INSERT INTO accounts(id,provider,identity,info) VALUES('a','codex','owner',?)",JSON.stringify({status:'ready'}))
  const id=await ws.handle('createBot',{name:'Keeper',accountId:'a'}), chatId=await ws.handle('botHome',{id})
  const home=ws.botProfiles.home(id), date=new Date()
  const journal=join(home,'memory','journal',date.getFullYear()+'-'+String(date.getMonth()+1).padStart(2,'0')+'.md')
  return {id,chatId,home,journal,ws,root}
}

test('a verified native Bot journals an actual close, with PRs and same-day replay protection',async t=>{
  const {ws,id,chatId,home,journal}=await fixture(t,{async run({account,emit,itemTool}: ItemTask) {
    emit({type:'identity',key:account.identity,value:'Keeper'})
    emit({type:'session',value:'thread'})
    const created=await itemTool.call({action:'create',title:'Release notes',doneMeans:'Publish the notes'})
    // These PRs are citations in the release notes. The journal must
    // preserve all three even though the deliverable is the notes alone.
    const linked=await itemTool.call({action:'link',itemId:created.id,purpose:'reference',refs:['a/r#2','b/r#2','a/r#3']})
    const args={action:'update',itemId:created.id,version:linked.version,status:'done'}
    await itemTool.call(args)
    await itemTool.call(args)
    emit({type:'text',value:'Published.'})
  }})
  await writeFile(journal,'original notes')
  await ws.handle('send',{chatId,recipients:[id],text:'Publish the notes'})
  while(ws.lanes.size) await Promise.all(ws.lanes.values())
  assert.equal(ws.db.get('SELECT status FROM tasks')!.status,'done')
  let text=await readFile(journal,'utf8')
  assert.ok(text.startsWith('original notes\n'))
  for (const ref of ['a/r#2','b/r#2','#3']) assert.ok(text.includes('item #1 | done | PR '+ref+' | Release notes'))
  assert.doesNotMatch(text,/unknown|planned|working/)
  const itemId=ws.botProfiles.items.get(id,'#1').id
  await ws.handle('botSetItem',{id,itemId,status:'working'})
  await ws.handle('botSetItem',{id,itemId,status:'canceled'})
  assert.equal(await readFile(journal,'utf8'),text)
  const nextDay=new Date(); nextDay.setDate(nextDay.getDate()+1)
  assert.equal(appendItemClosure(home,{itemId,number:1,createdAt:nextDay.getTime(),title:'Release notes',status:'done'},[],''),true)
})

test('failed journal append preserves the committed status and retries only in its owning Bot home',async t=>{
  const {ws,id,chatId,home,journal,root}=await fixture(t)
  const other=await ws.handle('createBot',{name:'Another Bot',accountId:'a'})
  const original=await readFile(journal,'utf8')
  const item=ws.botProfiles.items.create({botId:id,chatId,title:'Acceptance report'})
  await ws.handle('botSetItem',{id,itemId:item.id,status:'working'})
  assert.equal(await readFile(journal,'utf8'),original)
  const external=join(root,'protected')
  await writeFile(external,'untouched')
  await rename(journal,journal+'.original')
  await symlink(external,journal)
  await ws.handle('botSetItem',{id,itemId:item.id,status:'done'})
  assert.equal(ws.botProfiles.items.get(id,item.id).status,'done')
  assert.equal(ws.db.get('SELECT botId FROM bot_item_journal_pending')!.botId,id)
  ws.botProfiles.home(other)
  assert.equal(ws.db.get('SELECT botId FROM bot_item_journal_pending')!.botId,id)
  assert.equal(await readFile(external,'utf8'),'untouched')
  await rm(journal); await rename(journal+'.original',journal)
  assert.equal(ws.botProfiles.home(id),home)
  assert.equal(ws.db.all('SELECT * FROM bot_item_journal_pending').length,0)
  assert.equal((await readFile(journal,'utf8')).split('Acceptance report').length,2)
})

test('migration catches up recently closed items without duplicating existing legacy markers',async t=>{
  const {ws,id,chatId,home,journal}=await fixture(t)
  // Recreate a prior installation that recorded close events but did not have the new queue.
  ws.db.db.exec('DROP TRIGGER bot_item_closed; DROP TABLE bot_item_journal_pending')
  mutable(ws.botProfiles.items).afterWrite=undefined
  const original=ws.botProfiles.items.create({botId:id,chatId,title:'Previously recorded'})
  const done=ws.botProfiles.items.update({botId:id,itemId:original.id,status:'done',actor:'user'})
  appendBotJournal(home,{id:done.id+'-'+done.updatedAt,kind:'事项已完成',text:done.title},done.updatedAt)
  ws.botProfiles.items.create({botId:id,chatId,title:'Too old',status:'done',now:Date.now()-3*86400000})
  ws.botProfiles.items.create({botId:id,chatId,title:'Recent close',status:'canceled',actor:'user'})
  ws.botProfiles.items.create({botId:id,chatId,title:'Unfinished'})
  installItemJournal(ws.db)
  ws.botProfiles.home(id)
  await ws.handle('botSetItem',{id,itemId:done.id,status:'working'})
  await ws.handle('botSetItem',{id,itemId:done.id,status:'canceled'})
  const text=await readFile(journal,'utf8')
  assert.equal(text.split('Previously recorded').length,2)
  assert.match(text,/item #3 \| canceled \| Recent close/)
  assert.doesNotMatch(text,/Too old|Unfinished/)
})

test('a portable backup keeps undelivered closes and does not regenerate dormant historical work',async t=>{
  const {ws,id,chatId,root}=await fixture(t)
  const temp=await mkdtemp(join(tmpdir(),'boteam-journal-restore-'))
  t.after(()=>rm(temp,{recursive:true,force:true}))
  const {applyWorkspaceRestore,exportWorkspaceBackup,stageWorkspaceRestore}=await import('../desktop/settings-data.mts')
  const now=Date.now()-3*86400000
  mutable(ws.botProfiles.items).afterWrite=undefined
  const input={botId:id,chatId,now,status:'done',actor:'user'} as const
  const silent=ws.botProfiles.items.create(partial({...input,title:'Historic record only'}))
  ws.botProfiles.items.create(partial({...input,title:'Write after restart'}))
  ws.db.run('DELETE FROM bot_item_journal_pending WHERE eventId=?',silent.activity[0]!.id)
  const file=join(temp,'portable.boteam'),target=join(temp,'restored')
  await exportWorkspaceBackup(root,file)
  const empty=new Workspace({root:target,adapters:{}})
  await empty.close()
  await stageWorkspaceRestore(target,file)
  await applyWorkspaceRestore(target)
  const next=new Workspace({root:target,adapters:{}})
  try {
    const date=new Date(now)
    const month=date.getFullYear()+'-'+String(date.getMonth()+1).padStart(2,'0')
    const text=await readFile(join(next.botProfiles.home(id),'memory','journal',month+'.md'),'utf8')
    assert.match(text,/Write after restart/)
    assert.doesNotMatch(text,/Historic record only/)
    assert.equal(next.db.all('SELECT * FROM bot_item_journal_pending').length,0)
  } finally { await next.close() }
})
