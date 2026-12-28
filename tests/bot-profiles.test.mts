import type { Payload } from '../shared/ipc.mts'
import { partial } from './fixtures/partial.mts'
import { fixtureAdapter } from './fixtures/agent-adapter.mts'
import type { AgentTask } from '../desktop/adapters/types.mts'
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Workspace } from '../desktop/workspace.mts'

const groupDefaults = {proactiveDelegation:true,autoRelay:true}

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'boteam-bot-profile-'))
  const calls: ({ id: string | undefined; prompt: string; cwd: string; permission: string | undefined; })[] = []
  const adapter = fixtureAdapter({ permissionModes:['default','full'], run: async ({bot,prompt,cwd,emit,permission}: AgentTask) => {
    calls.push({id:bot.id,prompt,cwd,permission})
    emit({type:'identity',key:'fixture',value:'Fixture'})
    emit({type:'text',value:'OK'})
  }})
  const workspace = new Workspace({root,adapters:{codex:adapter}})
  t.after(async () => { await workspace.close(); await rm(root,{recursive:true,force:true}) })
  workspace.db.run("INSERT INTO accounts(id,provider,identity,info) VALUES('a','codex','fixture',?)",JSON.stringify({status:'ready'}))
  const create = (name: string) => workspace.handle('createBot',{name,accountId:'a'})
  return { workspace, calls, create, root }
}

test('damaged Bot preferences keep the chat visible and pause background and channel activity', async t => {
  const {workspace:w,create,calls} = await fixture(t)
  const id = await create('Willow')
  const chatId = await w.handle('botHome',{id})
  for (const text of ['{','null','[]','{"connectors":false}','{"paused":"no"}','{"access":{"mode":"channel","members":null}}']) {
    w.db.run('UPDATE bot_profiles SET config=? WHERE botId=?',text,id)
    const view = w.snapshot().bots.find(item => item.id === id)!
    assert.equal(view.paused,true)
    assert.equal(view.proactiveDelegation,false)
    assert.equal(view.notifications.muted,true)
    assert.equal(view.lookAround.on,false)
    assert.equal(view.tidyUp.autoLearn,false)
    assert.equal(w.botProfiles.isPaused(id),true)
    assert.equal(w.botProfiles.allows(id,'telegram','sender'),false)
    await assert.rejects(w.handle('send',{chatId,recipients:[id],text:'held'}), /暂停/)
    assert.equal(w.db.get('SELECT config FROM bot_profiles WHERE botId=?',id)!.config,text)
  }
  assert.equal(calls.length,0)
  await w.handle('botConfigure',{id,paused:false})
  assert.equal(w.botProfiles.isPaused(id),false)
  assert.equal(w.botProfiles.allows(id,'telegram','sender'),false)
})

test('legacy partial Bot preferences share defaults without overriding the public Bot identity', async t => {
  const {workspace:w,create} = await fixture(t)
  const id = await create('Pear')
  await w.handle('botHome',{id})
  const text = JSON.stringify({id:'other',name:'other',secret:'old',lookAround:{on:false},tidyUp:{autoLearn:false},notifications:{completed:false}})
  w.db.run('UPDATE bot_profiles SET config=? WHERE botId=?',text,id)
  const view = w.snapshot().bots.find(item => item.id === id)!
  assert.equal(view.name,'Pear')
  assert.equal(view.proactiveDelegation,true)
  assert.equal('secret' in view,false)
  assert.deepEqual(view.lookAround,{on:false,every:'every-4h',weekdaysOnly:true,focus:''})
  assert.equal(view.tidyUp.autoLearn,false)
  assert.equal(view.notifications.completed,false)
  assert.equal(view.notifications.approval,true)
  assert.equal(w.db.get('SELECT config FROM bot_profiles WHERE botId=?',id)!.config,text)
  const changed = await w.handle('botConfigure',{id,lookAround:{focus:'new'}})
  assert.equal(changed.lookAround.focus,'new')
  assert.equal(changed.lookAround.on,false)
  assert.equal(changed.notifications.completed,false)
})

test('Home is unique, uses its Bot folder and reads the latest operator-edited instructions', async t => {
  const {workspace:w,create,calls} = await fixture(t)
  const id = await create('Cedar')
  const [chatId,again] = await Promise.all([w.handle('botHome',{id}),w.handle('botHome',{id})])
  assert.equal(chatId,again)
  const before = await w.handle('botFiles',{id})
  await w.handle('botSaveFiles',{id,revision:before.revision,soul:'Answer in a table.',memory:'Call me Fern.'})
  await assert.rejects(w.handle('botSaveFiles',{id,revision:before.revision,soul:'stale'}),/更新/)
  await w.handle('send',{chatId,recipients:[id],text:'hello'})
  await w.lanes.get(chatId+'/'+id)
  assert.equal(calls[0]!.cwd,before.homePath)
  assert.match(calls[0]!.prompt,/Answer in a table/)
  assert.match(calls[0]!.prompt,/Call me Fern/)
  assert.equal(w.snapshot().bots.find(b=>b.id===id)!.homeChatId,chatId)
  await w.handle('botConfigure',{id,paused:true})
  assert.equal(await w.handle('botHome',{id}),chatId)
  assert.ok(w.snapshot().messages.some(message => message.chatId===chatId && message.text==='OK'))
  await assert.rejects(w.handle('send',{chatId,recipients:[id],text:'held'}),/暂停/)
})

