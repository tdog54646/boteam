import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { applyWorkspaceRestore, exportWorkspaceBackup, stageWorkspaceRestore } from '../desktop/settings-data.mts'
import { parsePlugin } from '../desktop/plugins/manifest.mts'
import { builtinPlugins } from './fixtures/plugins/catalog.mts'
import { Workspace } from '../desktop/workspace.mts'
import { fixtureAdapter } from './fixtures/agent-adapter.mts'
import { partial } from './fixtures/partial.mts'
import type { WindowContext } from '../desktop/workspace-types.mts'
import { applySections } from '../shared/workspace-sections.mts'
import { readWorkspaceSection } from '../desktop/workspace-snapshot.mts'

const legacy=(id:string)=>Buffer.from(JSON.stringify(builtinPlugins.find(item=>item.id===id)))

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'boteam-plugin-'))
  const updates: string[] = []
  const open = (pluginSafeMode=false) => new Workspace({root, pluginSafeMode, adapters: {codex: fixtureAdapter({})}, notifySection: section => updates.push(section)})
  const ws = open()
  t.after(async () => {await ws.close(); await rm(root,{recursive:true, force:true})})
  const view = partial<WindowContext>({documentRevision: 1})
  return {ws, root, open, updates, view}
}

test('the offline plugin catalog is browsable without accounts and never installs on browse', async t => {
  const {ws} = await fixture(t)
  const page = await ws.handle('pluginList', {})
  assert.equal(page.total,2)
  assert.equal(page.entries.filter(entry => entry.install).length, 0)
  assert.ok(page.entries.some(entry => entry.id === 'excalidraw'))
  assert.ok(page.entries.every(entry => entry.source === 'builtin'))
  assert.equal(ws.snapshot().pluginRevision, 0)
})

test('plugin revisions are validated and coalesced without exposing plugin bodies in snapshots', async t => {
  const {ws,view,updates} = await fixture(t)
  const before = {...ws.snapshot(), agentVersions:{}, agentUpdates:{}}
  const preview = await ws.plugins.pick(view, {builtin:'excalidraw'})
  assert.equal(preview.manifest.id,'excalidraw')
  const input = {previewId:preview.previewId, digest:preview.digest, operationId:randomUUID()}
  assert.throws(() => ws.plugins.install({...view},input))
  const installed = ws.plugins.install(view,input)
  assert.equal(installed.enabled,false)
  assert.deepEqual(updates, ['plugins'])
  assert.deepEqual(ws.plugins.install(view,input),installed)
  assert.equal((await ws.handle('pluginReceipt',{operationId:input.operationId}))?.id,installed.id)
  assert.equal(ws.snapshot().pluginRevision,1)
  const change = readWorkspaceSection(ws.db, partial({}), 'plugins')
  assert.deepEqual(change, {section:'plugins',pluginRevision:1})
  assert.ok(applySections(before,[change]))
  assert.equal(before.pluginRevision,1)
  assert.equal(applySections(before,[{section:'plugins',pluginRevision:0}]),false)
  assert.equal(applySections(before,[{section:'plugins',pluginRevision:NaN}]),false)
  assert.ok(!JSON.stringify(before).includes('excalidraw'))
})

