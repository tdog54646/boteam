import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chmod, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { applyWorkspaceRestore, exportWorkspaceBackup, stageWorkspaceRestore } from '../desktop/settings-data.mts'
import { canDispatchFile } from '../desktop/attachments.mts'
import { TurnRequests } from '../desktop/turns/requests.mts'
import type { RunningTurn } from '../desktop/workspace-types.mts'
import { partial } from './fixtures/partial.mts'
import type { Workspace } from '../desktop/workspace.mts'
import { action, managerFixture, rows, type Turn } from './fixtures/project-manager.mts'
import { reportDelivery, signDelivery } from './fixtures/handoff.mts'

const sample='invoice,total\n42,100'
const sha256=createHash('sha256').update(sample).digest('hex')
const sheet={name:'invoice.csv',size:Buffer.byteLength(sample),sha256}

async function upload(ws: Workspace, scope:string) {
  return ws.handle('addAttachments',{scope,files:[
    {name:'private.csv',text:'unrelated-data'},
    {name:sheet.name,bytes:Buffer.from(sample)},
    {name:'screenshot.png',bytes:Buffer.from('other-screenshot')},
    {name:'credentials.json',text:'excluded'},
  ]})
}

async function pending(ws:Workspace) {
  const until=Date.now()+8000
  do {
    const task=ws.snapshot().tasks.find(t=>t.status==='approval')
    if (task?.approval) {
      assert.equal(task.approval.kind,'dispatchFiles')
      return {taskId:task.id,requestId:task.approval.id,request:task.approval}
    }
    if (!ws.lanes.size) break
    await delay(10)
  } while (Date.now()<until)
  assert.fail('No file selection was requested for the actual recipient')
}

async function verifyCopy(turn: Turn,sourceId:string) {
  assert.equal(turn.attachments?.length,1)
  const path=turn.attachments![0]!.path
  assert.ok(path.endsWith('/'+sheet.name) && !path.includes(sourceId))
  assert.equal(await readFile(path,'utf8'),sample)
  assert.equal((await stat(path)).mode & 0o222,0)
  assert.ok(turn.prompt.includes(path) && turn.prompt.includes(sha256))
  assert.doesNotMatch(turn.prompt,/unrelated-data|screenshot\.png|private\.csv|credentials\.json|private-memory-marker/u)
  return path
}

test('file candidates exclude folders, credentials and invalid file metadata',()=>{
  const file={id:'12345678-1234-4567-8901-123456789abc',kind:'file',name:'a.csv',size:1}
  assert.equal(canDispatchFile(file),true)
  for (const name of ['.env','.env.dev','id_ed25519','client-secret.json','credentials.json','auth.json','a.pem','a.p8','device.ppk','../other',''])
    assert.equal(canDispatchFile({...file,name}),false,name)
  for (const patch of [{id:'../id'},{kind:'folder'},{size:-1},{size:64*1024*1024+1},{size:1.5}])
    assert.equal(canDispatchFile({...file,...patch}),false)
})

test('the host enforces the total transfer limit and keeps invalid choices retryable',async()=>{
  const state=partial<RunningTurn>({chatId:'chat',nativeActive:true,verified:true,controller:new AbortController(),approval:null})
  const requests=new TurnRequests({
    running:new Map([['task',state]]),lifetime:new AbortController().signal,
    db:partial({run:()=>({changes:1}),transaction:work=>work()}),event(){},notify(){},notifyApproval(){},
  })
  const files=[32*1024*1024,32*1024*1024,1].map((size,i)=>({id:String(i),name:i+'.csv',size}))
  const selection=requests.requestFiles('task',state,{recipientId:'qa',recipientName:'QA',detail:'核对',files})
  const requestId=state.approval!.id
  const submit=(attachmentIds:string[])=>requests.chooseDispatchFiles({taskId:'task',requestId,attachmentIds})
  assert.throws(()=>requests.answerQuestions({taskId:'task',requestId,answers:{}}))
  assert.throws(()=>submit(['0','1','2']),/64 MiB/)
  assert.throws(()=>submit(new Array<string>(1)),/选择/)
  assert.equal(state.approval!.id,requestId)
  submit(['0','1'])
  assert.deepEqual(await selection,['0','1'])
  assert.throws(()=>submit([]))
})