test('removing a bot detaches its live routes and preserves its workspace and group history',async t=>{
  const {workspace:w,create,calls} = await fixture(t)
  const a = await create('A'), b = await create('B')
  const room = await w.handle('botCreateGroup',{name:'Room',members:[a,b]})
  const {homePath,revision} = await w.handle('botFiles',{id:a})
  await w.handle('botSaveFiles',{id:a,revision,memory:'A saved preference.'})
  await w.handle('send',{chatId:room,recipients:[],text:'before removal'})
  await Promise.all([...w.lanes.values()])
  w.db.run("INSERT INTO channels(id,enabled,botId,credentials,generation) VALUES('telegram',0,?,'','v1')",a)
  await w.handle('removeBot',{id:a})
  const group = w.snapshot().chats.find(chat=>chat.id === room)!
  assert.deepEqual(group.members,[b])
  assert.deepEqual(group.replyMode,{kind:'mentions',...groupDefaults})
  assert.equal(w.db.get("SELECT botId FROM channels WHERE id='telegram'")!.botId,'')
  assert.equal(await readFile(join(homePath,'MEMORY.md'),'utf8'),'A saved preference.')
  await w.handle('send',{chatId:room,recipients:[],text:'note'})
  await w.handle('send',{chatId:room,recipients:[b],text:'after removal'})
  await Promise.all([...w.lanes.values()])
  assert.deepEqual(calls.map(call=>call.id),[a,b])
  assert.ok(w.snapshot().messages.some(message=>message.chatId===room && message.text==='before removal'))
})

test('Bot-owned files refuse links to other files',async t=>{
  const {workspace:w,create,root} = await fixture(t)
  const id = await create('Cedar')
  const {homePath,revision} = await w.handle('botFiles',{id})
  const outside = join(root,'outside')
  await writeFile(outside,'private')
  await unlink(join(homePath,'MEMORY.md'))
  await symlink(outside,join(homePath,'MEMORY.md'))
  await assert.rejects(w.handle('botFiles',{id}))
  await assert.rejects(w.handle('botSaveFiles',{id,revision,memory:'overwritten'}))
  assert.equal(await readFile(outside,'utf8'),'private')
})

test('unknown group settings never turn a note into an automatic broadcast', async t => {
  const {workspace:w,create,calls} = await fixture(t)
  const a = await create('A'), b = await create('B')
  const id = await w.handle('botCreateGroup',{name:'Room',members:[a,b]})
  for (const raw of ['{"kind":"other"}','{"kind":"bot"}','{','null']) {
    w.db.run('UPDATE bot_groups SET replyMode=? WHERE chatId=?',raw,id)
    assert.deepEqual(w.snapshot().chats.find(chat=>chat.id===id)!.replyMode, {kind:'mentions',proactiveDelegation:false,autoRelay:false})
    await w.handle('send',{chatId:id,recipients:[],text:'notes only'})
    assert.equal(w.db.get('SELECT count(*) AS n FROM tasks WHERE chatId=?',id)!.n,0)
    assert.equal(w.db.get('SELECT replyMode FROM bot_groups WHERE chatId=?',id)!.replyMode,raw)
  }
  await w.handle('send',{chatId:id,recipients:[b],text:'just B'})
  await Promise.all([...w.lanes.values()])
  assert.deepEqual(calls.map(c=>c.id),[b])
})

test('Bot groups route to the default, all, or explicit members and survive a restart', async t=>{
  const {workspace:w,create,calls,root} = await fixture(t)
  const a = await create('A'), b = await create('B')
  await assert.rejects(w.handle('botCreateGroup',{name:'Room',members:[a]}))
  const id = await w.handle('botCreateGroup',{name:'Room',members:[a,b]})
  assert.equal(w.snapshot().chats.find(c=>c.id===id)!.botGroup,true)
  await w.handle('send',{chatId:id,recipients:[],text:'first'})
  await Promise.all([...w.lanes.values()])
  assert.deepEqual(calls.map(c=>c.id),[a])
  await w.handle('botSetGroupReply',{id,replyMode:{kind:'all'}})
  await w.handle('send',{chatId:id,recipients:[],text:'everyone'})
  await Promise.all([...w.lanes.values()])
  assert.equal(calls.length,3)
  await w.handle('botSetGroupReply',{id,replyMode:{kind:'mentions'}})
  await w.handle('send',{chatId:id,recipients:[],text:'notes only'})
  assert.equal(w.db.get('SELECT COUNT(*) AS n FROM tasks WHERE chatId=?',id)!.n,3)
  await w.handle('send',{chatId:id,recipients:[b],text:'just B'})
  await Promise.all([...w.lanes.values()])
  assert.equal(calls.at(-1)!.id,b)
  assert.ok(w.snapshot().messages.some(m=>m.text==='notes only'))
  const home = await w.handle('botHome',{id:a})
  const files = await w.handle('botFiles',{id:a})
  await w.handle('botSaveFiles',{id:a,revision:files.revision,memory:'durable'})
  await w.close()
  const reopened = new Workspace({root,adapters:w.adapters})
  try {
    assert.equal(await reopened.handle('botHome',{id:a}),home)
    assert.equal((await reopened.handle('botFiles',{id:a})).memory,'durable')
    assert.deepEqual(reopened.botProfiles.groupMode(id),{kind:'mentions',...groupDefaults})
    await reopened.handle('editGroup',{id,members:[b],replyMode:{kind:'bot',botId:b},name:'Revised'})
    assert.deepEqual(reopened.botProfiles.groupMode(id),{kind:'bot',botId:b,...groupDefaults})
    await assert.rejects(reopened.handle('editGroup',{id,members:[b],replyMode:{kind:'bot',botId:a},name:'Invalid'}))
    assert.equal(reopened.db.get('SELECT name FROM chats WHERE id=?',id)!.name,'Revised')
  } finally { await reopened.close() }
})