test('approval is scoped to a live Bot and chat, and a stale confirmation cannot insert a draft', async t => {
  const {ws,view} = await fixture(t)
  ws.db.run("INSERT INTO accounts(id,provider,identity,info) VALUES('a','codex','local',?)", JSON.stringify({status:'ready'}))
  const botId = await ws.handle('createBot',{accountId:'a',name:'Ada'})
  const chatId = await ws.handle('botHome',{id:botId})
  const other = await ws.handle('botSideChat',{id:botId})
  view.viewedChatId = chatId
  const preview = await ws.plugins.pick(view,{},legacy('session-review'))
  const first = ws.plugins.install(view,{...ticket(preview),operationId:randomUUID()})
  const scope = {botId,chatId}
  const review = ws.plugins.prepareReview({...target(first),digest:first.digest,scope,capabilities:['draft.insert','items.readCounts']})
  const active = review.commit()
  const entries = await ws.handle('pluginContributions',scope,view)
  assert.equal(entries.length,1)
  const command = entries[0]!.commands[0]!
  assert.ok(command)
  const proposal = await ws.handle('pluginAction',{ref:command.ref,language:'zh'},view)
  assert.ok(proposal.text?.includes('复盘'))
  assert.ok(proposal.confirm)
  assert.equal(ws.db.get('SELECT id FROM tasks'),undefined)
  await assert.rejects(ws.handle('pluginAction',{ref:command.ref,language:'en'},{...view}))
  view.viewedChatId = other
  assert.deepEqual(await ws.handle('pluginContributions',{botId,chatId:other},view),[])
  view.viewedChatId = chatId
  const pending = ws.plugins.prepareReview({...target(active),digest:active.digest,scope,capabilities:['draft.insert']})
  const disabled = await ws.handle('pluginDisable',target(active))
  assert.throws(()=>pending.commit())
  ws.plugins.prepareReview({...target(disabled),digest:active.digest,scope,capabilities:['draft.insert']}).commit()
  await assert.rejects(ws.handle('pluginAction',{ref:proposal.confirm,language:'zh',confirm:true},view))
  const next = await ws.handle('pluginContributions',scope,view)
  assert.equal(next[0]?.cards.length,0)
  const again = await ws.handle('pluginAction',{ref:next[0]!.commands[0]!.ref,language:'en'},view)
  const accept = {ref:again.confirm!,language:'en' as const,confirm:true}
  assert.equal((await ws.handle('pluginAction',accept,view)).text, again.text)
  await assert.rejects(ws.handle('pluginAction',accept,view))
  assert.equal(ws.db.get('SELECT id FROM tasks'),undefined)
  assert.ok(!(await ws.handle('pluginActivity',{id:first.id})).some(row=>JSON.stringify(row).includes(again.text!)))
})

function ticket(preview: {previewId:string;digest:string}) {
  return {previewId:preview.previewId,digest:preview.digest}
}
function target(record: {id:string;revision:number}) {
  return {id:record.id,revision:record.revision,operationId:randomUUID()}
}

test('disabled installs survive reopen and removing a plugin invalidates its old grants and version', async t => {
  const {ws,view,open} = await fixture(t)
  const preview = await ws.plugins.pick(view,{},legacy('session-review'))
  const installed = ws.plugins.install(view,{...ticket(preview),operationId:randomUUID()})
  await ws.close()
  const other = open()
  try {
    const detail = await other.handle('pluginDetail',{id:installed.id})
    assert.equal(detail.install.enabled,false)
    assert.equal(detail.manifest.id,'session-review')
    assert.throws(()=>other.plugins.prepareRemoval({...target(installed),revision:0}))
    other.plugins.prepareRemoval(target(installed)).commit()
    await assert.rejects(other.handle('pluginDetail',{id:installed.id}))
    assert.equal(other.db.get('SELECT 1 FROM plugin_versions'),undefined)
  } finally {await other.close()}
})

async function activated(t:TestContext,builtin='session-review') {
  const test = await fixture(t)
  const {ws,view}=test
  ws.db.run("INSERT INTO accounts(id,provider,identity,info) VALUES('a','codex','owner',?)",JSON.stringify({status:'ready'}))
  const botId=await ws.handle('createBot',{accountId:'a',name:'Ada'})
  const chatId=await ws.handle('botHome',{id:botId})
  const scope={botId,chatId}
  view.viewedChatId=chatId
  // Recreate an installation made by a previous BoTeam version. It must remain
  // functional but must not reappear as a new download in the system catalog.
  const preview=parsePlugin(legacy(builtin))
  const initial=ws.db.transaction(()=>ws.plugins.store.install(preview,'builtin'))
  const active=ws.plugins.prepareReview({...target(initial),digest:initial.digest,scope,
    capabilities:preview.manifest.capabilities.map(c=>c.id)}).commit()
  return {...test,scope,active}
}