test('a classic dispatch shares one immutable snapshot, with stable receipts and no repeated copies',async t=>{
  let sourceId='',copy=''
  const f=await managerFixture(t,async turn=>{
    if (turn.bot.id===f.qa) copy=await verifyCopy(turn,sourceId)
    if (turn.reviewDelegation && !turn.threadId) {
      const send=()=>turn.reviewDelegation!.request!({botId:f.qa,task:'复算总额'},'one')
      const first=await send()
      assert.deepEqual(await send(),first)
    }
    return '已记录'
  },{disabled:true})
  const {ws,home,lead,qa}=f
  const settings=await ws.handle('botFiles',{id:lead})
  await ws.handle('botSaveFiles',{id:lead,revision:settings.revision,soul:settings.soul,memory:'private-memory-marker'})
  const files=await upload(ws,home)
  sourceId=files[1]!.id
  await ws.handle('send',{chatId:home,text:'请把复算子任务派给 @QA',recipients:[lead],mentionedBotIds:[qa],attachmentIds:files.map(v=>v.id)})
  const {taskId,requestId,request}=await pending(ws)
  assert.equal(request.recipientId,qa)
  assert.equal(request.recipientName,'QA')
  assert.equal(request.detail,'复算总额')
  assert.deepEqual(request.files.map(v=>v.name),['private.csv',sheet.name,'screenshot.png'])
  assert.equal(ws.snapshot().botDelegations.length,0)
  const respond=(attachmentIds:string[])=>ws.handle('chooseDispatchFiles',{taskId,requestId,attachmentIds})
  await assert.rejects(ws.handle('approve',{taskId,approvalId:requestId,allow:true}))
  for (const ids of [[files[3]!.id],['/tmp/elsewhere'],[sourceId,sourceId]]) await assert.rejects(respond(ids))
  await respond([sourceId])
  await assert.rejects(respond([sourceId]))
  await f.drain()
  assert.ok(copy)
  const source=join(f.root,'attachments',sourceId,sheet.name)
  await chmod(source,0o600)
  await writeFile(source,'different contents')
  assert.equal(await readFile(copy,'utf8'),sample)
  assert.deepEqual(ws.snapshot().botDelegations.map(row=>row.files),[[sheet]])
  assert.equal((await readdir(join(f.root,'attachments'))).length,files.length+1)
  await f.restart()
  assert.deepEqual(f.ws.snapshot().botDelegations[0]?.files,[sheet])
  assert.equal(await readFile(copy,'utf8'),sample)
})

test('confirming a handoff with files does not forward the previous conversation',async t=>{
  const f=await managerFixture(t,async turn=>{
    if (turn.bot.id===f.qa) {
      assert.equal(turn.attachments?.length,1)
      assert.match(turn.prompt,/复核报价/)
      assert.doesNotMatch(turn.prompt,/private-previous|private-answer|private\.csv|screenshot\.png/u)
      return '复核完成'
    }
    if (turn.reviewDelegation) await turn.reviewDelegation.request!({botId:f.qa,task:'复核报价'},'handoff')
    return 'private-answer'
  },{disabled:true})
  await f.send('private-previous')
  await f.drain()
  const {ws,home,lead}=f
  const files=await upload(ws,home)
  await ws.handle('send',{chatId:home,recipients:[lead],text:'请自行选择合适的 Bot 接管当前任务：复核报价',attachmentIds:files.map(v=>v.id)})
  const {taskId,requestId}=await pending(ws)
  await ws.handle('chooseDispatchFiles',{taskId,requestId,attachmentIds:[files[1]!.id]})
  await f.drain()
  assert.equal(ws.snapshot().botDelegations[0]?.mode,'handoff')
})