test('legacy project groups persist reply settings without changing folders, permissions, private memory or history', async t => {
  const {workspace:w, create, calls, root} = await fixture(t)
  const projectFolder = await realpath(await mkdtemp(join(root,'project-')))
  const projectId = await w.handle('createProject',{name:'Project',folders:[projectFolder]})
  const first = await create('First'), second = await create('Second')
  const members = [first,second]
  const group = await w.handle('createChat',{name:'Original group',kind:'group',members,projectId})
  // Groups saved before project chats had a reply policy have no row.
  w.db.run('DELETE FROM bot_groups WHERE chatId=?',group)
  for (const id of members) {
    const files = await w.handle('botFiles',{id})
    await w.handle('botSaveFiles',{id,revision:files.revision,memory:'private-test-memory'})
  }
  const direct = await w.handle('botHome',{id:first})
  await assert.rejects(w.handle('botSetGroupReply',{id:direct,replyMode:{kind:'mentions'}}))
  const send = async (ws: Workspace,recipients: string[],text: string) => {
    await ws.handle('send',{chatId:group,recipients,text})
    await Promise.all([...ws.lanes.values()])
  }
  await assert.rejects(send(w,[],'unconfigured'))
  await send(w,[first],'old group history')
  await w.handle('setComposerSettings',{chatId:group,botId:second,permission:'full'})
  await w.handle('editGroup',{id:group,members,replyMode:{kind:'bot',botId:second}})
  const chat = w.snapshot().chats.find(chat => chat.id === group)!
  assert.deepEqual(chat.replyMode,{kind:'bot',botId:second,...groupDefaults})
  assert.ok(!chat.botGroup)
  await w.close()
  const reopened = new Workspace({root,adapters:w.adapters})
  try {
    assert.deepEqual(reopened.botProfiles.groupMode(group),{kind:'bot',botId:second,...groupDefaults})
    await send(reopened,[],'which default')
    assert.equal(calls.at(-1)!.permission,'full')
    await send(reopened,[first],'explicit first')
    await reopened.handle('editGroup',{id:group,members,replyMode:{kind:'mentions'}})
    await send(reopened,[],'unaddressed group note')
    await send(reopened,[second],'explicit second')
    assert.deepEqual(calls.map(call => call.id),[first,second,first,second])
    for (const call of calls) {
      assert.equal(await realpath(call.cwd),projectFolder)
      assert.doesNotMatch(call.prompt,/private-test-memory/)
    }
    assert.ok(reopened.snapshot().messages.some(message=>message.chatId===group && message.text==='old group history'))
  } finally { await reopened.close() }
  const again = new Workspace({root,adapters:w.adapters})
  try {
    assert.deepEqual(again.snapshot().chats.find(c=>c.id===group)!.replyMode,{kind:'mentions',...groupDefaults})
  } finally { await again.close() }
})

test('automatic group turns skip paused and previously archived members without substituting another named bot',async t=>{
  const {workspace:w,create,calls} = await fixture(t)
  const a = await create('A'), b = await create('B')
  const chatId = await w.handle('botCreateGroup',{name:'Room',members:[a,b],replyMode:{kind:'all'}})
  const send = async (text: string,recipients: string[]=[])=>{
    await w.handle('send',{chatId,text,recipients})
    await Promise.all(w.lanes.values())
  }
  await w.handle('botConfigure',{id:a,paused:true})
  await send('broadcast')
  assert.deepEqual(calls.map(c=>c.id),[b])
  await assert.rejects(send('explicit A',[a]),/暂停/)
  await w.handle('botSetGroupReply',{id:chatId,replyMode:{kind:'bot',botId:a}})
  await send('paused default')
  assert.equal(calls.length,1)
  await w.handle('botConfigure',{id:a,paused:false})
  await send('resumed default')
  assert.deepEqual(calls.map(c=>c.id),[b,a])
  // Prior versions kept removed bots in group memberships.
  w.db.run('UPDATE bots SET archived=1 WHERE id=?',a)
  await send('missing default')
  assert.equal(calls.length,2)
  await w.handle('botSetGroupReply',{id:chatId,replyMode:{kind:'all'}})
  await send('remaining member')
  assert.deepEqual(calls.map(c=>c.id),[b,a,b])
})

test('changing the agent resets its native thread and scoped permissions but preserves Home history',async t=>{
  const {workspace:w,create} = await fixture(t)
  const id = await create('Home'), chatId = await w.handle('botHome',{id})
  w.adapters.codex!.run = async ({emit,account,threadId})=>{
    assert.equal(threadId,null)
    emit({type:'identity',key:account.identity,value:'old'})
    emit({type:'session',value:'old-thread'})
    emit({type:'text',value:'A saved answer'})
  }
  await w.handle('send',{chatId,recipients:[id],text:'first'})
  await Promise.all([...w.lanes.values()])
  await w.handle('setDefaultPermission',{botId:id,permission:'full',expected:null})
  w.adapters.claude = fixtureAdapter({permissionModes:['default'],run:async({emit,account,threadId,permission})=>{
    assert.equal(threadId,null)
    assert.equal(permission,'default')
    emit({type:'identity',key:account.identity,value:'new'})
    emit({type:'session',value:'new-thread'})
    emit({type:'text',value:'Another answer'})
  }})
  w.db.run("INSERT INTO accounts(id,provider,identity,info) VALUES('new','claude','other',?)",JSON.stringify({status:'ready'}))
  await w.handle('editBot',{id,accountId:'new'})
  await w.handle('send',{chatId,recipients:[id],text:'second'})
  await Promise.all([...w.lanes.values()])
  assert.equal(await w.handle('botHome',{id}),chatId)
  assert.deepEqual(w.db.all("SELECT text FROM messages WHERE author='bot' ORDER BY rowid").map(m=>m.text),['A saved answer','Another answer'])
  assert.equal(w.db.get('SELECT threadId FROM threads WHERE chatId=?',chatId)!.threadId,'new-thread')
})

