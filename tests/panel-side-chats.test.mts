import type { AgentAttachment, AgentTask } from '../desktop/adapters/types.mts'
import { fixtureAdapter } from './fixtures/agent-adapter.mts'
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp,rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { Workspace } from '../desktop/workspace.mts'
import { applyWorkspaceRestore, exportWorkspaceBackup, stageWorkspaceRestore } from '../desktop/settings-data.mts'

async function setup(t: TestContext) {
  const root=await mkdtemp(join(tmpdir(),'boteam-side-chat-'))
  const runs: ({ id: string | undefined; threadId: string; cwd: string; prompt: string; permission: string | undefined; bot: string | undefined; attachments: AgentAttachment[] | undefined; })[]=[]
  const adapter=fixtureAdapter({permissionModes:['default','read-only','full'],async run(scope: AgentTask) {
    const threadId=scope.threadId || randomUUID()
    runs.push({id:scope.chatId,threadId,cwd:scope.cwd,prompt:scope.prompt,permission:scope.permission,bot:scope.bot.id,attachments:scope.attachments})
    scope.emit({type:'identity',value:'User',key:scope.account.identity})
    scope.emit({type:'session',value:threadId})
    scope.emit({type:'text',value:'reply to '+scope.prompt.slice(-30)})
  }})
  const options={root,adapters:{codex:adapter}}
  let app=new Workspace(options)
  t.after(async () => {await app.close();await rm(root,{force:true,recursive:true})})
  app.db.run('INSERT INTO accounts(id,provider,identity,info) VALUES(?,?,?,?)','account','codex','user',JSON.stringify({status:'ready'}))
  const bot=await app.handle('createBot',{name:'One',accountId:'account',cwd:root})
  return {root,get app(){return app},bot,runs, async reopen(){await app.close();app=new Workspace(options)}}
}
const dataUrl='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGOYkNABAAL8AXmZYPM0AAAAAElFTkSuQmCC'
const settle = (ws: Workspace) => Promise.all([...ws.lanes.values()])

test('side chats keep a frozen parent reference, separate native history and permissions across restart',async t => {
  const fx=await setup(t), ws=fx.app
  const chatId=await ws.handle('createChat',{kind:'direct',members:[fx.bot]})
  await ws.handle('send',{chatId,recipients:[fx.bot],text:'Parent detail'})
  await settle(ws)
  ws.db.run('INSERT INTO composer_settings(chatId,botId,permission) VALUES(?,?,?)',chatId,fx.bot,'read-only')
  const ask={chatId,botId:fx.bot,text:'Why?',requestId:randomUUID(),annotations:[{id:'excerpt',source:'design.docx',text:'section A'}]}
  const response=await ws.handle('panelSideChatSend',ask)
  assert.deepEqual(await ws.handle('panelSideChatSend',ask),response)
  await settle(ws)
  const [parent,side]=fx.runs
  assert.notEqual(parent!.id,side!.id)
  assert.notEqual(parent!.threadId,side!.threadId)
  assert.equal(side!.permission,'read-only')
  assert.equal(side!.cwd,parent!.cwd)
  for (const term of ['Parent detail','Why?','design.docx','section A']) assert.ok(side!.prompt.includes(term))
  const snapshot=ws.snapshot()
  assert.deepEqual(snapshot.chats.map(chat=>chat.id),[chatId])
  assert.deepEqual(snapshot.messages.map(m=>m.chatId),[chatId,chatId])
  assert.equal(snapshot.sideChats[0]!.messages.length,2)
  await fx.reopen()
  const restored=fx.app
  await restored.handle('panelSideChatSend',{chatId,botId:fx.bot,text:'continue',requestId:randomUUID()})
  await settle(restored)
  assert.equal(fx.runs.at(-1)!.threadId,side!.threadId)
  assert.ok(!fx.runs.at(-1)!.prompt.includes('Parent detail'))
  await restored.handle('deleteChat',{chatId})
  assert.equal(restored.db.get('SELECT count(*) AS n FROM chats')!.n,0)
  assert.equal(restored.db.get('SELECT count(*) AS n FROM tasks')!.n,0)
})

