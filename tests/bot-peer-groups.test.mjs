import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setTimeout as sleep} from 'node:timers/promises'
import {Workspace} from '../desktop/workspace.mjs'
import {peerMemberKey} from '../shared/bot-peer-member.mjs'
import {mentionAudience} from '../src/conversationActors.js'

const safeStorage={isEncryptionAvailable:()=>true,encryptString:text=>Buffer.from(text),decryptString:bytes=>bytes.toString()}
async function until(check) {
  for (let n=0;n<300;n++) {if (check()) return; await sleep(20)}
  assert.ok(check(),'timed out waiting for group delivery')
}
test('paired member only answers its group audience, receives quoted history and posts once after a lost acknowledgement and sender restart',async t=>{
  const root=await mkdtemp(join(tmpdir(),'boteam-room-'))
  let calls=0,received
  const allowed=Promise.withResolvers()
  const adapter={answerPeerQuestion:async scope=>{
    calls++;received=scope
    await allowed.promise
    return 'The remote answer.'
  },run:async scope=>{
    scope.emit({type:'identity',key:scope.account.identity,value:scope.bot.name})
    scope.emit({type:'session',value:scope.threadId || randomUUID()})
    scope.emit({type:'text',value:'A local answer.'})
  }}
  const make=name=>{
    const ws=new Workspace({root:join(root,name),safeStorage,adapters:{codex:adapter}})
    ws.accounts.locateSystem=async()=>({bin:process.execPath})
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
  const chatId=await source.handle('botCreateGroup',create)
  const room=source.snapshot().chats.find(c=>c.id===chatId)
  assert.deepEqual(mentionAudience(room,source.snapshot()).groupMembers.map(b=>b.id),[localId,key])
  await source.handle('send',{chatId,recipients:[],text:'Visible earlier note /Users/example/hidden/attachment.txt'})
  assert.equal(calls,0)
  const original=source.peers.ask.bind(source.peers)
  source.peers.ask=async p=>{await original(p);throw new Error('reply to admission lost')}
  const messageId=await source.handle('send',{chatId,recipients:[key],mentionedBotIds:[key],text:'@Remote answer in the group'})
  await until(()=>calls===1 && source.db.get("SELECT 1 FROM bot_peer_group_asks WHERE state='unknown'"))
  assert.match(received.transcript,/Visible earlier note/)
  assert.doesNotMatch(received.transcript,/Users\/example/)
  assert.doesNotMatch(received.transcript,/SOUL\.md|MEMORY\.md/)
  assert.equal(remote.snapshot().chats.filter(c=>c.sideBotId===botId).length,1)
  assert.equal(remote.snapshot().tasks.filter(t=>t.botId===botId).length,1)
  const request=source.db.get('SELECT * FROM bot_peer_group_asks WHERE messageId=?',messageId)
  await assert.rejects(original({...request,text:'changed',context:request.context}),/标识/)
  await source.close()
  source=make('source')
  allowed.resolve()
  await until(()=>source.db.get("SELECT 1 FROM bot_peer_group_asks WHERE state='done'"))
  const snapshot=source.snapshot()
  assert.equal(snapshot.messages.find(m=>m.id===messageId).peerAsks[0].state,'done')
  const result=snapshot.messages.filter(m=>m.replyToMessageId===messageId)
  assert.equal(result.length,1)
  assert.equal(result[0].botId,key)
  assert.equal(result[0].text,'The remote answer.')
  assert.equal(calls,1)
  assert.equal(remote.snapshot().messages.find(m=>m.author==='bot' && m.botId===botId).text,result[0].text)
  const sideId=remote.snapshot().chats.find(c=>c.sideBotId===botId).id
  await remote.handle('send',{chatId:sideId,recipients:[botId],text:'private owner feedback never sent to room'})
  while(remote.lanes.size) await Promise.all(remote.lanes.values())
  await source.handle('editGroup',{id:chatId,members:[localId],remoteBots:[member],replyMode:{kind:'all'},name:'Renamed room'})
  const second=await source.handle('send',{chatId,recipients:[],text:'Can you clarify the last answer?'})
  await until(()=>source.snapshot().messages.find(m=>m.id===second)?.peerAsks?.[0].state==='done')
  assert.equal(calls,2)
  assert.match(received.transcript,/The remote answer/)
  assert.doesNotMatch(received.transcript,/private owner feedback/)
  assert.equal(remote.snapshot().chats.filter(c=>c.sideBotId===botId).length,1)
  while(source.lanes.size) await Promise.all(source.lanes.values())
  await source.handle('editGroup',{id:chatId,members:[localId],remoteBots:[],replyMode:{kind:'mentions'}})
  await assert.rejects(source.handle('send',{chatId,recipients:[key],text:'Not a member'}),/不是本群成员/)
})
