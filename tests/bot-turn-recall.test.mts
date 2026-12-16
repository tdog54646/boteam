import type { TaskEvent } from '../shared/renderer-models.mts'
import type { Payload } from '../shared/ipc.mts'
import { fixtureAdapter } from './fixtures/agent-adapter.mts'
import { partial } from './fixtures/partial.mts'
import type { AgentTask } from '../desktop/adapters/types.mts'
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile, symlink, link, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Workspace } from '../desktop/workspace.mts'
import { isMetaTaskEvent } from '../shared/turn-final-answer.mts'
import { finishBotRecall, withdrawals } from '../desktop/bot-turn-recall.mts'

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(),'boteam-recall-'))
  const ws = new Workspace({root,adapters:{codex:fixtureAdapter({})}})
  t.after(async()=>{await ws.close();await rm(root,{recursive:true,force:true})})
  const {db,botProfiles:profiles} = ws
  db.run("INSERT INTO accounts(id,provider,identity,info) VALUES('a','codex','fixture',?)",JSON.stringify({status:'ready'}))
  const create = (name: string)=>ws.handle('createBot',{name,accountId:'a'})
  const id = await create('Pine'), other = await create('Fir')
  const home = await ws.handle('botHome',{id})
  const group = await ws.handle('botCreateGroup',{name:'Team',members:[id,other],replyMode:{kind:'mentions'}})
  const side = (botId=id)=>ws.handle('botSideChat',{id:botId})
  const files = ()=>profiles.files(id)
  const save = (patch: object)=>ws.handle('botSaveFiles',{id,revision:files().revision,...patch})
  const ask = (prompt: string,opts={},chat=home)=>profiles.runPrompt(ws.bot(id),chat,prompt,{taskId:'t',threadId:'th',...opts})
  const finish = (thread: string | null='th')=>finishBotRecall(profiles,'t',thread)
  const turn = (chat: string,text: string,reply: string,{bot=id,age=0,settings={},status='done',meta={}}={})=>{
    const mid=randomUUID(), task=randomUUID(), at=new Date(Date.now()-age).toISOString()
    db.run("INSERT INTO messages(id,chatId,author,name,text,createdAt,recipients,inputMeta) VALUES(?,?,'user','Owner',?,?,?,?)",
      mid,chat,text,at,JSON.stringify([bot]),JSON.stringify(meta))
    db.run("INSERT INTO tasks(id,chatId,messageId,botId,accountId,status,tool,createdAt,inherited,runSettings) VALUES(?,?,?,?,'a',?,'codex',?,0,?)",
      task,chat,mid,bot,status,at,JSON.stringify(settings))
    db.run("INSERT INTO messages(id,chatId,botId,author,name,text,createdAt,recipients,taskId) VALUES(?,?,?,'bot','Bot',?,?,'[]',?)",
      randomUUID(),chat,bot,reply,at,task)
  }
  return {ws,id,other,home,group,side,save,ask,finish,turn,root,dir:join(files().homePath,'memory')}
}