test('a group side chat uses only the selected member and published messages and rolls back invalid first submissions',async t => {
  const {app,bot,runs}=await setup(t)
  const other=await app.handle('createBot',{name:'Two',accountId:'account'})
  const chatId=await app.handle('createChat',{kind:'group',members:[bot,other]})
  const group={chatId,botId:other,requestId:randomUUID(),text:'What does this mean?'}
  app.db.run("INSERT INTO messages(id,chatId,author,name,text,createdAt,recipients) VALUES('local',?,'user','Me','not published','now','[]')",chatId)
  await assert.rejects(app.handle('panelSideChatSend',{...group,text:''}))
  assert.equal(app.db.get('SELECT count(*) AS n FROM panel_side_chats')!.n,0)
  await assert.rejects(app.handle('panelSideChatSend',{...group,botId:'unknown'}))
  await app.handle('panelSideChatSend',group)
  await settle(app)
  assert.equal(runs[0]!.bot,other)
  assert.ok(!runs[0]!.prompt.includes('not published'))
  assert.equal(app.snapshot().sideChats[0]!.parentId,chatId)
  assert.equal(app.db.get('SELECT count(*) AS n FROM messages WHERE chatId=?',chatId)!.n,1)
  await app.handle('setChatArchived',{chatId,archived:true})
  await assert.rejects(app.handle('panelSideChatSend',{...group,requestId:randomUUID()}))
})


test('a live side reply streams before completion and approval and stop use its own task',async t => {
  const {app,bot}=await setup(t)
  const chatId=await app.handle('createChat',{kind:'direct',members:[bot]})
  const started=Promise.withResolvers<void>(), afterApproval=Promise.withResolvers<void>()
  app.adapters.codex!.run=async ({emit,approve,ask,signal}) => {
    emit({type:'identity',value:'User',key:'user'})
    emit({type:'session',value:randomUUID()})
    emit({type:'text',value:'Partial answer'})
    const approved=approve({title:'Inspect file',detail:'notes.md'})
    started.resolve()
    if (!await approved) return
    const asked=ask!([{id:'question',question:'Continue?',options:[{label:'Yes'}]}])
    afterApproval.resolve()
    assert.equal(await asked,false)
    assert.equal(signal.aborted,true)
  }
  await app.handle('panelSideChatSend',{chatId,botId:bot,requestId:randomUUID(),text:'Inspect this'})
  await started.promise
  const side=()=>app.snapshot().sideChats[0]
  await assert.rejects(app.handle('deleteChat',{chatId}),/任务/)
  const task=side()!.tasks[0]!
  assert.equal(task.status,'approval')
  assert.equal(app.snapshot().tasks.length,0)
  await new Promise(resolve=>setTimeout(resolve,85))
  assert.equal(side()!.messages.at(-1)!.text,'Partial answer')
  await app.handle('approve',{taskId:task.id,approvalId:task.approval!.id,allow:true})
  await afterApproval.promise
  assert.equal(side()!.tasks[0]!.approval!.kind,'questions')
  await app.handle('cancel',{taskId:task.id})
  await settle(app)
  assert.equal(side()!.tasks[0]!.status,'interrupted')
  assert.equal(side()!.tasks[0]!.approval,null)
})

