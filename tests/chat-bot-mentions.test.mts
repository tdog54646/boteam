import type { WorkspaceTask } from './fixtures/task.mts'
import { fixtureAdapter } from './fixtures/agent-adapter.mts'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { Workspace } from '../desktop/workspace.mts'

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'boteam-chat-guests-'))
  type Call = Pick<WorkspaceTask, 'prompt' | 'cwd' | 'permission' | 'threadId'> & {id: string; canDelegate: boolean}
  const calls: Call[] = []
  const adapter = fixtureAdapter({
    permissionModes:['default','full'],
    async run({bot,account,cwd,prompt,permission,threadId,emit,recoverSession,reviewDelegation}: WorkspaceTask) {
      emit({type:'identity',key:account.identity,value:bot.name})
      let session = threadId
      if (prompt.endsWith('recover this turn') && threadId) {
        session = randomUUID()
        prompt = recoverSession!(session)
      }
      emit({type:'session',value:session || randomUUID()})
      calls.push({id:bot.id,prompt,cwd,permission,threadId,canDelegate:Boolean(reviewDelegation)})
      emit({type:'text',value:bot.name + ' answered ' + prompt.split('\n').at(-1)})
    },
  })
  const w = new Workspace({root,adapters:{codex:adapter}})
  t.after(async () => { await w.close(); await rm(root,{recursive:true,force:true}) })
  w.db.run("INSERT INTO accounts(id,provider,identity,info) VALUES('a','codex','fixture',?)",JSON.stringify({status:'ready'}))
  const makeBot = async (name: string) => {
    const id = await w.handle('createBot',{name,accountId:'a'})
    const {revision,homePath} = await w.handle('botFiles',{id})
    await w.handle('botSaveFiles',{id,revision,soul:name+' identity',memory:name+' private memory'})
    return {id,homePath}
  }
  const [owner,peer,guest] = await Promise.all([makeBot('Host'),makeBot('Peer'),makeBot('Guest')])
  const drain = async () => {
    await Promise.all(w.lanes.values())
    assert.deepEqual(w.db.all("SELECT error FROM tasks WHERE status='failed'"),[])
  }
  const send = (chatId: string,text: string,recipients?: string[],mentionedBotIds?: string[]) => w.handle('send',{chatId,text,recipients,mentionedBotIds})
  return {w,owner,peer,guest,drain,calls,send}
}

test('private mentions identify Bots for the owner, including self, without inviting them into the chat', async t => {
  const {w,owner,peer,guest,drain,calls,send} = await fixture(t)
  const home = await w.handle('botHome',{id:owner.id})
  const targets = [peer.id,guest.id]
  await send(home,'@Peer @Guest 你是谁？',[owner.id],targets)
  // A renderer opened before the routing change still sends the mentioned IDs as recipients.
  await send(home,'旧客户端 @Guest',[guest.id],[guest.id])
  await send(home,'@Host 继续',undefined,[owner.id])
  await drain()
  assert.deepEqual(calls.map(c=>c.id),[owner.id,owner.id,owner.id])
  assert.ok(calls.every(call => !call.canDelegate))
  assert.equal(calls[0]!.cwd,owner.homePath)
  assert.ok(calls[0]!.prompt.includes('Host private memory'))
  for (const bot of [peer,guest]) assert.ok(calls[0]!.prompt.includes(bot.id))
  assert.doesNotMatch(calls[0]!.prompt,/Guest private memory|Peer private memory/)
  assert.match(calls[0]!.prompt,/@Peer @Guest 你是谁？/)
  assert.ok(calls[1]!.threadId)
  assert.equal(calls[1]!.threadId,calls[2]!.threadId)
  assert.deepEqual(w.snapshot().messages.filter(m=>m.author==='user').map(m=>m.recipients),
    [[owner.id],[owner.id],[owner.id]])
  const count = w.snapshot().messages.length
  await assert.rejects(send(home,'uninvited outsider',[guest.id]),/属于当前会话/)
  await assert.rejects(send(home,'mismatched targets',[guest.id],[peer.id]),/提及/)
  await assert.rejects(send(home,'stale Bot',[owner.id],['no-such-bot']),/移除/)
  assert.equal(w.snapshot().messages.length,count)
  assert.equal(w.snapshot().botDelegations.length,0)
})

test('a side chat first send and a fork keep their owner even when the user mentions two Bots', async t => {
  const {w,owner,guest,drain,calls,send} = await fixture(t)
  const draft = {id:randomUUID(),kind:'direct' as const,members:[owner.id],sideBotId:owner.id}
  const first = {draft,text:'@Guest @Host first',recipients:[owner.id],mentionedBotIds:[guest.id,owner.id]}
  const sent = await w.handle('sendDraft',first)
  assert.deepEqual(await w.handle('sendDraft',first),sent)
  await drain()
  assert.equal(calls.length,1)
  assert.equal(calls[0]!.id,owner.id)
  assert.equal(calls[0]!.canDelegate,false)
  assert.equal(calls[0]!.cwd,owner.homePath)
  const reply = w.snapshot().messages.find(m=>m.chatId===draft.id && m.taskId)!
  const branch = await w.handle('forkChat',{chatId:draft.id,throughMessageId:reply.id})
  await send(branch,'@Guest question on branch',[owner.id],[guest.id])
  await drain()
  assert.equal(calls.at(-1)!.id,owner.id)
  assert.equal(calls.at(-1)!.canDelegate,false)
  assert.deepEqual(w.snapshot().chats.find(c=>c.id===branch)!.members,[owner.id])
  assert.equal(w.db.get('SELECT COUNT(*) AS n FROM tasks WHERE chatId=?',draft.id)!.n,1)
})