test('candidate content stays dormant until review and rollback cannot restore earlier grants',async t=>{
  const {ws,view,scope,active:builtin}=await activated(t)
  const m=builtinPlugins[0]!
  const local=await ws.plugins.pick(view,{},Buffer.from(JSON.stringify(m)))
  const base=ws.plugins.install(view,{...ticket(local),operationId:randomUUID()})
  assert.notEqual(base.id,builtin.id)
  const current=ws.plugins.prepareReview({...target(base),digest:base.digest,scope,capabilities:['draft.insert']}).commit()
  const changed=Buffer.from(JSON.stringify({...m,version:'1.1.0',name:'New package'}))
  await assert.rejects(ws.plugins.pick(view,{},changed))
  await assert.rejects(ws.plugins.pick(view,{target:builtin.id},changed))
  await assert.rejects(ws.plugins.pick(view,{target:base.id},Buffer.from(JSON.stringify({...m,name:'Replace'}))))
  const upgrade=await ws.plugins.pick(view,{target:base.id},changed)
  const staged=ws.plugins.install(view,{...ticket(upgrade),operationId:randomUUID()})
  assert.equal(staged.digest,current.digest)
  assert.equal(staged.candidate?.version,'1.1.0')
  assert.equal(staged.enabled,true)
  assert.equal((await ws.handle('pluginDetail',{id:base.id})).manifest.version,'1.0.0')
  assert.deepEqual((await ws.handle('pluginDetail',{id:base.id})).grants[0]?.capabilities,['draft.insert'])
  const replacement=Buffer.from(JSON.stringify({...m,version:'1.1.0',name:'Replace pending'}))
  await assert.rejects(ws.plugins.pick(view,{target:base.id},replacement))
  assert.throws(()=>ws.plugins.prepareReview({...target(staged),digest:upgrade.digest,scope,capabilities:['items.readCounts']}))
  const active=ws.plugins.prepareReview({...target(staged),digest:upgrade.digest,scope,capabilities:['draft.insert','items.readCounts']}).commit()
  assert.equal(active.previous?.version,'1.0.0')
  assert.equal(active.candidate,undefined)
  assert.equal((await ws.handle('pluginDetail',{id:base.id})).manifest.name,'New package')
  const prior=ws.plugins.prepareReview({...target(active),digest:base.digest,scope,capabilities:['draft.insert']}).commit()
  assert.equal(prior.version,'1.0.0')
  assert.equal(prior.previous?.version,'1.1.0')
  assert.deepEqual((await ws.handle('pluginDetail',{id:base.id})).grants.map(g=>g.capabilities),[['draft.insert']])
  assert.deepEqual((await ws.handle('pluginActivity',{id:base.id})).map(e=>e.action),['rollback','update','stage','enable','install'])
  await assert.rejects(ws.plugins.pick(view,{target:base.id},replacement))
})

test('progress reads only this bot and chat, counts legacy states and honours validated display preferences',async t=>{
  const {ws,view,scope,active}=await activated(t)
  const {botId,chatId}=scope
  const other=await ws.handle('createBot',{accountId:'a',name:'Ben'})
  const side=await ws.handle('botSideChat',{id:botId})
  const record=(status:string,actor=botId,chat=chatId)=>ws.db.run(
    'INSERT INTO bot_items(id,botId,chatId,title,status,updatedAt) VALUES(?,?,?,?,?,?)',
    randomUUID(),actor,chat,'private task detail',status,Date.now())
  for(const status of ['open','planned','done','done','working','needs_you','waiting']) record(status)
  record('working',other)
  record('done',botId,side)
  const card=async()=> {
    const entries=await ws.handle('pluginContributions',scope,view)
    return ws.handle('pluginAction',{ref:entries[0]!.cards[0]!.ref,language:'en'},view)
  }
  const current=await card()
  assert.deepEqual(current.counts,{planned:2,working:1,done:2,waiting:1,needs_you:1,canceled:0})
  assert.ok(current.button && current.time)
  assert.ok(!JSON.stringify(current).includes('private task detail'))
  assert.equal(current.showCompleted,false)
  await assert.rejects(ws.handle('pluginConfigure',{...target(active),key:'show-completed',value:'wrong'}))
  const change={...target(active),key:'show-completed',value:true}
  const saved=await ws.handle('pluginConfigure',change)
  assert.equal((await card()).showCompleted,true)
  assert.deepEqual(await ws.handle('pluginConfigure',change),saved)
  await assert.rejects(ws.handle('pluginConfigure',{...change,value:false}))
  await assert.rejects(ws.handle('pluginConfigure',{...change,operationId:randomUUID()}))
  assert.equal((await ws.handle('pluginDetail',{id:active.id})).settings['show-completed'],true)
})