test('installed but signed-out provider can own a Bot and verifies sign-in at first send',async t=>{
  const {workspace:w,root} = await fixture(t)
  w.accounts.locateSystem = async ()=>partial({bin:join(root,'fixture-cli'),source:root})
  w.adapters.codex!.inspectNative = async ()=>'signed-out'
  const id = await w.handle('createBot',{provider:'codex',name:'Offline'})
  const profile = w.snapshot().bots.find(b=>b.id===id)!
  assert.deepEqual(profile.access,{mode:'owner',members:[]})
  assert.deepEqual(profile.connectors,[])
  const chatId = await w.handle('botHome',{id})
  await w.handle('send',{chatId,recipients:[id],text:'test'})
  await Promise.all([...w.lanes.values()])
  assert.equal(w.snapshot().tasks.at(-1)!.status,'failed')
  w.adapters.codex!.inspectNative = async ()=>'signed-in'
  w.adapters.codex!.run = async ({emit,account})=>{
    emit({type:'identity',key:account.identity,value:'local user'})
    emit({type:'text',value:'logged in'})
  }
  await w.handle('send',{chatId,recipients:[id],text:'again'})
  await Promise.all([...w.lanes.values()])
  assert.equal(w.snapshot().tasks.at(-1)!.status,'done')
})

