import type { Payload } from '../shared/ipc.mts'
import { partial } from './fixtures/partial.mts'
import type { WorkspaceTask } from './fixtures/task.mts'
import { fixtureAdapter } from './fixtures/agent-adapter.mts'
import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdtemp,rm,readFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setTimeout as sleep} from 'node:timers/promises'
import {Workspace} from '../desktop/workspace.mts'
import {peerMemberKey} from '../shared/bot-peer-member.mts'
import {mentionAudience} from '../src/conversationActors.ts'

const safeStorage={isEncryptionAvailable:()=>true,encryptString:(text: string)=>Buffer.from(text),decryptString:(bytes: Uint8Array)=>bytes.toString()}
async function until(check: () => unknown) {
  for (let n=0;n<300;n++) {if (check()) return; await sleep(20)}
  assert.ok(check(),'timed out waiting for group delivery')
}
test('paired member only answers its group audience, receives quoted history and posts once after a lost acknowledgement and sender restart',async t=>{
  const root=await mkdtemp(join(tmpdir(),'boteam-room-'))
  let calls=0,received
  const allowed=Promise.withResolvers<void>()
  const adapter=fixtureAdapter({answerPeerQuestion:async scope=>{
    calls++;received=scope
    await allowed.promise
    return 'The remote answer.'
  },run:async (scope: WorkspaceTask)=>{
    scope.emit({type:'identity',key:scope.account.identity,value:scope.bot.name})
    scope.emit({type:'session',value:scope.threadId || randomUUID()})
    scope.emit({type:'text',value:'A local answer.'})
  }})
  const make=(name: string)=>{
    const ws=new Workspace(partial({root:join(root,name),safeStorage,adapters:{codex:adapter}}))
    ws.accounts.locateSystem=async()=>partial({bin:process.execPath})
    ws.db.run("INSERT OR IGNORE INTO accounts(id,provider,identity,info) VALUES('test','codex','local','{\"status\":\"ready\"}')")
    return ws
  }
  let source=make('source')
  const remote=make('remote')
  t.after(async()=>{allowed.resolve();await Promise.all([source.close(),remote.close()]);await rm(root,{recursive:true,force:true})})
  const localId=await source.handle('createBot',{name:'Local',accountId:'test'})
  const botId=await remote.handle('createBot',{name:'Remote',accountId:'test'})
  const {link}=await remote.peers.offer({address:'127.0.0.1'})
  const {id:hostId}=await source.peers.pair({name:'Other computer',link})
  const member={hostId,botId},key=peerMemberKey(member)
  const create={name:'Room',members:[localId],remoteBots:[member],replyMode:{kind:'mentions'}}
  await assert.rejects(source.handle('botCreateGroup',{...create,replyMode:{kind:'bot',botId:key}}))
  const chatId=await source.handle('botCreateGroup',create as Payload<'botCreateGroup'>)
  const room=source.snapshot().chats.find(c=>c.id===chatId)
  assert.deepEqual(mentionAudience(room!,partial(source.snapshot())).groupMembers.map(b=>b.id),[localId,key])
  await source.handle('send',{chatId,recipients:[],text:'Visible earlier note /Users/example/hidden/attachment.txt'} as Payload<'send'>)
  assert.equal(calls,0)
  // A transient roster error proves we have not posted the question yet.
  source.peers.roster=async()=>{throw new Error('connection reset before admission')}
  const png='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGOYkNABAAL8AXmZYPM0AAAAAElFTkSuQmCC'
  const crop=await source.handle('stageAnnotationImage',{scope:chatId,dataUrl:png} as Payload<'stageAnnotationImage'>)
  const [ordinaryFile]=await source.attachments.add(chatId,[{name:'private-notes.txt',text:'Local attachment only'}])
  const annotation={id:'selection',source:'report.pdf',text:'',locator:'第 2 页',comment:'Focus here',imageId:crop.id,region:{x:0.2,y:0.3,width:0.1,height:0.1}}
  const messageId=await source.handle('send',{chatId,recipients:[key],mentionedBotIds:[key],text:'@Remote answer in the group',
    attachmentIds:[ordinaryFile!.id],annotations:[annotation]} as Payload<'send'>)
  await until(()=>source.db.get("SELECT 1 FROM bot_peer_group_asks WHERE state='sending' AND attempts=1"))
  assert.equal(calls,0)
  await source.close()
  source=make('source')
  const original=source.peers.ask.bind(source.peers)
  source.peers.ask=async p=>{
    await Promise.all([original(p),original(p)])
    throw new Error('reply to admission lost')
  }
  source.db.run('UPDATE bot_peer_group_asks SET nextAt=0')
  source.peerGroups.wake()
  // On restart the sender first checks the mailbox; a reliable V2 missing receipt
  // can be resubmitted with byte-identical crops and the original request id.
  await until(()=>source.db.get("SELECT 1 FROM bot_peer_group_asks WHERE state='sending' AND attempts=2"))
  source.db.run('UPDATE bot_peer_group_asks SET nextAt=0')
  source.peerGroups.wake()
  await until(()=>calls===1 && source.db.get("SELECT 1 FROM bot_peer_group_asks WHERE state='unknown'"))
  assert.equal(source.snapshot().tasks.filter(task=>task.messageId===messageId).length,0)
  assert.deepEqual(received!.images,[{type:'image',mimeType:'image/png',data:png.split(',')[1]}])
  assert.match(received!.transcript,/Focus here/)
  assert.match(received!.transcript,/1 个附件未传至远端/)
  assert.doesNotMatch(received!.transcript,/private-notes|Local attachment only|attachments\//)
  const accepted=remote.snapshot().messages.find(message=>message.text.includes('Focus here'))!
  assert.equal(accepted.attachments.length,1)
  const saved=accepted.attachments[0]!
  assert.equal((await readFile(join(remote.attachments.dir,saved.id,saved.name))).toString('base64'),png.split(',')[1])
  assert.match(received!.transcript,/Visible earlier note/)
  assert.doesNotMatch(received!.transcript,/Users\/example/)
  assert.doesNotMatch(received!.transcript,/SOUL\.md|MEMORY\.md/)
  assert.equal(remote.snapshot().chats.filter(c=>c.sideBotId===botId).length,1)
  assert.equal(remote.snapshot().tasks.filter(t=>t.botId===botId).length,1)
  const request=source.db.get('SELECT * FROM bot_peer_group_asks WHERE messageId=?',messageId) as Record<string, string> & Parameters<typeof original>[0] & {question:string}
  const replay={hostId,botId,requestId:request.requestId,groupName:request.groupName,roomId:chatId,
    text:request.question,context:request.context,images:[png]}
  assert.deepEqual(await original(replay),{state:'accepted'})
  await assert.rejects(original({...replay,images:[png,png]}),/标识/)
  const roster=source.peers.roster.bind(source.peers)
  source.peers.roster=async()=>partial({bots:[]})
  await assert.rejects(original(replay),/更新配对电脑/)
  source.peers.roster=roster
  await assert.rejects(original({...request,text:'changed',context:request.context}),/标识/)
  await source.close()
  source=make('source')
  source.db.run('UPDATE bot_peer_group_asks SET nextAt=0')
  source.peerGroups.wake()
  allowed.resolve()
  await until(()=>source.db.get("SELECT 1 FROM bot_peer_group_asks WHERE state='done'"))
  const snapshot=source.snapshot()
  assert.equal(snapshot.messages.find(m=>m.id===messageId)!.peerAsks![0]!.state,'done')
  const result=snapshot.messages.filter(m=>m.replyToMessageId===messageId)
  assert.equal(result.length,1)
  assert.equal(result[0]!.botId,key)
  assert.equal(result[0]!.text,'The remote answer.')
  assert.equal(calls,1)
  assert.equal(remote.snapshot().messages.find(m=>m.author==='bot' && m.botId===botId)!.text,result[0]!.text)
  const sideId=remote.snapshot().chats.find(c=>c.sideBotId===botId)!.id
  await remote.handle('send',{chatId:sideId,recipients:[botId],text:'private owner feedback never sent to room'})
  while(remote.lanes.size) await Promise.all(remote.lanes.values())
  await source.handle('editGroup',{id:chatId,members:[localId],remoteBots:[member],replyMode:{kind:'all'},name:'Renamed room'} as Payload<'editGroup'>)
  const second=await source.handle('send',{chatId,recipients:[],text:'Can you clarify the last answer?'} as Payload<'send'>)
  await until(()=>source.snapshot().messages.find(m=>m.id===second)?.peerAsks?.[0]!.state==='done')
  assert.equal(calls,2)
  assert.equal(source.snapshot().tasks.filter(task=>task.messageId===messageId).length,0)
  assert.deepEqual(received!.images,[])
  assert.match(received!.transcript,/The remote answer/)
  assert.doesNotMatch(received!.transcript,/private owner feedback/)
  assert.equal(remote.snapshot().chats.filter(c=>c.sideBotId===botId).length,1)
  while(source.lanes.size) await Promise.all(source.lanes.values())
  await source.handle('editGroup',{id:chatId,members:[localId],remoteBots:[],replyMode:{kind:'mentions'}} as Payload<'editGroup'>)
  await assert.rejects(source.handle('send',{chatId,recipients:[key],text:'Not a member'} as Payload<'send'>),/不是本群成员/)
})