test('chat, group, guest and new direct draft scopes are independent and grants can be revoked separately',async t=>{
  const {ws,view,scope,active}=await activated(t)
  const other=await ws.handle('createBot',{accountId:'a',name:'Ben'})
  const guest=await ws.handle('createBot',{accountId:'a',name:'Cam'})
  const chatId=await ws.handle('botCreateGroup',{name:'Team',members:[scope.botId,other],replyMode:{kind:'mentions'}})
  const group={botId:scope.botId,chatId}
  const draft={botId:scope.botId,chatId:null}
  view.viewedChatId=chatId
  assert.deepEqual(await ws.handle('pluginContributions',group,view),[])
  const base={...target(active),digest:active.digest,scope:group,capabilities:['draft.insert']}
  assert.throws(()=>ws.plugins.prepareReview({...base,scope:{botId:guest,chatId}}))
  assert.throws(()=>ws.plugins.prepareReview({...base,capabilities:['draft.insert','items.readCounts']}))
  assert.throws(()=>ws.plugins.prepareReview({...base,scope:draft,capabilities:['draft.insert','items.readCounts']}))
  const added=ws.plugins.prepareReview(base).commit()
  const menu=await ws.handle('pluginContributions',group,view)
  assert.equal(menu[0]!.cards.length,0)
  assert.ok(menu[0]!.commands.length)
  assert.deepEqual(await ws.handle('pluginContributions',{botId:other,chatId},view),[])
  const next=ws.plugins.prepareReview({...base,...target(added),scope:draft}).commit()
  view.viewedChatId=null
  assert.equal((await ws.handle('pluginContributions',draft,view)).length,1)
  const side=await ws.handle('botSideChat',{id:scope.botId})
  view.viewedChatId=side
  assert.deepEqual(await ws.handle('pluginContributions',{...scope,chatId:side},view),[])
  await ws.handle('pluginDisable',{...target(next),scope:group})
  assert.equal((await ws.handle('pluginDetail',{id:active.id})).grants.length,2)
  view.viewedChatId=scope.chatId
  assert.equal((await ws.handle('pluginContributions',scope,view))[0]?.cards.length,1)
})

test('tool checks expose no server details and cannot reactivate a manual edit or delete a Bot tool',async t=>{
  const {ws,view,scope,active}=await activated(t,'doc-search')
  const id=scope.botId
  const {revision}=await ws.handle('botOwnTools',{id})
  const tool={name:'notes',command:'fixture-only',args:['private argument']}
  const config=await ws.handle('botSetOwnTool',{id,revision,tool})
  const available=await ws.handle('pluginServices',{botId:id})
  assert.deepEqual(available,{names:['notes'],revision:config.revision})
  const entries=await ws.handle('pluginContributions',scope,view)
  const check=(ref:string)=>ws.handle('pluginAction',{ref,language:'zh'},view)
  assert.equal((await check(entries[0]!.services[0]!.ref)).status,'unbound')
  const link={ref:'docs',name:'notes',revision:config.revision}
  const grant={...target(active),scope,digest:active.digest,capabilities:['draft.insert','service.check'],bindings:[link]}
  assert.throws(()=>ws.plugins.prepareReview({...grant,bindings:[{...link,name:'missing'}]}))
  const linked=ws.plugins.prepareReview(grant).commit()
  const service=(await ws.handle('pluginContributions',scope,view))[0]!.services[0]!
  const good=await check(service.ref)
  assert.equal(good.status,'configured')
  assert.deepEqual(Object.keys(good).sort(),['status','time'])
  const file=join(ws.botProfiles.home(id),'.boteam','bot-tools.json')
  await writeFile(file,JSON.stringify({servers:[{...tool,args:['changed']}]}))
  assert.equal((await check(service.ref)).status,'changed')
  await assert.rejects(ws.handle('pluginServices',{botId:id}))
  ws.plugins.prepareRemoval(target(linked)).commit()
  assert.ok((await readFile(file,'utf8')).includes('changed'))
})

