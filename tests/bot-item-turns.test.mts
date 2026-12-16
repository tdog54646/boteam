import type { ItemTask } from './fixtures/task.mts'
import { fixtureAdapter } from './fixtures/agent-adapter.mts'
import assert from 'node:assert/strict'
import test from 'node:test'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Workspace } from '../desktop/workspace.mts'

test('a comment stays in its item’s source chat, preserves attachments and binds only the owning Bot', async t => {
  const root = await mkdtemp(join(tmpdir(),'boteam-item-turn-'))
  const adapter = fixtureAdapter({async run({account,bot,prompt,emit,threadId,reviewDelegation,itemTool}: ItemTask) {
    emit({type:'identity',key:account.identity,value:bot.name})
    emit({type:'session',value:threadId || randomUUID()})
    assert.equal(reviewDelegation,undefined)
    assert.ok(prompt.includes('Original title'))
    const current = await itemTool.call({action:'get',itemId:'#1'})
    assert.equal(current.activity.at(-1)!.actor,'user')
    await itemTool.call({action:'update',itemId:current.id,version:current.version,title:'Revised title',
      description:'Clearer instructions',doneMeans:'Three steps completed'})
    emit({type:'text',value:'Reading the current item.',itemId:'progress',phase:'commentary'})
    emit({type:'text',value:'Revised the three fields.',itemId:'result',phase:'final_answer'})
  }})
  const ws = new Workspace({root,adapters:{codex:adapter}})
  t.after(async () => {await ws.close(); await rm(root,{recursive:true,force:true})})
  ws.db.run("INSERT INTO accounts(id,provider,identity,info) VALUES('a','codex','fixture','{\"status\":\"ready\"}')")
  const owner = await ws.handle('createBot',{name:'Owner',accountId:'a'})
  const peer = await ws.handle('createBot',{name:'Peer',accountId:'a'})
  const group = await ws.handle('botCreateGroup',{name:'Group',members:[peer,owner],replyMode:{kind:'all'}})
  const item = ws.botProfiles.items.create({botId:owner,chatId:group,title:'Original title'})
  const [file] = await ws.handle('addAttachments',{scope:'item:'+item.id,files:[{name:'note.md',text:'Evidence'}]})
  const [unrelated] = await ws.handle('addAttachments',{scope:group,files:[{name:'draft.md',text:'Unsent draft'}]})
  const args = {id:owner,itemId:item.id,text:'@Peer 帮我改简单些'}
  await assert.rejects(ws.handle('botItemComment',{...args,version:item.version+1,attachmentIds:[file!.id]}),/已更新/)
  await assert.rejects(ws.handle('botItemComment',{...args,id:peer}),/事项/)
  await assert.rejects(ws.handle('botItemComment',{...args,attachmentIds:[unrelated!.id]}),/附件/)
  assert.equal(ws.snapshot().messages.length,0)
  assert.equal(ws.botProfiles.items.get(owner,item.id).activity.length,1)
  const messageId = await ws.handle('botItemComment',{...args,attachmentIds:[file!.id]})
  while (ws.lanes.size) await Promise.all(ws.lanes.values())
  const state = ws.snapshot()
  assert.deepEqual(state.tasks.map(task=>[task.botId,task.status,task.error]),[[owner,'done','']])
  const message = state.messages.find(message=>message.id===messageId)!
  assert.deepEqual([message.author,message.text,message.recipients,message.attachments[0]!.id],['user',args.text,[owner],file!.id])
  const saved = await ws.handle('botItemDetail',{id:owner,itemId:item.id})
  assert.equal(saved.number,item.number)
  assert.equal(saved.title,'Revised title')
  assert.deepEqual(saved.activity.map(event=>[event.kind,event.actor]),[
    ['created','bot'],['comment','user'],['edited','bot'],['comment','bot']])
  assert.equal(saved.activity[1]!.messageId,messageId)
  assert.deepEqual(saved.activity[1]!.attachmentIds,[file!.id])
  assert.equal(saved.activity.at(-1)!.text,'Revised the three fields.')
  assert.deepEqual(ws.attachments.list(group).map(row=>row.id),[unrelated!.id])
})