test('a read-only patrol suggests follow-ups without creating items, and respects the Bot schedule and settings',async t=>{
  const {workspace:w,create,calls} = await fixture(t)
  const id = await create('Birch'), chatId = await w.handle('botHome',{id})
  const run=w.adapters.codex!.run
  w.adapters.codex!.run=async input=>{
    await run(input)
    const tool=input.itemTool?.companions?.find(t=>t.definition.name==='bot_memory')
    for (const fact of ['折扣以百分数表示。','交付时注明 @Cedar 的贡献。'])
      if (tool && input.prompt.includes('记住：'+fact)) tool.call({fact})
  }
  await w.handle('send',{chatId,recipients:[id],text:'记住：折扣以百分数表示。'})
  await w.lanes.get(chatId+'/'+id)
  const guest = await create('Cedar')
  // Existing databases can contain old Home turns that only invited a guest.
  w.db.run('INSERT INTO messages(id,chatId,author,name,text,createdAt,recipients) VALUES(?,?,?,?,?,?,?)',
    randomUUID(),chatId,'user','我','记住：旧版单独交给 Cedar 的备注。',new Date().toISOString(),JSON.stringify([guest]))
  await w.handle('send',{chatId,recipients:[id],mentionedBotIds:[guest],text:'记住：交付时注明 @Cedar 的贡献。'})
  await w.lanes.get(chatId+'/'+id)
  assert.deepEqual((await w.handle('botTidyHistory',{id})).map(run=>run.source),['turn','turn'])
  const otherChat = await w.handle('createChat',{kind:'direct',members:[id]})
  await w.handle('send',{chatId:otherChat,recipients:[id],text:'记住：无关会话。'})
  await w.lanes.get(otherChat+'/'+id)
  w.adapters.codex!.run = async ()=>{ throw new Error('CI offline') }
  await w.handle('send',{chatId,recipients:[id],text:'fix payments CI'})
  await w.lanes.get(chatId+'/'+id)
  await w.handle('botConfigure',{id,lookAround:{focus:'payments',every:'mornings'},tidyUp:{every:'night'}})
  const now = +new Date(2026,11,7,9)
  w.db.run('UPDATE bot_profiles SET patrolSince=?,tidySince=? WHERE botId=?',now-86400000,now-86400000,id)
  w.db.run('UPDATE tasks SET createdAt=? WHERE botId=?',new Date(now-3*86400000).toISOString(),id)
  let samples = 0
  const suggestion = {title:'Check payments CI', why:'A check failed', ask:'Please check payments CI.'}
  w.adapters.codex!.followupSuggestion = async ({transcript}) => {
    samples++
    assert.ok(transcript.includes('fix payments CI'))
    assert.ok(!transcript.includes('无关会话'))
    return JSON.stringify([suggestion])
  }
  await w.botProfiles.maintenance.tick(now)
  const profile = ()=>w.snapshot().bots.find(b=>b.id===id)
  assert.equal(profile()!.lastPatrol,now)
  assert.equal(profile()!.lastTidy,now)
  assert.deepEqual(profile()!.tidyRuns,[{at:now,trigger:'auto',status:'done',issues:[],checked:3,changes:0}])
  assert.deepEqual(profile()!.patrolRuns,[{at:now,trigger:'auto',status:'done',issues:[],added:1}])
  const text = (await w.handle('botFiles',{id})).memory
  assert.match(text,/^# Memory/)
  assert.deepEqual(text.split('\n').filter(line=>line.startsWith('- ')),['- 折扣以百分数表示。','- 交付时注明 @Cedar 的贡献。'])
  assert.equal(samples,1)
  assert.equal(profile()!.items.length,0)
  assert.equal(w.botProfiles.suggestions.history(id,now).open[0],suggestion.title)
  w.adapters.codex!.followupSuggestion = async () => '[{"title":"Partial response"}]'
  await assert.rejects(w.botProfiles.maintenance.run(id,'patrol',now),/内容无效/)
  assert.deepEqual(w.botProfiles.suggestions.history(id,now).open,[suggestion.title])
  const item = w.botProfiles.items.create({botId:id,chatId,title:'Resolve issue',status:'working'})
  w.db.run('UPDATE bot_items SET updatedAt=? WHERE id=?',Date.now()-6*86400000,item.id)
  assert.equal(profile()!.items[0]!.stale,true)
  assert.equal(profile()!.items[0]!.status,'working')
  await w.handle('botConfigure',{id,itemsStale:'never'})
  assert.ok(!profile()!.items[0]!.stale)
  await w.handle('botConfigure',{id,paused:true})
  await assert.rejects(w.handle('botRunPatrol',{id}),/暂停/)
  await w.botProfiles.maintenance.tick(now+86400000)
  assert.equal(profile()!.lastPatrol,now)
  assert.equal(calls.length,3)
})

test('group members keep their role and native session without receiving private owner memory',async t=>{
  const {workspace:w,create,root} = await fixture(t)
  const a = await create('Juniper'), b = await create('Cedar')
  const dirs = new Map(), seen: ({ chatId: string | undefined; id: string | undefined; threadId: string | null | undefined; })[] = []
  for (const [id,token] of [[a,'juniper'],[b,'cedar']]) {
    const files = await w.handle('botFiles',{id} as Payload<'botFiles'>)
    await w.handle('botSaveFiles',{id,revision:files.revision,soul:'role-'+token,memory:'memory-'+token} as Payload<'botSaveFiles'>)
    dirs.set(id,files.homePath)
  }
  const home = await w.handle('botHome',{id:a}), side = await w.handle('botSideChat',{id:a})
  const group = await w.handle('botCreateGroup',{name:'Room',members:[a,b],replyMode:{kind:'all'}})
  w.adapters.codex!.run = async ({emit,bot,account,cwd,chatId,threadId,prompt})=>{
    assert.equal(cwd,dirs.get(bot.id))
    const token = bot.id === a ? 'juniper':'cedar'
    const other = bot.id === a ? 'cedar':'juniper'
    assert.ok(prompt.includes('role-'+token))
    assert.equal(prompt.includes('memory-'+token),chatId!==group)
    assert.ok(!prompt.includes('memory-'+other))
    const session = chatId+'-'+bot.id
    if (threadId) assert.equal(threadId,session)
    emit({type:'identity',key:account.identity,value:'Fixture'})
    emit({type:'session',value:session})
    emit({type:'text',value:'ok'})
    seen.push({chatId,id:bot.id,threadId})
  }
  for (const id of [home,side,group,group]) {
    await w.handle('send',{chatId:id,recipients:id===group ? []:[a],text:'work'})
    await Promise.all([...w.lanes.values()])
  }
  assert.equal(seen.length,6)
  assert.equal(seen.filter(call=>call.threadId).length,2)
  assert.equal(w.snapshot().chats.find(c=>c.id===side)!.sideBotId,a)
  await w.close()
  const reopened = new Workspace({root,adapters:w.adapters})
  try { assert.equal(reopened.snapshot().chats.find(c=>c.id===side)!.sideBotId,a) } finally { await reopened.close() }
})

test('a Bot side draft previews its workspace and commits its owner only with the first message',async t=>{
  const {workspace:w,create,calls} = await fixture(t)
  const id = await create('Cedar'), other = await create('Birch')
  const externalFolder = await realpath(await mkdtemp(join(tmpdir(),'boteam-project-')))
  t.after(()=>rm(externalFolder,{recursive:true,force:true}))
  await w.handle('editBot',{id,cwd:externalFolder})
  const files = await w.handle('botFiles',{id})
  await w.handle('botSaveFiles',{id,revision:files.revision,memory:'Cedar-only memory'})
  const home = await w.handle('botHome',{id})
  const draft = {id:randomUUID(),kind:'direct' as const,sideBotId:id,members:[id]}
  const payload: Payload<'sendDraft'> = {draft,recipients:[id],text:'first message',settings:{[id]:{permission:'full'}}}
  const send = (changes?: object) => w.handle('sendDraft',{...payload,...changes})
  assert.equal(w.nativeContext({draft,botId:id}).cwd,files.homePath)
  assert.equal(await w.panel.directory({draft,botId:id}),await realpath(files.homePath))
  await assert.rejects(send({draft:{...draft,sideBotId:other}}),/草稿/)
  await assert.rejects(send({draft:{...draft,kind:'group',members:[id,other]}}),/草稿/)
  await assert.rejects(send({draft:{...draft,projectId:'other-project'}}),/草稿/)
  await assert.rejects(send({text:''}),/内容/)
  assert.deepEqual(w.snapshot().chats.map(chat=>chat.id),[home])
  assert.equal(w.db.get('SELECT count(*) n FROM bot_side_chats')!.n,0)
  const [first,retried] = await Promise.all([send(),send()])
  assert.equal(first.chatId,draft.id)
  assert.deepEqual(first,retried)
  await Promise.all(w.lanes.values())
  const side = w.snapshot().chats.find(chat=>chat.id===draft.id)!
  assert.equal(side.sideBotId,id)
  assert.deepEqual(side.members,[id])
  await w.handle('createProject',{folders:[externalFolder]})
  assert.equal(w.snapshot().chats.find(chat=>chat.id===draft.id)!.projectId,null)
  assert.equal(calls.length,1)
  assert.equal(calls[0]!.cwd,files.homePath)
  assert.equal(calls[0]!.permission,'full')
  assert.match(calls[0]!.prompt,/Cedar-only memory/)
  assert.equal(await w.handle('botHome',{id}),home)
})

test('a backup restored to another data root preserves Bot homes, side chats, group routing and files',async t=>{
  const {exportWorkspaceBackup,stageWorkspaceRestore,applyWorkspaceRestore} = await import('../desktop/settings-data.mts')
  const {workspace:w,create,root} = await fixture(t)
  const destination = await mkdtemp(join(tmpdir(),'boteam-bot-profile-restore-'))
  t.after(()=>rm(destination,{recursive:true,force:true}))
  const a = await create('Juniper'), b = await create('Cedar')
  const home = await w.handle('botHome',{id:a}), side = await w.handle('botSideChat',{id:a})
  await w.handle('botConfigure',{id:a,proactiveDelegation:false})
  const group = await w.handle('botCreateGroup',{name:'Room',members:[a,b],replyMode:{kind:'all',autoRelay:false}})
  const legacy = await w.handle('createChat',{kind:'group',name:'Project group',members:[a,b]})
  await w.handle('editGroup',{id:legacy,members:[a,b],replyMode:{kind:'bot',botId:b}})
  const before = await w.handle('botFiles',{id:a})
  await w.handle('botSaveFiles',{id:a,revision:before.revision,memory:'restored facts'})
  const itemRequest = {botId:a,chatId:side,taskId:'turn',title:'First week',doneMeans:'Demo runs',requestKey:'create-1'}
  const item = w.botProfiles.items.create(itemRequest)
  const commented = w.botProfiles.items.comment({botId:a,itemId:item.id,text:'Begin on Monday',actor:'user',requestKey:'comment-1'})
  const archive = join(destination,'backup.boteam'), target = join(destination,'restored')
  await exportWorkspaceBackup(root,archive)
  const empty = new Workspace({root:target,adapters:w.adapters})
  await empty.close()
  await stageWorkspaceRestore(target,archive)
  await applyWorkspaceRestore(target)
  const restored = new Workspace({root:target,adapters:w.adapters})
  try {
    const after = await restored.handle('botFiles',{id:a})
    assert.equal(after.memory,'restored facts')
    assert.ok(after.homePath.startsWith(target+'/'))
    assert.equal(await restored.handle('botHome',{id:a}),home)
    assert.equal(restored.snapshot().chats.find(c=>c.id===side)!.sideBotId,a)
    assert.deepEqual(restored.botProfiles.items.create(itemRequest),commented)
    assert.deepEqual(restored.botProfiles.items.get(a,'#'+item.number),commented)
    assert.equal(restored.snapshot().bots.find(bot=>bot.id===a)?.proactiveDelegation,false)
    assert.deepEqual(restored.botProfiles.groupMode(group),{kind:'all',proactiveDelegation:true,autoRelay:false})
    assert.equal(restored.botProfiles.ownedDirectory(group,a),after.homePath)
    assert.deepEqual(restored.botProfiles.groupMode(legacy),{kind:'bot',botId:b,...groupDefaults})
    assert.equal(restored.botProfiles.ownedDirectory(legacy,a),null)
  } finally { await restored.close() }
})

test('upgrading an old database or restoring its backup preserves Bot-group ownership and patrol items', async t => {
  const {exportWorkspaceBackup,stageWorkspaceRestore,applyWorkspaceRestore} = await import('../desktop/settings-data.mts')
  const {workspace:w,create,root} = await fixture(t)
  const a = await create('Former A'), b = await create('Former B')
  const group = await w.handle('botCreateGroup',{name:'Old Bots',members:[a,b],replyMode:{kind:'all'}})
  const legacy = await w.handle('createChat',{kind:'group',name:'Original project',members:[a,b]})
  w.db.run("DELETE FROM settings WHERE key='group-collaboration-defaults'")
  w.db.run('DELETE FROM bot_groups WHERE chatId=?',legacy)
  w.db.run('UPDATE bot_groups SET replyMode=? WHERE chatId=?',JSON.stringify({kind:'all'}),group)
  w.db.db.exec('ALTER TABLE bot_groups DROP COLUMN usesBotWorkspace')
  w.db.db.exec(`DROP TABLE bot_item_requests; DROP TABLE bot_item_events; DROP TABLE bot_items;
    CREATE TABLE bot_items(id TEXT PRIMARY KEY,botId TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
      taskId TEXT NOT NULL,chatId TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      title TEXT NOT NULL,detail TEXT NOT NULL,status TEXT NOT NULL,updatedAt INTEGER NOT NULL,UNIQUE(botId,taskId))`)
  w.db.run("INSERT INTO bot_items VALUES ('old-item',?,'task',?,'Check','Release','open',100)",a,group)
  await w.close()
  const destination = await mkdtemp(join(tmpdir(),'boteam-legacy-group-backup-'))
  t.after(()=>rm(destination,{recursive:true,force:true}))
  const archive = join(destination,'old.boteam'), target = join(destination,'restored')
  await exportWorkspaceBackup(root,archive)
  const empty = new Workspace({root:target,adapters:w.adapters})
  await empty.close()
  await stageWorkspaceRestore(target,archive)
  await applyWorkspaceRestore(target)
  for (const dataRoot of [root,target]) {
    const workspace = new Workspace({root:dataRoot,adapters:w.adapters})
    try {
      const item = workspace.botProfiles.items.get(a,'#1')
      assert.deepEqual([item.id,item.chatId,item.description,item.status,item.activity.length],['old-item',group,'Release','open',1])
      const chat = workspace.snapshot().chats.find(chat=>chat.id===group)!
      assert.equal(chat.botGroup,true)
      assert.deepEqual(chat.replyMode,{kind:'all',...groupDefaults})
      assert.deepEqual(workspace.botProfiles.groupMode(legacy),{kind:'mentions',...groupDefaults})
      assert.equal(workspace.botProfiles.ownedDirectory(legacy,a),null)
      assert.equal(workspace.botProfiles.ownedDirectory(group,a),(await workspace.handle('botFiles',{id:a})).homePath)
    } finally { await workspace.close() }
  }
})

test('upgrading a legacy profile keeps its native chat, files and name when an older archived Bot has the same name',async t => {
  const {workspace:w,root} = await fixture(t)
  const legacy = (id: string) => join(root,'workspaces','.bots',createHash('sha256').update(id).digest('hex'))
  for (const [id,archived] of [['retired',1],['active',0]] as const) {
    w.db.run("INSERT INTO bots(id,accountId,name,cwd,archived) VALUES(?,'a','cc','',?)",id,archived)
    if (archived) w.db.run("UPDATE bots SET accountId='removed-subscription' WHERE id=?",id)
    await mkdir(legacy(id),{recursive:true})
    await writeFile(join(legacy(id),'SOUL.md'),'Operator instructions '+id)
    await writeFile(join(legacy(id),'MEMORY.md'),'')
  }
  w.insertChat('original',{kind:'direct',members:['active']})
  w.db.run("INSERT INTO bot_profiles(botId,homeChatId,patrolSince,tidySince) VALUES('active','original',0,0)")
  w.associateThread('original','active','a','native-id',legacy('active'))
  await w.close()
  const app = new Workspace({root,adapters:{}})
  t.after(()=>app.close())
  const files = await app.handle('botFiles',{id:'active'})
  assert.equal(files.homePath,join(root,'bots','cc'))
  assert.equal(files.soul,'Operator instructions active')
  assert.ok(files.memory.trim())
  assert.equal(await realpath(legacy('active')),await realpath(files.homePath))
  assert.notEqual(await realpath(legacy('retired')),await realpath(files.homePath))
  assert.equal(JSON.parse(await readFile(join(legacy('retired'),'bot.json'),'utf8')).agent,null)
  assert.equal(await app.handle('botHome',{id:'active'}),'original')
  assert.equal(app.db.get("SELECT threadId FROM threads WHERE chatId='original'")!.threadId,'native-id')
  assert.equal(await realpath(await app.ensureChatDirectory('original',app.bot('active'))),await realpath(files.homePath))
  await app.handle('editBot',{id:'active',name:'Renamed'})
  assert.equal(app.botProfiles.home('active'),files.homePath)
  assert.equal(JSON.parse(await readFile(join(files.homePath,'bot.json'),'utf8')).name,'Renamed')
  assert.equal((await app.handle('botFiles',{id:'active'})).soul,files.soul)
})

test('changing an item records its real status in the Bot Files monthly journal once',async t => {
  const {workspace:w,create} = await fixture(t)
  const id = await create('Reporter')
  const chat = await w.handle('botHome',{id})
  w.db.run("INSERT INTO bot_items(id,botId,taskId,chatId,title,detail,status,updatedAt) VALUES('i',?,'t',?,'Check release','','open',1)",id,chat)
  const change = {id,itemId:'i',status:'done'}
  await w.handle('botSetItem',change as Payload<'botSetItem'>)
  await w.handle('botSetItem',change as Payload<'botSetItem'>)
  const panel = {botWorkspace:true,botId:id}
  const dir = await w.handle('panelFiles',{...panel,path:'memory/journal'})
  const monthly = dir.entries.find(entry=>entry.name.endsWith('.md'))!
  const {content} = await w.handle('panelRead',{...panel,path:monthly.path})
  assert.equal(content!.split('Check release').length,2)
  assert.match(content!,/item #1 \| done \| Check release/)
})

test('bulk owner actions are all-or-nothing across revisions and item ownership', async t=>{
  const {workspace:w,create} = await fixture(t)
  const id = await create('June'), chatId = await w.handle('botHome',{id})
  const items = ['One','Two'].map(title=>w.botProfiles.items.create({botId:id,chatId,title}))
  const refs = items.map(({id:itemId,version})=>({itemId,version}))
  await assert.rejects(w.handle('botSetItem',{id,items:[refs[0],{...refs[1],version:0}],status:'done'} as Payload<'botSetItem'>))
  assert.equal(w.botProfiles.items.get(id,items[0]!.id).status,'planned')
  await w.handle('botSetItem',{id,items:refs,status:'waiting',waitNote:'CI scheduled'} as Payload<'botSetItem'>)
  assert.ok(w.botProfiles.items.list(id).every(item=>item.waitNote==='CI scheduled'))
  const maintenance = w.botProfiles.maintenance
  const day = 86_400_000
  const sample = {updatedAt:1,status:'waiting'} as const
  const stale = (item: {stale?: boolean; id: string}) => item.stale
  assert.ok(!stale(maintenance.itemView(partial(sample),3,3*day+1,true)))
  assert.ok(stale(maintenance.itemView(partial(sample),3,3*day+1)))
  assert.ok(!stale(maintenance.itemView(partial({...sample,snoozedUntil:3*day}),3,4*day)))
  assert.ok(!stale(maintenance.itemView(partial({...sample,status:'planned'}),3,8*day)))
  assert.ok(stale(maintenance.itemView(partial({...sample,status:'planned'}),3,9*day+1)))
})

test('maintenance reports keep failures private and separate from successful no-op checks',async t=>{
  const {workspace:w,create} = await fixture(t)
  const id = await create('Pine'), chatId = await w.handle('botHome',{id})
  await w.handle('send',{chatId,recipients:[id],text:'hello'})
  await w.lanes.get(chatId+'/'+id)
  const now = +new Date(2026,11,7,20,1)
  w.db.run('UPDATE bot_profiles SET patrolSince=?,tidySince=? WHERE botId=?',now-86400000,now-86400000,id)
  w.db.run('UPDATE tasks SET createdAt=? WHERE botId=?',new Date(now-3*86400000).toISOString(),id)
  const profile = ()=>w.snapshot().bots.find(bot=>bot.id===id)
  let calls = 0
  w.adapters.codex!.followupSuggestion = async ({transcript})=>{
    if (JSON.parse(transcript).turns) return '[]'
    calls++
    throw Object.assign(new Error('Command failed: --system-prompt PRIVATE'),{code:'CLAUDE_TIMEOUT'})
  }
  await Promise.all([w.botProfiles.maintenance.tick(now),w.botProfiles.maintenance.tick(now+1000)])
  assert.equal(calls,1)
  assert.deepEqual(profile()!.patrolRuns,[{at:now,trigger:'auto',status:'failed',issues:[{code:'CLAUDE_TIMEOUT'}]}])
  assert.deepEqual(profile()!.tidyRuns,[{at:now,trigger:'auto',status:'done',checked:1,changes:0,issues:[]}])
  assert.deepEqual(await w.handle('botTidyHistory',{id}),[])
  await assert.rejects(w.handle('botRunPatrol',{id}),e=>(e as NodeJS.ErrnoException & { code?: unknown }).code==='MAINTENANCE_RECORDED' && !(e as Error).message.includes('PRIVATE'))
  assert.doesNotMatch(JSON.stringify(w.botProfiles.row(id)),/PRIVATE|system-prompt/)
  assert.doesNotMatch(JSON.stringify(profile()),/PRIVATE|system-prompt/)
  for(let i=0;i<6;i++) await w.handle('botRunTidy',{id})
  assert.equal(profile()!.tidyRuns.length,5)
  assert.equal(profile()!.tidyRuns[0]!.trigger,'manual')
  assert.equal(profile()!.tidyRuns[0]!.checked,0)
  assert.equal(profile()!.patrolRuns[0]!.status,'failed')
  w.adapters.codex!.followupSuggestion = async ()=>'[]'
  await w.handle('botRunPatrol',{id})
  assert.equal(profile()!.patrolRuns[0]!.added,0)
  assert.equal(profile()!.patrolRuns[0]!.status,'done')
  assert.equal(profile()!.patrolRuns[1]!.status,'failed')
})

test('partial patrol reports keep only vetted source labels and count only newly inserted suggestions',async t=>{
  const {workspace:w,create} = await fixture(t)
  const id = await create('Fir')
  w.botServices.readPatrol = async ()=>partial({observations:[{title:'check'}],failures:[
    {source:'GitHub example/repo',code:'github_access',message:'PRIVATE'},
    {source:'secret --system-prompt PRIVATE',code:'PRIVATE'}]})
  w.adapters.codex!.followupSuggestion = async ()=>JSON.stringify([{title:'Review CI',ask:'Check the build',why:'Failed'}])
  for (let i=0;i<2;i++) await w.handle('botRunPatrol',{id})
  const {patrolRuns} = w.snapshot().bots.find(bot=>bot.id===id)!
  assert.deepEqual(patrolRuns.map(run=>run.added),[0,1])
  assert.equal(patrolRuns[0]!.status,'partial')
  assert.deepEqual(patrolRuns[0]!.issues,[{source:'GitHub example/repo',code:'github_access'},{code:'source'}])
  assert.doesNotMatch(JSON.stringify(w.botProfiles.row(id)),/PRIVATE/)
})

test('legacy diagnostics migrate once without retaining executable paths or inferring success from timestamps',async t=>{
  const {workspace:w,create} = await fixture(t)
  const {installMaintenanceResults,maintenanceRuns} = await import('../desktop/bot-maintenance-results.mts')
  const id = await create('Redwood'), other = await create('Elm')
  w.db.run('UPDATE bot_profiles SET lastPatrol=200,lastTidy=100,maintenanceError=? WHERE botId=?',
    'Command failed: /PRIVATE/claude --system-prompt You are reviewing this bot’s open work',id)
  w.db.run('UPDATE bot_profiles SET lastPatrol=300,maintenanceError=? WHERE botId=?',
    '部分巡视来源暂不可用：GitHub example/repo、/PRIVATE/file',other)
  installMaintenanceResults(w.db)
  installMaintenanceResults(w.db)
  const profile = w.snapshot().bots.find(bot=>bot.id===id)!
  assert.deepEqual(profile.patrolRuns,[{at:200,trigger:'legacy',status:'failed',issues:[{code:'legacy_failed'}]}])
  assert.deepEqual(profile.tidyRuns,[{at:100,trigger:'legacy',status:'legacy',issues:[]}])
  const partial = w.snapshot().bots.find(bot=>bot.id===other)!.patrolRuns
  assert.equal(partial[0]!.status,'partial')
  assert.equal(partial[0]!.issues![0]!.source,'GitHub example/repo')
  assert.doesNotMatch(JSON.stringify(w.db.all('SELECT * FROM bot_profiles')),/PRIVATE|system-prompt/)
  assert.deepEqual(maintenanceRuns('not json'),[])
  assert.deepEqual(maintenanceRuns('[null,0,{}]'),[])
  assert.doesNotMatch(JSON.stringify(maintenanceRuns(JSON.stringify([{...partial[0],raw:'PRIVATE',
    issues:[{source:'PRIVATE',code:'__proto__'},null]}]))),/PRIVATE|__proto__/)
})