test('account reassignment revokes live and in-flight grants even when the same identity returns',async t=>{
  const {ws,scope,active,view,open}=await activated(t)
  const id=active.id
  const base={...target(active),digest:active.digest,scope,capabilities:['draft.insert']}
  const pending=ws.plugins.prepareReview(base)
  const menu=await ws.handle('pluginContributions',scope,view)
  const ref=menu[0]!.commands[0]!.ref
  ws.db.run("INSERT INTO accounts(id,provider,identity,info) VALUES('b','codex','other',?)",JSON.stringify({status:'ready'}))
  const changeOwner=()=>{
    for(const accountId of ['b','a']) ws.db.run('UPDATE bots SET accountId=? WHERE id=?',accountId,scope.botId)
  }
  changeOwner()
  assert.throws(()=>pending.commit())
  await assert.rejects(ws.handle('pluginAction',{ref,language:'en'},view))
  const revoked=await ws.handle('pluginDetail',{id})
  assert.deepEqual(revoked.grants,[])
  assert.equal(revoked.install.enabled,false)
  const late=ws.plugins.prepareReview({...base,...target(revoked.install)})
  changeOwner()
  assert.throws(()=>late.commit())
  const race=ws.plugins.prepareReview({...base,...target(revoked.install)})
  ws.invalidateCatalogs('a')
  assert.throws(()=>race.commit())
  await ws.close()
  const next=open()
  try {
    assert.deepEqual((await next.handle('pluginDetail',{id})).grants,[])
    assert.deepEqual(await next.handle('pluginContributions',scope,view),[])
  } finally {await next.close()}
})

test('pausing or archiving a bot must not leave dormant privileges when it comes back',async t=>{
  const {ws,scope,active,view}=await activated(t)
  await ws.handle('botConfigure',{id:scope.botId,paused:true})
  assert.deepEqual(await ws.handle('pluginContributions',scope,view),[])
  await ws.handle('botConfigure',{id:scope.botId,paused:false})
  assert.deepEqual(await ws.handle('pluginContributions',scope,view),[])
  const detail=await ws.handle('pluginDetail',{id:active.id})
  assert.equal(detail.install.enabled,false)
  ws.plugins.prepareReview({...target(detail.install),digest:active.digest,scope,capabilities:['draft.insert']}).commit()
  ws.db.run('UPDATE bots SET archived=1 WHERE id=?',scope.botId)
  ws.db.run('UPDATE bots SET archived=0 WHERE id=?',scope.botId)
  assert.deepEqual(await ws.handle('pluginContributions',scope,view),[])
})