test('a returned answer leaves an accepted item open until the owning Bot explicitly records delivery and closes it',async t => {
  const root = await mkdtemp(join(tmpdir(),'boteam-item-lifecycle-'))
  let stage = 'question'
  const adapter = fixtureAdapter({async run({account,bot,emit,itemTool}: ItemTask) {
    emit({type:'identity',key:account.identity,value:bot.name})
    emit({type:'session',value:'item-owner-thread'})
    if (stage === 'accept') await itemTool.call({action:'create',status:'working',title:'Verify the inventory',
      doneMeans:'All three counts match'})
    if (stage === 'deliver') {
      const ref = {itemId:'#1'}
      const note = await itemTool.call({action:'comment',...ref,text:'Recounted all three. Each count matches.'})
      await itemTool.call({action:'update',...ref,version:note.version,status:'done'})
    }
    emit({type:'text',value:stage === 'deliver' ? 'All three counts match.' : 'I have reviewed the available numbers.'})
  }})
  const ws = new Workspace({root,adapters:{codex:adapter}})
  t.after(async()=>{await ws.close();await rm(root,{recursive:true,force:true})})
  ws.db.run("INSERT INTO accounts(id,provider,identity,info) VALUES('a','codex','owner','{\"status\":\"ready\"}')")
  const owner = await ws.handle('createBot',{name:'Verifier',accountId:'a'})
  const chatId = await ws.handle('botHome',{id:owner})
  const run = async (next: string) => {
    stage = next
    await ws.handle('send',{chatId,recipients:[owner],text:next})
    while (ws.lanes.size) await Promise.all(ws.lanes.values())
    assert.deepEqual(ws.db.all("SELECT error FROM tasks WHERE status<>'done'"),[])
  }
  await run('question')
  assert.deepEqual(ws.botProfiles.items.list(owner),[])
  await run('accept')
  const [original] = ws.botProfiles.items.list(owner)
  assert.equal(original!.status,'working')
  await run('progress')
  assert.deepEqual(ws.botProfiles.items.get(owner,original!.id).activity.map(e=>e.kind),['created'])
  await run('deliver')
  const [completed] = ws.botProfiles.items.list(owner)
  assert.deepEqual([completed!.id,completed!.status],[original!.id,'done'])
  assert.deepEqual(completed!.activity.map(e=>[e.kind,e.actor]),[['created','bot'],['comment','bot'],['status','bot']])
  assert.equal(completed!.activity[1]!.taskId,completed!.activity[2]!.taskId)
})

test('native questions and owner answers share one item and preserve the source chat',async t=>{
  const root=await mkdtemp(join(tmpdir(),'boteam-item-ask-'))
  const questions = [{prompt:'Format?',options:[{label:'CSV',detail:'Portable'},{label:'PDF'}],recommended:0},
    {prompt:'Markets?',multi:true,options:[{label:'EU'},{label:'US'}]}]
  const adapter = fixtureAdapter({async run({account,bot,emit,itemTool}: ItemTask) {
    emit({type:'identity',key:account.identity,value:bot.name})
    emit({type:'session',value:'qa-ask-thread'})
    const known=await itemTool.call({action:'list'})
    if (!known.length) {
      const item=await itemTool.call({action:'create',title:'Delivery'})
      assert.ok(itemTool.definition.inputSchema.properties.questions)
      await itemTool.call({action:'update',itemId:item.id,version:item.version,status:'needs_you',questions})
    }
    emit({type:'text',value:'Acknowledged.'})
  }})
  const ws=new Workspace({root,adapters:{codex:adapter}})
  t.after(async()=>{await ws.close();await rm(root,{recursive:true,force:true})})
  ws.db.run("INSERT INTO accounts(id,provider,identity,info) VALUES('a','codex','owner','{\"status\":\"ready\"}')")
  const id=await ws.handle('createBot',{name:'Owner',accountId:'a'})
  const chatId=await ws.handle('botHome',{id})
  const finish=async()=>{while(ws.lanes.size) await Promise.all(ws.lanes.values())}
  await ws.handle('send',{chatId,recipients:[id],text:'Prepare a delivery'})
  await finish()
  const [item]=ws.botProfiles.items.list(id)
  assert.deepEqual(item!.questions,questions)
  const send=(text: string,payload: object)=>ws.handle('botItemComment',{id,itemId:item!.id,text,...payload})
  await send('Extra context',{plain:true,askId:item!.askId})
  await finish()
  assert.deepEqual(ws.botProfiles.items.get(id,item!.id).answers,[null,null])
  await send('Format? → CSV',{submission:{askId:item!.askId,replies:[{index:0,words:'CSV'}]}})
  await finish()
  assert.equal(ws.botProfiles.items.get(id,item!.id).status,'needs_you')
  const count=ws.snapshot().messages.length
  await assert.rejects(send('Late',{submission:{askId:'older-ask',replies:[{index:1,words:'Late'}]}}),/已更新/)
  assert.equal(ws.snapshot().messages.length,count)
  await send('Markets? → EU, US',{submission:{askId:item!.askId,replies:[{index:1,words:'EU, US'}]}})
  await finish()
  assert.equal(ws.botProfiles.items.get(id,item!.id).status,'working')
  assert.ok(ws.snapshot().messages.every(message=>message.chatId===chatId))
  assert.deepEqual(ws.db.all("SELECT error FROM tasks WHERE status<>'done'"),[])
})