for (const group of [false,true]) test('manager handoff receipts and the target use the same selected file · group='+group,async t=>{
  let sourceId='',sent=false
  const f=await managerFixture(t,async turn=>{
    if (turn.bot.id===f.qa) {
      await verifyCopy(turn,sourceId)
      await reportDelivery(turn,'合计为 100')
    } else if (!sent) {
      sent=true
      const send=()=>action(turn,'send',{type:'handoff',to:'bot:QA',subject:'发票复核',body:'复算金额',requestId:'fixed-invoices'})
      const receipt=await send()
      assert.deepEqual(rows(receipt.files),[sheet])
      assert.deepEqual(await send(),receipt)
    } else await signDelivery(turn)
    return '完成'
  })
  const {ws,home,lead}=f
  const chatId=group ? f.group : home
  const files=await upload(ws,chatId)
  sourceId=files[1]!.id
  await ws.handle('send',{chatId,recipients:group?[]:[lead],text:'安排 QA 接管发票核算',attachmentIds:files.map(v=>v.id)})
  const {taskId,requestId,request}=await pending(ws)
  assert.equal(request.recipientId,f.qa)
  assert.match(request.detail,/发票复核/u)
  await ws.handle('chooseDispatchFiles',{taskId,requestId,attachmentIds:[sourceId]})
  await f.drain()
  const state=ws.snapshot()
  assert.deepEqual((group?state.groupReviews:state.botDelegations).map(r=>r.files),[[sheet]])
  assert.equal(f.turns.filter(turn=>turn.bot.id===f.qa).length,1)
})

for (const change of ['recipient','sender','source','cancel','skip','rollback']) test('file prompt handles '+change+' without leaking a copy',async t=>{
  const f=await managerFixture(t,async turn=>{
    if (turn.bot.id===f.qa) {
      assert.equal(change,'skip')
      assert.deepEqual(turn.attachments,[])
      assert.doesNotMatch(turn.prompt,/invoice\.csv|unrelated-data/u)
    } else if (!turn.threadId) {
      const operation=async()=>turn.reviewDelegation!.request!({botId:f.qa,task:'核实'},'test')
      if (change==='skip') await operation()
      else await assert.rejects(operation)
    }
    return 'ok'
  },{disabled:true})
  const {ws,home,lead,qa}=f
  const files=await upload(ws,home)
  await ws.handle('send',{chatId:home,recipients:[lead],mentionedBotIds:[qa],text:'请把工作派给 @QA',attachmentIds:files.map(v=>v.id)})
  const {taskId,requestId}=await pending(ws)
  const input={taskId,requestId,attachmentIds:change==='skip'?[]:[files[1]!.id]}
  if (change==='recipient') ws.db.run("UPDATE accounts SET identity='replaced' WHERE id='local'")
  if (change==='sender') ws.db.run("UPDATE bots SET accountId='changed' WHERE id=?",lead)
  if (change==='source') {
    const path=join(f.root,'attachments',files[1]!.id,sheet.name)
    await chmod(path,0o600)
    await writeFile(path,sample.replace('100','200'))
    await chmod(path,0o400)
  }
  if (change==='rollback') ws.db.db.exec("CREATE TRIGGER reject_child BEFORE INSERT ON bot_delegation_children BEGIN SELECT RAISE(ABORT,'rollback'); END")
  if (change==='cancel') {
    await ws.handle('cancel',{taskId})
    await assert.rejects(ws.handle('chooseDispatchFiles',input))
  } else await ws.handle('chooseDispatchFiles',input)
  await f.drain(false)
  assert.equal(ws.snapshot().botDelegations.length,change==='skip'?1:0)
  assert.equal((await readdir(join(f.root,'attachments'))).length,files.length)
})