test('plugin data stays local even when a workspace is restored on the same machine',async t=>{
  const {ws,root,scope,active,open}=await activated(t)
  const dir=await mkdtemp(join(tmpdir(),'boteam-plugin-backup-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const file=join(dir,'archive.boteam')
  await exportWorkspaceBackup(root,file)
  const bytes=await readFile(file)
  for(const text of ['plugin_installs',active.id,active.digest,'session-review']) assert.ok(!bytes.includes(text))
  await ws.close()
  await stageWorkspaceRestore(root,file)
  await applyWorkspaceRestore(root)
  const next=open()
  try {
    assert.ok(next.snapshot().bots.some(bot=>bot.id===scope.botId))
    assert.ok((await next.handle('pluginList',{})).entries.every(entry=>!entry.install))
    assert.equal(next.db.get('SELECT id FROM plugin_grants'),undefined)
    assert.equal(next.db.get('SELECT installId FROM plugin_audit'),undefined)
    assert.equal(next.snapshot().pluginRevision,0)
  } finally {await next.close()}
})

test('an aborted audit write cannot publish an approval, and a failed revocation stops use immediately',async t=>{
  const {ws,view,scope,active,updates}=await activated(t)
  const before=updates.length
  const {id,digest}=active
  const blocked=ws.plugins.prepareReview({...target(active),digest,scope:{botId:scope.botId,chatId:null},capabilities:['draft.insert']})
  const proposal=await ws.handle('pluginAction',{ref:(await ws.handle('pluginContributions',scope,view))[0]!.commands[0]!.ref,language:'zh'},view)
  ws.db.db.exec("CREATE TRIGGER deny_audit BEFORE INSERT ON plugin_audit BEGIN SELECT RAISE(ABORT,'unavailable'); END;")
  assert.throws(()=>blocked.commit())
  assert.equal(updates.length,before)
  assert.equal((await ws.handle('pluginDetail',{id})).grants.length,1)
  await assert.rejects(ws.handle('pluginDisable',target(active)))
  ws.db.db.exec('DROP TRIGGER deny_audit')
  assert.deepEqual(await ws.handle('pluginContributions',scope,{...view}),[])
  await assert.rejects(ws.handle('pluginAction',{ref:proposal.confirm!,language:'zh',confirm:true},view))
  const current=await ws.handle('pluginDetail',{id})
  assert.equal(current.install.enabled,false)
  await ws.handle('pluginDisable',target(current.install))
  assert.deepEqual((await ws.handle('pluginDetail',{id})).grants,[])
})

test('a corrupt plugin is isolated without blocking the catalog or unrelated active plugins',async t=>{
  const {ws,view,active,scope}=await activated(t)
  const m=await ws.plugins.pick(view,{},legacy('editor'))
  const second=ws.plugins.install(view,{...ticket(m),operationId:randomUUID()})
  ws.plugins.prepareReview({...target(second),digest:second.digest,scope,capabilities:['draft.insert']}).commit()
  ws.db.run("UPDATE plugin_installs SET candidate='bad digest' WHERE id=?",active.id)
  assert.deepEqual((await ws.handle('pluginContributions',scope,view)).map(item=>item.id),[second.id])
  ws.db.run('UPDATE plugin_installs SET candidate=NULL WHERE id=?',active.id)
  ws.db.run('UPDATE plugin_versions SET content=? WHERE installId=?',Buffer.from('not JSON'),active.id)
  const menu=await ws.handle('pluginContributions',scope,view)
  assert.deepEqual(menu.map(item=>item.id),[second.id])
  const entries=(await ws.handle('pluginList',{})).entries
  const bad=entries.find(item=>item.install?.id===active.id)?.install
  assert.equal(bad?.quarantined,true)
  assert.equal(bad?.enabled,false)
  ws.plugins.prepareRemoval(target(bad!)).commit()
  assert.equal((await ws.handle('pluginContributions',scope,view))[0]?.id,second.id)
})

test('safe mode keeps data available for removal, and a future schema does not break chat',async t=>{
  const {ws,active,scope,view,open}=await activated(t)
  await ws.close()
  const safe=open(true)
  try {
    const list=await safe.handle('pluginList',{})
    assert.equal(list.safeMode,true)
    assert.equal(list.entries.find(item=>item.install?.id===active.id)?.install?.enabled,false)
    assert.deepEqual(await safe.handle('pluginContributions',scope,view),[])
    assert.throws(()=>safe.plugins.prepareReview({...target(active),digest:active.digest,scope,capabilities:['draft.insert']}))
    safe.db.run('UPDATE plugin_state SET schemaVersion=888')
  } finally {await safe.close()}
  const future=open()
  try {
    await assert.rejects(future.handle('pluginList',{}),/更新版本/)
    assert.ok(future.snapshot().bots.some(item=>item.id===scope.botId))
    assert.equal(future.snapshot().pluginRevision,0)
    assert.deepEqual(await future.handle('pluginContributions',scope,view),[])
    assert.equal(future.db.get('SELECT id FROM plugin_installs')?.id,active.id)
  } finally {await future.close()}
})

test('rejecting a stale scope request does not suspend an unrelated live grant',async t=>{
  const {ws,view,scope,active}=await activated(t)
  await assert.rejects(ws.handle('pluginDisable',{...target(active),scope:{botId:scope.botId,chatId:null}}))
  assert.equal((await ws.handle('pluginContributions',scope,view)).length,1)
})

test('the activity view never displays expired entries even when the process stays open',async t=>{
  const {ws,active}=await activated(t)
  ws.db.run('UPDATE plugin_audit SET time=1 WHERE installId=?',active.id)
  assert.deepEqual(await ws.handle('pluginActivity',{id:active.id}),[])
})

test('a fresh authorization for the same service invalidates the old link without exposing the grant or URL',async t=>{
  const {ws,scope,view,active}=await activated(t,'doc-search')
  const id=scope.botId
  const tool={name:'docs',url:'http://127.0.0.1:5277/mcp'}
  await ws.handle('botSetOwnTool',{id,revision:(await ws.handle('botOwnTools',{id})).revision,tool})
  const firstGrant=randomUUID()
  ws.db.run("INSERT INTO bot_oauth_tools VALUES(?,?,?,?,NULL,'connected')",id,tool.name,tool.url,firstGrant)
  const available=await ws.handle('pluginServices',{botId:id})
  assert.ok(!JSON.stringify(available).includes(tool.url))
  assert.ok(!JSON.stringify(available).includes(firstGrant))
  const grant={...target(active),scope,digest:active.digest,capabilities:['draft.insert','service.check'],
    bindings:[{ref:'docs',name:tool.name,revision:available.revision}]}
  const enabled=ws.plugins.prepareReview(grant).commit()
  const pending=ws.plugins.prepareReview({...grant,...target(enabled)})
  const menu=await ws.handle('pluginContributions',scope,view)
  const check=async()=>ws.handle('pluginAction',{ref:menu[0]!.services[0]!.ref,language:'zh'},view)
  assert.equal((await check()).status,'configured')
  ws.db.run("UPDATE bot_oauth_tools SET state='disconnected' WHERE botId=?",id)
  assert.equal((await check()).status,'login')
  ws.db.run("UPDATE bot_oauth_tools SET state='connected',grant=? WHERE botId=?",randomUUID(),id)
  assert.equal((await check()).status,'changed')
  assert.throws(()=>pending.commit())
  assert.notEqual((await ws.handle('pluginServices',{botId:id})).revision,available.revision)
})

test('unavailable accounts cannot approve or run plugin commands',async t=>{
  const {ws,scope,view,active}=await activated(t)
  const command=(await ws.handle('pluginContributions',scope,view))[0]!.commands[0]!
  const pending=ws.plugins.prepareReview({...target(active),digest:active.digest,scope,capabilities:['draft.insert']})
  ws.db.run('UPDATE accounts SET info=? WHERE id=?',JSON.stringify({status:'login'}),'a')
  await assert.rejects(ws.handle('pluginAction',{ref:command.ref,language:'en'},view))
  assert.throws(()=>pending.commit())
  assert.deepEqual(await ws.handle('pluginContributions',scope,view),[])
})

test('two windows can review the same download but only one installation is stored',async t=>{
  const {ws,view}=await fixture(t)
  const second={...view}
  const {bytes}=await ws.plugins.exportFile({builtin:'image-markup'})
  const [left,right]=await Promise.all([ws.plugins.pick(view,{},bytes),ws.plugins.pick(second,{},bytes)])
  const a=ws.plugins.install(view,{...ticket(left),operationId:randomUUID()})
  const b=ws.plugins.install(second,{...ticket(right),operationId:randomUUID()})
  assert.equal(a.id,b.id)
  assert.equal(b.enabled,false)
  assert.equal(ws.db.get('SELECT count(*) AS n FROM plugin_installs')?.n,1)
  assert.equal(ws.db.get('SELECT count(*) AS n FROM plugin_versions')?.n,1)
})

test('every legacy v1 download can be imported locally and its reviewed actions still work on restart',async t=>{
  const {ws,view,scope,active,open}=await activated(t)
  await ws.handle('pluginDisable',target(active))
  for (const item of builtinPlugins) {
    const bytes=legacy(item.id)
    const preview=await ws.plugins.pick(view,{},bytes)
    const local=ws.plugins.install(view,{...ticket(preview),operationId:randomUUID()})
    assert.equal(local.enabled,false)
    const review=ws.plugins.prepareReview({...target(local),digest:local.digest,
      scope:item.execution==='data'?undefined:scope,capabilities:item.capabilities.map(c=>c.id)})
    assert.equal(review.source,'local')
    assert.equal(review.commit().enabled,true)
    const saved=await ws.plugins.exportFile({id:local.id})
    assert.deepEqual(saved.bytes,bytes)
  }
  await ws.close()
  const next=open()
  try {
    const {entries}=await next.handle('pluginList',{})
    const installed=entries.filter(entry=>entry.source==='local' && entry.install?.enabled)
    assert.equal(installed.length,12)
    const menu=await next.handle('pluginContributions',scope,view)
    assert.equal(menu.length,11)
    assert.ok(menu.every(item=>item.source==='local'))
    const commands=menu.flatMap(item=>item.commands)
    assert.equal(commands.length,22)
    for (const {ref} of commands) {
      for (const language of ['zh','en'] as const) {
        const {confirm,text}=await next.handle('pluginAction',{ref,language},view)
        assert.ok(confirm && text?.trim())
        const result=await next.handle('pluginAction',{ref:confirm,confirm:true,language},view)
        assert.equal(result.text,text)
      }
    }
    assert.equal(menu.flatMap(item=>item.cards).length,3)
    assert.equal(menu.flatMap(item=>item.services).length,1)
    assert.equal(next.db.get('SELECT id FROM tasks'),undefined)
  } finally {await next.close()}
})