test('restoring a backup keeps side chats out of the main chat list and retains their relationships', async t => {
  const fx=await setup(t)
  const chatId=await fx.app.handle('createChat',{kind:'direct',members:[fx.bot]})
  const req={chatId,botId:fx.bot,text:'A private follow-up',requestId:randomUUID()}
  const accepted=await fx.app.handle('panelSideChatSend',req)
  await settle(fx.app)
  const backup=join(tmpdir(),randomUUID()+'.boteam')
  t.after(() => rm(backup,{force:true}))
  await exportWorkspaceBackup(fx.root,backup)
  await stageWorkspaceRestore(fx.root,backup)
  await fx.app.close()
  await applyWorkspaceRestore(fx.root)
  await fx.reopen()
  const state=fx.app.snapshot()
  assert.deepEqual(state.chats.map(row=>row.id),[chatId])
  assert.equal(state.messages.length,0)
  assert.equal(state.sideChats.length,1)
  assert.equal(state.sideChats[0]!.messages[0]!.text,req.text)
  assert.deepEqual(await fx.app.handle('panelSideChatSend',req),accepted)
})


test('a cropped image follows its parent scope into only the side turn, including on retry',async t => {
  const {app,bot,runs}=await setup(t)
  const create=()=>app.handle('createChat',{kind:'direct',members:[bot]})
  const first=await create(), second=await create()
  const {id}=await app.handle('stageAnnotationImage',{scope:first,dataUrl})
  const req={chatId:second,botId:bot,requestId:randomUUID(),text:'What is in the selected area?',annotations:[{
    id:randomUUID(),source:'Report.pdf',locator:'Page 4',text:'',imageId:id,region:{x:0.2,y:0.1,width:0.3,height:0.4}}]}
  await assert.rejects(app.handle('panelSideChatSend',req),/当前聊天/)
  assert.deepEqual(app.snapshot().sideChats,[])
  req.chatId=first
  const response=await app.handle('panelSideChatSend',req)
  assert.deepEqual(await app.handle('panelSideChatSend',req),response)
  await settle(app)
  assert.equal(runs.length,1)
  assert.equal(runs[0]!.attachments!.length,1)
  assert.equal(runs[0]!.attachments![0]!.mimeType,'image/png')
  assert.equal(app.snapshot().sideChats[0]!.messages[0]!.attachments[0]!.id,id)
  assert.equal(app.snapshot().messages.length,0)
})


test('a new ordinary agent chat uses its native identity for a separate multi-turn side chat with an image', async t => {
  const {app,runs}=await setup(t)
  const native='native-account'
  app.db.run('INSERT INTO accounts(id,provider,identity,info) VALUES(?,?,?,?)',native,'codex','native:codex',JSON.stringify({status:'ready'}))
  app.accounts.systemDefault=async provider => { assert.equal(provider,'codex'); return native }
  app.accounts.current=async account => { assert.equal(account.id,native); return account }
  const chatId=await app.handle('createChat',{kind:'agent',provider:'codex'})
  assert.equal(app.db.get('SELECT 1 FROM members WHERE chatId=?',chatId),undefined)
  await app.handle('send',{chatId,text:'First ordinary turn'})
  await settle(app)
  const {id}=await app.handle('stageAnnotationImage',{scope:chatId,dataUrl})
  const request={chatId,botId:'agent:codex',text:'What is in this area?',requestId:randomUUID(),annotations:[{
    id:randomUUID(),source:'diagram.png',region:{x:0,y:0,width:1,height:1},imageId:id}]}
  await app.handle('panelSideChatSend',request)
  await settle(app)
  await app.handle('panelSideChatSend',{chatId,botId:'agent:codex',requestId:randomUUID(),text:'Which colour?'})
  await settle(app)
  const [parent,first,second]=runs
  assert.notEqual(parent!.threadId,first!.threadId)
  assert.equal(first!.threadId,second!.threadId)
  assert.equal(first!.bot,'agent:codex')
  assert.equal(first!.attachments![0]!.mimeType,'image/png')
  assert.match(first!.prompt,/First ordinary turn/)
  const {chats,sideChats}=app.snapshot()
  assert.deepEqual(chats.map(chat=>chat.id),[chatId])
  assert.equal(sideChats[0]!.messages.length,4)
  assert.equal(sideChats[0]!.accountId,native)
})