for (const cancel of [false,true]) test('parallel handoffs confirm independently and commit together · cancel='+cancel,async t=>{
  const f=await managerFixture(t,async turn=>{
    if (turn.bot.id!==f.lead) {
      assert.equal(cancel,false)
      assert.equal(turn.attachments?.length,1)
      const name=turn.bot.id===f.qa ? 'qa.txt' : 'dev.txt'
      assert.equal(await readFile(turn.attachments![0]!.path,'utf8'),name)
      assert.ok(!turn.prompt.includes(turn.bot.id===f.qa ? 'dev.txt' : 'qa.txt'))
    } else if (!turn.threadId) {
      const assignments=[{botId:f.qa,task:'质量复核'},{botId:f.dev,task:'整理报表'}]
      const send=async()=>turn.reviewDelegation!.requestBatch!(assignments,'multi')
      if (cancel) await assert.rejects(send)
      else {
        const receipt=await send()
        assert.deepEqual(await send(),receipt)
      }
    }
    return '收到'
  },{disabled:true})
  const {ws,home,lead,qa,dev}=f
  const files=await ws.handle('addAttachments',{scope:home,files:['qa.txt','dev.txt'].map(name=>({name,text:name}))})
  await ws.handle('send',{chatId:home,recipients:[lead],mentionedBotIds:[qa,dev],
    text:'请同时派给 @QA 和 @Dev 两项任务',attachmentIds:files.map(v=>v.id)})
  const first=await pending(ws)
  assert.equal(first.request.recipientId,qa)
  const response={taskId:first.taskId,requestId:first.requestId,attachmentIds:[files[0]!.id]}
  await ws.handle('chooseDispatchFiles',response)
  const next=await pending(ws)
  assert.equal(next.request.recipientId,dev)
  assert.notEqual(next.requestId,first.requestId)
  assert.equal(next.taskId,first.taskId)
  await assert.rejects(ws.handle('chooseDispatchFiles',response))
  assert.equal(ws.snapshot().botDelegations.length,0)
  assert.equal((await readdir(ws.attachments.dir)).length,2)
  if (cancel) await ws.handle('cancel',{taskId:next.taskId})
  else await ws.handle('chooseDispatchFiles',{taskId:next.taskId,requestId:next.requestId,attachmentIds:[files[1]!.id]})
  await f.drain(!cancel)
  const children=ws.snapshot().botDelegations
  assert.deepEqual(children.map(row=>row.files?.map(file=>file.name)),cancel?[]:[['qa.txt'],['dev.txt']])
  assert.equal((await readdir(ws.attachments.dir)).length,cancel?2:4)
  if (cancel) return
  const copyId=ws.db.required<{attachmentId:string}>('SELECT attachmentId FROM dispatch_files WHERE taskId=?',children[0]!.childTaskId).attachmentId
  const child=children[0]!.childChatId
  await assert.rejects(ws.handle('attachmentPreview',{chatId:child,attachmentId:copyId}))
  await ws.handle('deleteChat',{chatId:child})
  assert.equal((await readdir(ws.attachments.dir)).length,3)
  assert.equal(ws.db.all('SELECT 1 FROM dispatch_files').length,1)
  assert.deepEqual(ws.db.all('PRAGMA foreign_key_check'),[])
})

test('a second handoff asks again for only the received versions and accepts a text-only decision',async t=>{
  let first=false,second=false
  const f=await managerFixture(t,async turn=>{
    if (turn.bot.id===f.lead && !first) {
      first=true
      await action(turn,'send',{to:'bot:QA',type:'handoff',body:'独立核对原件',subject:'复核'})
    } else if (turn.bot.id===f.qa && !second) {
      second=true
      assert.equal(turn.attachments?.length,1)
      await action(turn,'send',{to:'bot:Dev',type:'handoff',body:'检查金额格式'})
    } else if (turn.bot.id===f.dev) {
      assert.deepEqual(turn.attachments,[])
      assert.doesNotMatch(turn.prompt,/invoice\.csv|private\.csv|unrelated-data/u)
      await reportDelivery(turn,'格式正确')
    } else await signDelivery(turn,turn.bot.id===f.qa)
    return '完成'
  })
  const {ws,home,lead}=f
  const files=await upload(ws,home)
  await ws.handle('send',{chatId:home,recipients:[lead],text:'核算发票',attachmentIds:files.map(v=>v.id)})
  const original=await pending(ws)
  await ws.handle('chooseDispatchFiles',{taskId:original.taskId,requestId:original.requestId,attachmentIds:[files[1]!.id]})
  const next=await pending(ws)
  assert.notEqual(next.requestId,original.requestId)
  assert.equal(next.request.recipientId,f.dev)
  assert.deepEqual(next.request.files.map(v=>v.name),[sheet.name])
  assert.notEqual(next.request.files[0]?.id,files[1]?.id)
  assert.match(next.request.item || '',/复核/u)
  await ws.handle('chooseDispatchFiles',{taskId:next.taskId,requestId:next.requestId,attachmentIds:[]})
  await f.drain()
  assert.equal(f.turns.length,5)
  assert.deepEqual(ws.snapshot().botDelegations.map(d=>d.files),[[sheet],undefined])
})