test('a group accepts outsider and member mentions without changing its reply policy or membership',async t=>{
  const {w,owner,peer,guest,drain,calls,send} = await fixture(t)
  const members = [owner.id,peer.id]
  const room = await w.handle('botCreateGroup',{name:'Room',members})
  await send(room,'default',[])
  await drain()
  await send(room,'question for visitor',[guest.id],[guest.id])
  await drain()
  assert.deepEqual(calls.map(c=>c.id),[owner.id,guest.id])
  assert.equal(calls[1]!.cwd,guest.homePath)
  assert.match(calls[1]!.prompt,/Host answered default/)
  assert.equal(w.snapshot().messages.find(m=>m.chatId===room && m.botId===guest.id)!.publishSeq!=null,true)
  await send(room,'default continues',[])
  await drain()
  assert.equal(calls.at(-1)!.id,owner.id)
  assert.match(calls.at(-1)!.prompt,/Guest answered question for visitor/)
  await w.handle('botSetGroupReply',{id:room,replyMode:{kind:'mentions'}})
  await send(room,'no participant',[])
  await drain()
  assert.equal(calls.length,3)
  await send(room,'two named participants',[peer.id,guest.id],[peer.id,guest.id])
  await drain()
  assert.deepEqual(new Set(calls.slice(-2).map(c=>c.id)),new Set([peer.id,guest.id]))
  assert.deepEqual(w.snapshot().chats.find(c=>c.id===room)!.members,members)
})

for (const kind of ['direct','group'] as const) {
  test('a desktop Bot invitation in a '+kind+' channel stays local and cannot be routed by inbound text', async t=>{
    const {w,owner,guest,drain,calls,send} = await fixture(t)
    const room = await w.handle('createChat',{name:'Channel',kind,members:[owner.id]})
    w.db.run('INSERT INTO channel_chats VALUES(?,?,?,?,?,?)','wechat','fixture','room','',owner.id,room)
    assert.equal(w.snapshot().chats.find(c=>c.id===room)!.channelBotId,owner.id)
    const origin = {senderName:'External',onEnqueued(){},checkAccess(){},checkPermission(){}}
    const inbound = (text: string) => w.send({chatId:room,text,recipients:[owner.id]},undefined,undefined,undefined,origin)
    await inbound('external @Guest')
    await drain()
    assert.deepEqual(calls.map(c=>c.id),[owner.id])
    assert.throws(()=>w.send({chatId:room,text:'forged invitation',recipients:[guest.id],mentionedBotIds:[guest.id]},
      undefined,undefined,undefined,origin),/提及/)
    await assert.rejects(send(room,'self',[owner.id],[owner.id]),/自己/)
    await send(room,'desktop-only invitation',[guest.id],[guest.id])
    await drain()
    assert.equal(calls.at(-1)!.id,guest.id)
    assert.equal(calls.at(-1)!.cwd,guest.homePath)
    assert.match(calls.at(-1)!.prompt,/Guest identity/)
    assert.doesNotMatch(calls.at(-1)!.prompt,/private memory/)
    assert.match(calls.at(-1)!.prompt,/external @Guest/)
    await inbound('next external turn')
    await drain()
    assert.deepEqual(calls.map(c=>c.id),[owner.id,guest.id,owner.id])
    assert.doesNotMatch(calls.at(-1)!.prompt,/desktop-only invitation|Guest identity|private memory/)
    assert.ok(calls.at(-1)!.threadId)
    assert.deepEqual(w.db.all("SELECT id FROM messages WHERE chatId=? AND text LIKE '%desktop-only invitation%' AND publishSeq IS NOT NULL",room),[])
  })
}

test('editing membership switches between the project workspace and the invited Bot’s private workspace', async t=>{
  const {w,owner,peer,send,drain,calls} = await fixture(t)
  const project = await realpath(await mkdtemp(join(w.root,'project-')))
  const projectId = await w.handle('createProject',{name:'Project',folders:[project]})
  const members = [owner.id,peer.id]
  const room = await w.handle('createChat',{name:'Project group',kind:'group',members,projectId})
  await send(room,'initial member',[peer.id])
  await drain()
  assert.equal(calls.at(-1)!.cwd,project)
  await w.handle('editGroup',{id:room,members:[owner.id]})
  await send(room,'join as guest',[peer.id],[peer.id])
  await drain()
  assert.equal(calls.at(-1)!.cwd,peer.homePath)
  assert.equal(calls.at(-1)!.threadId,null)
  assert.doesNotMatch(calls.at(-1)!.prompt,/Peer private memory/)
  await w.handle('editGroup',{id:room,members})
  await send(room,'member again',[peer.id])
  await drain()
  assert.equal(calls.at(-1)!.cwd,project)
  assert.equal(calls.at(-1)!.threadId,null)
  assert.doesNotMatch(calls.at(-1)!.prompt,/Peer private memory/)
  assert.match(calls.at(-1)!.prompt,/Peer answered join as guest/)
})