test('only successful turns advance the per-thread snapshot, with a 200-line memory window',async t=>{
  const {ask,save,finish}=await fixture(t)
  await save({memory:Array.from({length:201},(_,i)=>'- line-'+(i+1)).join('\n')})
  const initial=ask('hi',{threadId:undefined})
  assert.match(initial,/SOUL.md\n# Pine/)
  assert.match(initial,/line-200/)
  assert.doesNotMatch(initial,/line-201/)
  finish()
  assert.equal(ask('next'),'next')
  finish()
  await save({soul:'Custom persona',memory:'- [自动记忆] Prefer concise reports'})
  assert.match(ask('hello'),/Custom persona[\s\S]*Prefer concise reports/)
  finish(null)
  assert.match(ask('retry'),/Custom persona[\s\S]*Prefer concise reports/)
  finish()
  assert.equal(ask('again'),'again')
  assert.match(ask('new',{threadId:'rebuilt'}),/Custom persona[\s\S]*Prefer concise reports/)
  await save({memory:''})
  const forgotten=ask('again')
  assert.match(forgotten,/MEMORY.md.*清空/)
  assert.doesNotMatch(forgotten,/concise reports/)
})

test('other owner chats are clipped to 48h and ten conversations and never injected in restricted contexts',async t=>{
  const {ask,finish,turn,side,other,home,group,save}=await fixture(t)
  for(let i=0;i<12;i++) turn(await side(),'Request '+i,'Summary '+i+'!',{age:(i+1)*1000})
  turn(home,'current','current-answer')
  turn(group,'group','group-answer')
  turn(await side(other),'foreign','foreign-answer',{bot:other})
  turn(await side(),'expired','expired-answer',{age:49*3600000})
  turn(await side(),'密码是 pineapple','sensitive-answer')
  turn(await side(),'不要记住本次内容','opt-out-answer')
  turn(await side(),'guest','guest-answer',{settings:{guestMention:true}})
  const prompt=ask('hello')
  assert.match(prompt,/Summary 0!/)
  assert.match(prompt,/Summary 9!/)
  assert.doesNotMatch(prompt,/Summary 10!|Summary 11!|-answer|pineapple/)
  finish()
  assert.equal(ask('again'),'again')
  await save({memory:'- [自动记忆] Personal facts'})
  turn(await side(),'检查季度交付','unfinished-answer',{status:'running'})
  assert.match(ask('next'),/检查季度交付/)
  assert.doesNotMatch(ask('next'),/unfinished-answer/)
  for(const restricted of [ask('next',{allowAutomatic:false}),ask('next',{},group)])
    assert.doesNotMatch(restricted,/Personal facts|Summary|检查季度交付/)
})

test('owner recall searches matching topic notes and monthly logs and skips unsafe files and lines',async t=>{
  const {ask,finish,dir,root,group}=await fixture(t)
  const topic=join(dir,'release.md')
  await writeFile(topic,'发布流程先跑测试\n发布密码是 pineapple\nUnrelated text')
  await writeFile(join(dir,'journal','2021-05.md'),'- 05-01 | item #1 | 发布检查已完成')
  const outside=join(root,'outside')
  await writeFile(outside,'发布内容 forbidden')
  await symlink(outside,join(dir,'link.md'))
  await link(outside,join(dir,'hard.md'))
  const prompt=ask('发布流程如何？')
  assert.match(prompt,/发布流程先跑测试/)
  assert.match(prompt,/发布检查已完成/)
  assert.doesNotMatch(prompt,/forbidden|pineapple|Unrelated/)
  finish()
  assert.doesNotMatch(ask('发布流程如何？'),/先跑测试|检查已完成/)
  await writeFile(topic,'发布流程先写说明')
  assert.match(ask('发布流程如何？'),/先写说明/)
  finish()
  assert.doesNotMatch(ask('发布流程如何？',{},group),/先写说明|发布检查/)
  assert.doesNotMatch(ask('发布流程如何？',{allowAutomatic:false}),/先写说明|发布检查/)
  await unlink(topic)
  assert.match(ask('发布流程如何？'),/release.md/)
})

test('a channel alias, an invited Bot, archived chats and quoted annotations do not expose owner material',async t=>{
  const {ws,id,other,side,ask,turn,save,dir}=await fixture(t)
  const channel=await side(), archived=await side(), active=await side(), invitation=await side(other)
  ws.db.run("INSERT INTO channel_chats(channel,identity,room,sender,botId,chatId) VALUES('slack','test','room','user',?,?)",id,channel)
  ws.db.run('INSERT INTO chat_organization(chatId,archived) VALUES(?,1)',archived)
  turn(channel,'private-channel','channel-answer')
  turn(archived,'archived-project','archived-answer')
  turn(invitation,'guest-project','guest-answer',{settings:{guestMention:true}})
  turn(active,'ordinary questionquoted-secret','answer',{meta:{annotationLength:'quoted-secret'.length}})
  ws.botProfiles.items.create({botId:id,chatId:active,title:'Resolve release',status:'working'})
  await writeFile(join(dir,'archive.md'),'release deprecated')
  await save({memory:'- [自动记忆] annotated-owner-data'})
  const owner=ask('release')
  assert.match(owner,/Resolve release/)
  assert.doesNotMatch(owner,/channel-answer|archived-answer|guest-answer|quoted-secret|deprecated/)
  for (const destination of [channel,invitation]) {
    assert.doesNotMatch(ask('release',{},destination),/ordinary question|Resolve release|annotated-owner-data/)
  }
})

test('updates to facts and short notes are delivered incrementally after the next successful turn',async t=>{
  const {ask,finish,save,dir}=await fixture(t)
  const template = '# Memory\n- Stable preference that remains in effect across all projects.\n'
  await save({memory:template+'- Blue\n'})
  await writeFile(join(dir,'project.md'),'Parent notes\n')
  ask('start')
  finish()
  await save({memory:template+'- Green\n'})
  await writeFile(join(dir,'project.md'),'Parent notes\nNew note\n')
  const update = ask('hello')
  assert.match(update,/Green/)
  assert.match(update,/New note/)
  assert.doesNotMatch(update,/Stable preference|Parent notes/)
  finish()
  assert.equal(ask('hello'),'hello')
})

test('the actual conversation lane commits prompt delivery and records a content-free update receipt',async t=>{
  const {ws,id,home,save,side,turn}=await fixture(t)
  const prompts: string[]=[]
  const other=await side()
  turn(other,'Confirm choice','Previous summary')
  ws.adapters.codex!.permissionModes=['default']
  ws.adapters.codex!.run=async ({emit,prompt})=>{
    prompts.push(prompt)
    emit({type:'identity',key:'fixture',value:'Fixture'})
    emit({type:'session',value:'shared-thread'})
    emit({type:'text',value:'OK'})
  }
  const send=async (text: string)=>{
    await ws.handle('send',{chatId:home,recipients:[id],text})
    await Promise.all([...ws.lanes.values()])
    const row=ws.db.get('SELECT status,events,error FROM tasks WHERE chatId=? ORDER BY rowid DESC LIMIT 1',home)!
    assert.equal(row.status,'done',row.error as string | undefined)
    return row.events as string
  }
  await save({soul:'My unique role',memory:'- My project note'})
  await send('hello')
  assert.match(prompts[0]!,/My unique role[\s\S]*My project note[\s\S]*Previous summary/)
  ws.db.run('UPDATE tasks SET createdAt=? WHERE chatId=?',new Date(Date.now()-180000).toISOString(),other)
  await send('next')
  assert.doesNotMatch(prompts[1]!,/My unique role|My project note|Previous summary/)
  await save({soul:'New unique role',memory:'- New project note'})
  const receipt=await send('hello again')
  assert.match(prompts[2]!,/New unique role[\s\S]*New project note/)
  assert.doesNotMatch(prompts[2]!,/Previous summary/)
  const notice=(JSON.parse(receipt) as TaskEvent[]).find(event=>event.kind==='botContext')!
  assert.deepEqual(notice.changed,['soul','memory'])
  assert.equal(notice.text,'已应用更新后的灵魂 · 记忆已在此聊天之外编辑')
  assert.ok(isMetaTaskEvent(notice))
  assert.doesNotMatch(await send('no changes'),/botContext/)
  assert.doesNotMatch(receipt,/New unique role|New project note|Previous summary/)
})

test('hand-written, explicit and learned facts are private even when the receiver has a Bot workspace',async t=>{
  const {id,other,group,save,ask,side,turn}=await fixture(t)
  await save({soul:'Shared role',memory:'Contact Fern\n- Client Cedar\n- [自动记忆] Private Maple\n'})
  const invited=await side(other)
  turn(invited,'invite','invited response',{bot:id,settings:{guestMention:true}})
  for (const prompt of [ask('help',{},group),ask('help',{},invited),ask('help',{allowAutomatic:false})]) {
    assert.match(prompt,/Shared role/)
    assert.doesNotMatch(prompt,/Contact Fern|Client Cedar|Private Maple/)
  }
  assert.match(ask('help'),/Contact Fern[\s\S]*Client Cedar[\s\S]*Private Maple/)
})

test('opt-out invalidates old notes and summaries on a resumed thread without echoing them',async t=>{
  const {ws,id,save,ask,finish,side,turn,dir}=await fixture(t)
  await save({memory:'- Hand-written fact\n- [自动记忆] Private Maple\n'})
  await writeFile(join(dir,'project.md'),'Project Birch note')
  turn(await side(),'Other work','Other result')
  const first=ask('Project')
  assert.match(first,/Private Maple/)
  assert.match(first,/Other result/)
  assert.match(first,/Birch note/)
  finish()
  const set=(autoLearn: boolean)=>ws.handle('botConfigure',{id,tidyUp:{autoLearn}})
  await set(false)
  const next=ask('Project')
  assert.match(next,/忽略|失效/)
  assert.match(next,/Hand-written fact/)
  assert.doesNotMatch(next,/Private Maple|Other result|Birch note/)
  finish()
  turn(await side(),'while disabled','Do not backfill')
  assert.doesNotMatch(ask('Project',{threadId:'fresh'}),/Private Maple|Other result|Birch note|Do not backfill/)
  await set(true)
  assert.doesNotMatch(ask('Project'),/Do not backfill/)
})

test('deleted memory stays out of change notices, historical excerpts and cross-chat summaries',async t=>{
  const {save,ask,finish,side,turn,dir}=await fixture(t)
  const fact='我喜欢使用深蓝色。'
  const keep='- Permanent text that is long enough to make a short incremental update smaller than a full copy.\n'
  await save({memory:keep+'- [自动记忆] '+fact+'\n'})
  await writeFile(join(dir,'color.md'),'- '+fact)
  turn(await side(),'请记住：'+fact,'深蓝色偏好已记录')
  assert.match(ask('深蓝色'),/深蓝色/)
  finish()
  await save({memory:keep})
  const update=ask('颜色')
  assert.doesNotMatch(update,/深蓝色/)
  assert.match(update,/忽略|替换|移除|失效/)
  finish()
  assert.doesNotMatch(ask('深蓝色',{threadId:'new-session'}),/深蓝色偏好|我喜欢使用深蓝色/)
})

test('switching to an unknown resumed session explicitly discards obsolete private context',async t=>{
  const {save,ask,finish}=await fixture(t)
  await save({memory:'- Removed fact\n'})
  ask('hello')
  finish()
  await save({memory:''})
  const fresh=ask('hello',{threadId:'restored-session'})
  assert.match(fresh,/忽略|失效/)
  assert.doesNotMatch(fresh,/Removed fact/)
})

test('other chats use last activity, omit silence markers and remove archived summaries from a resumed session',async t=>{
  const {ws,ask,finish,turn,side}=await fixture(t)
  const old=await side(), quiet=await side()
  turn(old,'Long task','Finished work.\n\nNO_REPLYgm',{age:49*3600000})
  ws.db.run('UPDATE tasks SET completedAt=? WHERE chatId=?',new Date().toISOString(),old)
  turn(quiet,'No updates','**NO_REPLY**')
  const first=ask('current')
  assert.match(first,/Finished work/)
  assert.doesNotMatch(first,/NO_REPLY/)
  finish()
  for (const chat of [old,quiet]) ws.db.run('INSERT INTO chat_organization(chatId,archived) VALUES(?,1)',chat)
  const current=ask('current')
  assert.match(current,/忽略|失效|替换/)
  assert.doesNotMatch(current,/Finished work|Long task|No updates/)
})

test('a withdrawal masks its source, while normal retirement remains available for archival review only',async t=>{
  const {ws,id,ask,side,turn,save}=await fixture(t)
  const ledger=ws.botProfiles.maintenance.memory
  const before=()=>ws.botProfiles.files(id)
  const source=await side()
  turn(source,'我们决定在新服务上使用 Indigo。','Indigo agreed')
  const {messageId}=ws.db.get<{messageId: string}>('SELECT messageId FROM tasks WHERE chatId=?',source)!
  const learned='新服务采用 Indigo。'
  ledger.commitChange(id,before(),'- [自动记忆] '+learned+'\n- Retired detail\n- Hand note\n',
    {source:'tidy',evidence:[{kind:'decision',text:learned,messageIds:[messageId]}]})
  ledger.commitChange(id,before(),'- [自动记忆] '+learned+'\n- Hand note\n',{source:'tidy'})
  ledger.commitChange(id,before(),'- Hand note\n',{source:'turn',removed:[learned]})
  await save({memory:''})
  assert.doesNotMatch(ask('recent'),/Indigo/)
  const blocked=withdrawals(ws.db,id,{onlyForgotten:true})
  assert.deepEqual([...blocked.facts].sort(),['hand note','新服务采用 indigo'])
  assert.ok(blocked.sources.has(messageId))
  assert.ok(withdrawals(ws.db,id).facts.has('retired detail'))
})

test('a later unrelated turn does not give a withdrawn chat title a new message date',async t=>{
  const {ws,id,ask,side,turn}=await fixture(t)
  const source=await side(), fact='每周演示安排在周三'
  const versions=ws.botProfiles.maintenance.memory.versions
  ws.db.run('UPDATE chats SET name=? WHERE id=?','请记住：'+fact+'；我偏好短报告。',source)
  turn(source,'请记住：'+fact+'；我偏好短报告。','old answer',{age:5000})
  versions.withdrawPending(partial({id,version:versions.cursor(id),order:versions.manualOrder(Date.now()-2000)}),[fact])
  turn(source,'继续核对目录','索引已更新')
  const context=ask('recent')
  assert.match(context,/索引已更新/)
  assert.doesNotMatch(context,/每周演示/)
})

test('real dated journal entries and topic notes are searchable, with examples and sensitive lines excluded',async t=>{
  const {ask,dir}=await fixture(t)
  await writeFile(join(dir,'journal','2026-03.md'),[
    '# Journal 2026-03','- 2026-03-12 | item #1 | done | 构建镜像完成','- 2026-03-13 | item #2 | 构建密钥 forbidden',
  ].join('\n'))
  await writeFile(join(dir,'workflow.md'),[
    '- [2026-03-11] 构建沿用 Alpine','```md','构建脚本 forbidden','```',
  ].join('\n'))
  const text=ask('构建怎么做？')
  assert.match(text,/构建镜像完成/)
  assert.match(text,/构建沿用 Alpine/)
  assert.doesNotMatch(text,/forbidden/)
})

test('owner prompts keep safe dated facts but never transmit secrets, private-key blocks or code examples',async t=>{
  const {save,ask,finish}=await fixture(t)
  await save({memory:[
    '- 2026-02-12 交付说明中保留测试记录','- 我的密码是 PRIVATE123',
    '-----BEGIN PRIVATE KEY-----','HIDDEN-KEY','-----END PRIVATE KEY-----',
    '```','- example wording','```','- [自动记忆] 我偏好简体中文。'
  ].join('\n')})
  const text=ask('继续')
  assert.match(text,/2026-02-12 交付说明中保留测试记录/)
  assert.match(text,/我偏好简体中文/)
  assert.doesNotMatch(text,/PRIVATE123|HIDDEN-KEY|example wording/)
  finish()
  await save({memory:'- 我的密码是 PRIVATE456\n'})
  const empty=ask('继续')
  assert.match(empty,/清空|忽略/)
  assert.doesNotMatch(empty,/PRIVATE123|PRIVATE456|HIDDEN-KEY|简体中文/)
})

test('a fact moving beyond the window stays known until removed, without positional file-edit instructions',async t=>{
  const {ask,finish,save}=await fixture(t)
  const rows=Array.from({length:200},(_,i)=>'- project rule '+(i+1))
  await save({memory:rows.join('\n')})
  assert.match(ask('hello'),/project rule 200/)
  finish()
  await save({memory:['- added at the top',...rows].join('\n')})
  const update=ask('check')
  assert.match(update,/added at the top/)
  assert.doesNotMatch(update,/project rule|按行号替换|原第|移除/)
  finish()
  await save({memory:['- added at the top',...rows.slice(0,-1)].join('\n')})
  const deletion=ask('check')
  assert.match(deletion,/失效|忽略|移除/)
  assert.doesNotMatch(deletion,/project rule 200/)
  finish()
  await save({memory:[...rows.slice(0,-1),'- added at the top'].join('\n')})
  assert.equal(ask('next'),'next')
})

test('own successful file writes do not loop back as outside changes; other chats still receive them',async t=>{
  const {ask,finish,save,ws,side,dir,id}=await fixture(t)
  const other=await side()
  ask('start',{},other)
  finish()
  ask('write it')
  const memory='- Frontend goes to Maple\n'
  const soul='# New voice'
  await save({memory,soul})
  await writeFile(join(dir,'roles.md'),'- Roles documented')
  finishBotRecall(ws.botProfiles,'t','th',partial<import('../desktop/bot-memory-types.mts').MemoryTurn>({id,ownMemory:memory,ownSoul:soul,ownTopics:['memory/roles.md']}))
  assert.equal(ask('continue'),'continue')
  const update=ask('new context',{},other)
  assert.match(update,/Frontend goes to Maple/)
  assert.match(update,/New voice/)
  assert.match(update,/roles\.md/)
})

test('topic receipts detect real changes only and exclude unsafe, archived, journal, and linked files',async t=>{
  const {dir,root}=await fixture(t)
  const {snapshotTopics,changedTopics}=await import('../desktop/bot-turn-recall.mts')
  const home=join(dir,'..')
  const file=join(dir,'development-roles.md')
  const outside=join(root,'outside')
  const before=snapshotTopics(home)
  await writeFile(file,'Front end')
  await writeFile(join(dir,'archive.md'),'Deprecated')
  await writeFile(join(dir,'journal','2026-05.md'),'old notes')
  await writeFile(join(dir,'密码.md'),'unsafe path')
  await writeFile(outside,'secret')
  await symlink(outside,join(dir,'pointer.md'))
  await link(outside,join(dir,'hard.md'))
  assert.deepEqual(changedTopics(before,home),['memory/development-roles.md'])
  const now=snapshotTopics(home)
  await writeFile(file,'Front end')
  assert.deepEqual(changedTopics(now,home),[])
  await writeFile(file,'Back end')
  assert.deepEqual(changedTopics(now,home),['memory/development-roles.md'])
  await unlink(file)
  assert.deepEqual(changedTopics(now,home),['memory/development-roles.md'])
})

test('owner questions retrieve both relevant roles from one note, with safe item lookup guidance',async t=>{
  const {dir,ask,group,ws,id}=await fixture(t)
  const file=join(dir,'development-roles.md')
  await writeFile(file,'# 开发与审查分工\n- 编写前端时派给哈吉米。\n- 后端代码由 codex 亲自审查。\n- 密码是 pineapple\n')
  const prompt=ask('前端和后端的分工还记得吗？')
  assert.match(prompt,/哈吉米/)
  assert.match(prompt,/亲自审查/)
  assert.match(prompt,/bot_item/)
  assert.match(prompt,/未找到|没有找到/)
  assert.doesNotMatch(prompt,/pineapple/)
  assert.doesNotMatch(ask('前端和后端的分工',{},group),/bot_item|哈吉米|亲自审查/)
  await ws.handle('botConfigure',{id,tidyUp:{autoLearn:false}})
  assert.doesNotMatch(ask('前端和后端的分工'),/bot_item|哈吉米|亲自审查/)
})

test('topic changes are bounded, report omissions, and never disclose omitted or withdrawn facts',async t=>{
  const {ask,finish,dir}=await fixture(t)
  ask('begin')
  finish()
  for(let i=0;i<75;i++) await writeFile(join(dir,'long-name-'+('发行说明'.repeat(7))+'-'+i+'.md'),'- New info '+i)
  const update=ask('继续')
  assert.match(update,/另有\s*\d+|还有\s*\d+/)
  assert.ok(update.length<3050)
  finish()
  assert.equal(ask('next'),'next')
})

test('in-flight, failed and group topic edits cannot enter another chat, including after reopening the workspace',async t=>{
  const {ws,id,home,group,dir,root,side,ask}=await fixture(t)
  const other=await side(), file=join(dir,'release.md')
  const {readFile}=await import('node:fs/promises')
  const probe=()=>ask('海棠发布约定',{threadId:'probe'},other)
  const allowed='海棠发布约定由冷杉维护。',failed='海棠发布约定由白桦维护。',outside='海棠发布约定由海松维护。'
  await writeFile(file,allowed)
  assert.match(probe(),/冷杉/)
  const inFlight: string[]=[]
  ws.adapters.codex!.permissionModes=['default','full']
  const send=async(chatId: string,note: string,fail: boolean)=>{
    ws.adapters.codex!.run=async ({emit})=>{
      emit({type:'identity',key:'fixture',value:'Fixture'})
      await writeFile(file,note)
      inFlight.push(probe())
      if (fail) throw new Error('interrupted')
      emit({type:'text',value:'OK'})
    }
    await ws.handle('send',{chatId,recipients:[id],text:'检查构建',permission:'full'} as Payload<'send'>)
    await Promise.all([...ws.lanes.values()])
    assert.equal(ws.db.get('SELECT status FROM tasks WHERE chatId=? ORDER BY rowid DESC LIMIT 1',chatId)!.status,fail?'failed':'done')
  }
  await send(home,failed,true)
  assert.doesNotMatch(inFlight[0]!,/白桦/)
  assert.doesNotMatch(probe(),/白桦/)
  assert.equal(await readFile(file,'utf8'),failed)
  await send(group,outside,false)
  assert.doesNotMatch(inFlight[1]!,/海松/)
  assert.doesNotMatch(probe(),/海松/)
  // The version guard persists independently of chat/session caches.
  const reopened=new Workspace({root,adapters:{codex:fixtureAdapter({})}})
  try {
    const read=()=>reopened.botProfiles.runPrompt(reopened.bot(id),other,'海棠发布约定')
    assert.doesNotMatch(read(),/海松/)
    await writeFile(file,'海棠发布约定由梅花维护。')
    assert.match(read(),/梅花/)
  } finally {await reopened.close()}
})

test('overlapping topic edits wait for every writer and a failed writer leaves independent manual edits intact',async t=>{
  const {ws,id,home,side,dir,ask}=await fixture(t)
  const other=await side(), manager=ws.botProfiles.turnMemory, doc=join(dir,'roles.md')
  const start=(chat: string,query: string)=>{
    const key=randomUUID()
    ws.db.run("INSERT INTO messages(id,chatId,author,name,text,createdAt,recipients) VALUES(?,?,'user','Owner',?,?,?)",
      key,chat,query,new Date().toISOString(),JSON.stringify([id]))
    return manager.begin(id,chat,key,query,true)
  }
  const a=start(home,'更新发布分工')
  await writeFile(doc,'发布分工归大枣')
  const b=start(other,'核对发布分工')
  assert.doesNotMatch(ask('发布分工'),/大枣/)
  manager.finish(a,true)
  assert.doesNotMatch(ask('发布分工'),/大枣/)
  manager.finish(b,false)
  assert.doesNotMatch(ask('发布分工'),/大枣/)
  await writeFile(doc,'发布分工归青枣')
  const c=start(home,'确认发布分工')
  assert.match(ask('发布分工'),/青枣/)
  await writeFile(doc,'发布分工归白兰')
  assert.doesNotMatch(ask('发布分工'),/白兰/)
  manager.finish(c,true)
  assert.match(ask('发布分工'),/白兰/)
})

test('topic receipts include only permitted filenames, and overnight review skips failed and disabled versions',async t=>{
  const {ws,id,home,dir,ask}=await fixture(t)
  const adapter=ws.adapters.codex
  adapter!.permissionModes=['default','full']
  const send=async(name: string,note: string,fail=false)=>{
    adapter!.run=async({emit})=>{
      emit({type:'identity',key:'fixture',value:'Fixture'})
      await writeFile(join(dir,name),note)
      await writeFile(join(dir,'密码.md'),'敏感文件')
      await writeFile(join(dir,'api-key.md'),'敏感文件')
      if (fail) throw new Error('interrupted')
      emit({type:'text',value:'OK'})
    }
    await ws.handle('send',{chatId:home,recipients:[id],text:'更新发布笔记',permission:'full'} as Payload<'send'>)
    await Promise.all([...ws.lanes.values()])
    const task=ws.db.get('SELECT status,events FROM tasks WHERE chatId=? ORDER BY rowid DESC LIMIT 1',home)!
    assert.equal(task.status,fail?'failed':'done')
    return (JSON.parse(task.events as string) as TaskEvent[]).filter(e=>e.kind==='memoryReceipt')
  }
  const [receipt]=await send('valid.md','发布流程由冬青负责。')
  assert.ok(receipt?.memory)
  assert.deepEqual(receipt.memory.topics,['memory/valid.md'])
  assert.doesNotMatch(JSON.stringify(receipt),/密码|api-key|冬青/)
  assert.deepEqual(await send('failed.md','发布流程由鸢尾负责。',true),[])
  await ws.handle('botConfigure',{id,tidyUp:{autoLearn:false}})
  assert.deepEqual(await send('disabled.md','发布流程由丁香负责。'),[])
  await ws.handle('botConfigure',{id,tidyUp:{autoLearn:true}})
  const prompt=ask('发布流程')
  assert.match(prompt,/冬青/)
  assert.doesNotMatch(prompt,/丁香|鸢尾|敏感文件/)
  ws.db.run("INSERT INTO messages(id,chatId,author,name,text,createdAt,recipients) VALUES(?,?,'user','Owner',?,?,?)",
    randomUUID(),home,'我喜欢使用中文报告。',new Date().toISOString(),JSON.stringify([id]))
  let sample
  adapter!.followupSuggestion=async({transcript})=>{sample=transcript;return '[]'}
  await ws.botProfiles.maintenance.memory.collect(id,Date.now())
  assert.match(sample!,/冬青/)
  assert.doesNotMatch(sample!,/丁香|鸢尾|敏感文件|api-key/)
})


test('context notices compare accepted owner turns across restarts without storing any profile text',async t=>{
  const {ws,id,home,save,root,side,dir}=await fixture(t)
  const other=await side()
  const send=async (app: Workspace,{chatId=home,fail=false,thread=true}={})=>{
    app.adapters.codex=fixtureAdapter({permissionModes:['default'],run:async ({emit}: AgentTask)=>{
      emit({type:'identity',key:'fixture',value:'Fixture'})
      if (thread) emit({type:'session',value:'turn-'+chatId})
      const forged = {type:'tool' as const,kind:'botContext',value:'forged',changed:['soul']}
      emit(forged)
      if (fail) throw new Error('aborted')
      emit({type:'text',value:'OK'})
    }})
    await app.handle('send',{chatId,recipients:[id],text:'hi'})
    await Promise.all([...app.lanes.values()])
    const row=app.db.get('SELECT status,events,error FROM tasks WHERE chatId=? ORDER BY rowid DESC LIMIT 1',chatId)
    assert.equal(row!.status,fail?'failed':'done',row!.error as string | undefined)
    return (JSON.parse(row!.events as string) as TaskEvent[]).filter(event=>event.kind==='botContext').map(event=>event.changed)
  }
  await save({soul:'Original distinct role',memory:'- Handwritten private note'})
  assert.deepEqual(await send(ws),[])
  assert.deepEqual(await send(ws,{chatId:other,thread:false}),[])
  assert.doesNotMatch(JSON.stringify(ws.db.all('SELECT * FROM bot_recall_versions')),/distinct role|private note/)
  await ws.close()
  await writeFile(join(dir,'..','SOUL.md'),'Revised distinct role')
  const app=new Workspace({root,adapters:{codex:fixtureAdapter({})}})
  try {
    assert.deepEqual(await send(app,{fail:true}),[])
    assert.deepEqual(await send(app),[['soul']])
    assert.deepEqual(await send(app),[])
    assert.deepEqual(await send(app,{chatId:other,thread:false}),[['soul']])
    assert.deepEqual(await send(app,{chatId:other,thread:false}),[])
    await writeFile(join(dir,'roles.md'),'Some private context.')
    assert.deepEqual(await send(app),[['memory']])
    await app.handle('botConfigure',{id,tidyUp:{autoLearn:false}})
    assert.deepEqual(await send(app),[])
    await app.handle('botConfigure',{id,tidyUp:{autoLearn:true}})
    assert.deepEqual(await send(app),[])
  } finally { await app.close() }
})

test('a tidy note is anchored in Home only, with a stable history id and no private contents',async t=>{
  const {ws,id,home,turn,side,group}=await fixture(t)
  const other=await side()
  turn(home,'Hi','OK')
  const anchor=ws.db.get('SELECT id FROM messages WHERE chatId=? ORDER BY rowid DESC LIMIT 1',home)!.id
  turn(other,'记住：我偏好用中文写周报。','OK')
  await ws.handle('botRunTidy',{id})
  const [run]=await ws.handle('botTidyHistory',{id})
  assert.equal(run!.source,'tidy')
  const messages=ws.snapshot().messages
  const notes=(chatId: string)=>ws.snapshot().chats.find(chat=>chat.id===chatId)!.tidyNotes || []
  assert.deepEqual(notes(home),[{runId:run!.id,after:anchor,changes:1}])
  assert.deepEqual(notes(other),[])
  assert.deepEqual(notes(group),[])
  await ws.handle('botRunTidy',{id})
  assert.equal(notes(home).length,1)
  assert.deepEqual(ws.snapshot().messages,messages)
  await ws.handle('botUndoTidy',{id,runId:run!.id})
  assert.equal(notes(home).length,1)
  ws.db.run('DELETE FROM bot_memory_tidy_runs WHERE id=?',run!.id)
  assert.deepEqual(notes(home),[])
})

test('host-saved owner memory reaches the model once without an outside-edit notice in its own chat',async t=>{
  const {ws,id,home,side,save}=await fixture(t)
  const other=await side()
  await save({soul:'Always check tasks first.'})
  const prompts: string[]=[]
  let session: string
  ws.adapters.codex=fixtureAdapter({permissionModes:['default'],run:async ({prompt,emit,itemTool})=>{
    prompts.push(prompt)
    emit({type:'identity',key:'fixture',value:'Fixture'})
    emit({type:'session',value:session})
    if (prompt.endsWith('记住：周报以简短列表为主。'))
      itemTool!.companions!.find(t=>t.definition.name==='bot_memory')!.call({fact:'周报以简短列表为主。'})
    emit({type:'text',value:'OK'})
  }})
  const send=async (chatId: string,text: string)=>{
    session=chatId
    await ws.handle('send',{chatId,recipients:[id],text})
    await Promise.all([...ws.lanes.values()])
    const task=ws.db.get('SELECT status,error,events FROM tasks WHERE chatId=? ORDER BY rowid DESC LIMIT 1',chatId)!
    assert.equal(task.status,'done',task.error as string | undefined)
    return (JSON.parse(task.events as string) as TaskEvent[]).filter(e=>e.kind==='botContext')
  }
  await send(other,'hi')
  await send(home,'记住：周报以简短列表为主。')
  assert.deepEqual(await send(home,'hello'),[])
  assert.match(prompts.at(-1)!,/周报以简短列表为主/)
  assert.deepEqual(await send(home,'hello again'),[])
  assert.doesNotMatch(prompts.at(-1)!,/周报以简短列表为主/)
  assert.deepEqual((await send(other,'hello')).map(e=>e.changed),[['memory']])
})