for (const change of ['member','peer']) test('a changed group roster voids file approval and both receipts · '+change,async t=>{
  const f=await managerFixture(t,async turn=>{
    await assert.rejects(action(turn,'send',{to:'bot:QA',type:'handoff',body:'核算发票'}),/变化|失效/)
    return '停止'
  })
  const {ws,group}=f
  const files=await upload(ws,group)
  await ws.handle('send',{chatId:group,recipients:[],text:'请复核报表',attachmentIds:files.map(v=>v.id)})
  const {taskId,requestId}=await pending(ws)
  if (change==='member') ws.db.run('DELETE FROM members WHERE botId=? AND chatId=?',f.dev,group)
  else ws.db.run("INSERT INTO bot_peer_group_members VALUES(?,'remote','host','other','Peer','host','codex',123)",group)
  await ws.handle('chooseDispatchFiles',{taskId,requestId,attachmentIds:[files[1]!.id]})
  await f.drain(false)
  for (const name of ['orchestration_messages','group_reviews','dispatch_files'])
    assert.deepEqual(ws.db.all('SELECT 1 FROM '+name),[])
  assert.equal((await readdir(join(f.root,'attachments'))).length,files.length)
})

test('an altered copy is rejected before entering the recipient adapter',async t=>{
  const f=await managerFixture(t,async turn=>{
    assert.equal(turn.bot.id,f.lead)
    if (!turn.threadId) {
      await turn.reviewDelegation!.request!({botId:f.qa,task:'核实'},'reference')
      const row=f.ws.db.required<{id:string}>('SELECT attachmentId AS id FROM dispatch_files')
      const path=join(f.root,'attachments',row.id,sheet.name)
      await chmod(path,0o600)
      await writeFile(path,sample.replace('100','400'))
      await chmod(path,0o400)
    }
    return '完成'
  },{disabled:true})
  const {ws,home,lead,qa}=f
  const files=await upload(ws,home)
  await ws.handle('send',{chatId:home,recipients:[lead],mentionedBotIds:[qa],text:'请把工作派给 @QA',attachmentIds:files.map(v=>v.id)})
  const {taskId,requestId}=await pending(ws)
  await ws.handle('chooseDispatchFiles',{taskId,requestId,attachmentIds:[files[1]!.id]})
  await f.drain(false)
  assert.equal(ws.snapshot().botDelegations[0]?.childStatus,'failed')
  assert.ok(!f.turns.some(t=>t.bot.id===qa))
})

test('a portable backup keeps the originals without live copies or authorization, and an older database upgrades in place',async t=>{
  const f=await managerFixture(t,async turn=>{
    if (turn.reviewDelegation && !turn.threadId) await turn.reviewDelegation.request!({botId:f.qa,task:'核实'},'portable')
    return '完成'
  },{disabled:true})
  const {ws,home,lead,qa}=f
  const files=await upload(ws,home)
  await ws.handle('send',{chatId:home,recipients:[lead],mentionedBotIds:[qa],text:'请把工作派给 @QA',attachmentIds:files.map(v=>v.id)})
  const {taskId,requestId}=await pending(ws)
  await ws.handle('chooseDispatchFiles',{taskId,requestId,attachmentIds:[files[1]!.id]})
  await f.drain()
  const copy=ws.db.required<{id:string}>('SELECT attachmentId AS id FROM dispatch_files').id
  const file=f.root+'.boteam'
  t.after(()=>rm(file,{force:true}))
  await exportWorkspaceBackup(f.root,file)
  assert.equal((await readFile(file)).includes(copy),false)
  await ws.close()
  await stageWorkspaceRestore(f.root,file)
  await applyWorkspaceRestore(f.root)
  await f.restart()
  assert.deepEqual(f.ws.db.all('SELECT * FROM dispatch_files'),[])
  assert.equal((await readdir(join(f.root,'attachments'))).length,files.length)
  const restored=join(f.root,'attachments',files[1]!.id,sheet.name)
  assert.equal(await readFile(restored,'utf8'),sample)
  assert.equal((await stat(restored)).mode & 0o222,0)
  assert.equal(f.ws.snapshot().tasks.find(t=>t.id===taskId)?.status,'done')
  f.ws.db.db.exec('DROP TABLE dispatch_files; DROP TABLE delivery_ranges')
  await f.restart()
  assert.deepEqual(f.ws.db.all('PRAGMA foreign_key_check'),[])
  assert.deepEqual(f.ws.db.all('SELECT * FROM dispatch_files'),[])
  assert.deepEqual(f.ws.db.all('SELECT * FROM delivery_ranges'),[])
  assert.equal(f.ws.snapshot().messages.find(m=>m.attachments.length)?.attachments.length,files.length)
})
