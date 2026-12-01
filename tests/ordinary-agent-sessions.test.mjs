import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir, homedir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Workspace } from '../desktop/workspace.mjs'
import { localAgentAdapters } from '../desktop/adapters/local-agents.mjs'
import { applyWorkspaceRestore, exportWorkspaceBackup, stageWorkspaceRestore } from '../desktop/settings-data.mjs'
import { chatText, requireChat } from '../desktop/chat-transfer.mjs'

async function temp(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(),'boteam-ordinary-')))
  t.after(() => rm(root,{recursive:true,force:true}))
  return root
}

// Real ACP pipes and the production adapter. This fixture never contacts a model.
async function executable(root) {
  const path = join(root,'opencode.cjs')
  await writeFile(path,`#!/usr/bin/env node
const fs = require('node:fs'), path = require('node:path'), readline = require('node:readline')
const session = 'fixture-' + process.pid
const send = frame => console.log(JSON.stringify({jsonrpc:'2.0',...frame}))
let pending
readline.createInterface({input:process.stdin}).on('line', line => {
  const m = JSON.parse(line)
  const reply = result => send({id:m.id,result})
  const finish = id => {
    send({method:'session/update',params:{sessionId:session,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'fixture reply'}}}})
    send({id,result:{stopReason:'end_turn'}})
  }
  switch (m.method) {
    case 'initialize': return reply({protocolVersion:1,agentCapabilities:{}})
    case 'session/new': return reply({sessionId:session})
    case 'session/prompt': {
      const prompt = m.params.prompt[0].text
      fs.appendFileSync(path.join(__dirname,'prompts'),JSON.stringify({session,prompt,cwd:process.cwd()})+'\\n')
      if (prompt.endsWith('wait for approval')) {
        pending = m.id
        return send({id:'ask',method:'session/request_permission',params:{sessionId:session,
          toolCall:{title:'fixture edit'},options:[{kind:'allow_once',optionId:'yes'},{kind:'reject_once',optionId:'no'}]}})
      }
      return finish(m.id)
    }
    default: if (m.id==='ask') { fs.writeFileSync(path.join(__dirname,'decision'),m.result.outcome.optionId); return finish(pending) }
  }
})`,{mode:0o700})
  return path
}

test('an ordinary draft streams through the installed ACP CLI, resumes, branches, and restores without a Bot', async t => {
  const root = await temp(t), bin = await executable(root)
  const options = {root:join(root,'source'),adapters:localAgentAdapters,locate:async () => ({bin,source:homedir()})}
  let app = new Workspace(options)
  t.after(async () => { if (!app.closed) await app.close() })
  const provider = 'opencode', actor = 'agent:opencode'
  await app.handle('setAgentSettings',{permission:'ask'})
  const accountId = await app.handle('agentLaunchAccount',{provider})
  const draft = {id:randomUUID(),kind:'agent',provider,accountId,members:[]}
  const chatId = draft.id
  await assert.rejects(app.handle('sendDraft',{draft:{...draft,accountId:'foreign-account'},text:'wrong binding'}),/本机默认账号/)
  await assert.rejects(app.handle('sendDraft',{draft,text:'wrong target',recipients:['agent:codex']}),/属于当前会话/)
  assert.equal(app.snapshot().chats.length,0)
  const first = {draft,text:'wait for approval',settings:{[actor]:{permission:'ask'}}}
  const results = await Promise.all([app.handle('sendDraft',first),app.handle('sendDraft',first)])
  assert.deepEqual(results,[{chatId,messageId:chatId},{chatId,messageId:chatId}])
  let task
  for (let i=0;i<300;i++) {
    task = app.snapshot().tasks.at(-1)
    if (task?.status === 'approval') break
    if (task?.status === 'failed') assert.fail(task.error)
    await delay(15)
  }
  assert.equal(task.status,'approval')
  await app.handle('approve',{taskId:task.id,approvalId:task.approval.id,allow:true})
  await Promise.all(app.lanes.values())
  assert.equal(await readFile(join(root,'decision'),'utf8'),'yes')
  const send = async (id,text) => {
    await app.handle('send',{chatId:id,text})
    await Promise.all(app.lanes.values())
    const task = app.snapshot().tasks.at(-1)
    assert.equal(task.status,'done',task.error)
  }
  await send(chatId,'second marker')
  const prompts = async () => (await readFile(join(root,'prompts'),'utf8')).trim().split('\n').map(JSON.parse)
  let log = await prompts()
  assert.equal(log.length,2)
  assert.equal(log[1].session,log[0].session)
  assert.equal(log[1].prompt,'second marker')
  const chat = app.snapshot().chats[0]
  assert.deepEqual([chat.kind,chat.provider,chat.accountId,chat.actorId,chat.members],['agent',provider,accountId,actor,[]])
  assert.equal(app.snapshot().bots.length,0)
  assert.equal(app.snapshot().messages.at(-1).text,'fixture reply')
  assert.match(chatText(app.db,requireChat(app.db,chatId),'text'),/## OpenCode/)
  assert.deepEqual(app.db.all('SELECT * FROM members'),[])
  assert.ok((await app.handle('panelFiles',{chatId,botId:actor})).root)
  await assert.rejects(app.handle('panelFiles',{chatId,botId:'agent:codex'}),/属于当前会话/)

  await app.close()
  app = new Workspace(options)
  await send(chatId,'after restart')
  log = await prompts()
  assert.notEqual(log[2].session,log[1].session)
  assert.match(log[2].prompt,/second marker/)
  assert.match(log[2].prompt,/fixture reply/)
  const through = app.snapshot().messages.find(m => m.author === 'bot').id
  const fork = await app.handle('forkChat',{chatId,throughMessageId:through})
  await send(fork,'branch marker')
  log = await prompts()
  assert.match(log.at(-1).prompt,/wait for approval/)
  assert.doesNotMatch(log.at(-1).prompt,/second marker/)
  assert.deepEqual(app.snapshot().chats.find(c=>c.id === fork).members,[])
  await app.handle('deleteChat',{chatId:fork})
  const backup = join(root,'conversation.boteam')
  await exportWorkspaceBackup(options.root,backup)
  await app.close()
  const restored = {...options,root:join(root,'destination')}
  app = new Workspace(restored)
  await app.close()
  await stageWorkspaceRestore(restored.root,backup)
  await applyWorkspaceRestore(restored.root)
  app = new Workspace(restored)
  assert.equal(app.snapshot().chats[0].actorId,actor)
  assert.equal(app.snapshot().nativeThreads.length,0)
  assert.equal(app.snapshot().composerSettings[0].permission,'ask')
  await send(chatId,'first on another host')
  assert.match((await prompts()).at(-1).prompt,/after restart/)
  assert.equal(app.snapshot().bots.length,0)
  const restoredAccountId = app.snapshot().chats[0].accountId
  await app.handle('removeAccount',{id:restoredAccountId})
  assert.equal(app.snapshot().chats[0].accountId,null)
  await send(chatId,'rediscover my system account')
  assert.equal(app.snapshot().chats[0].accountId,restoredAccountId)
  assert.deepEqual(app.db.all('PRAGMA foreign_key_check'),[])
})

test('migration classifies only standalone provider terminals as ordinary sessions',async t => {
  const root = await temp(t)
  let app = new Workspace({root,adapters:localAgentAdapters})
  app.db.run("INSERT INTO accounts(id,provider,identity,info) VALUES('a','opencode','native:opencode','{}')")
  app.db.run("INSERT INTO bots(id,accountId,name,cwd) VALUES('b','a','explicit Bot','')")
  app.db.run("INSERT INTO chats VALUES('historical','direct','explicit Bot','date'),('cli','direct','OpenCode','date')")
  app.db.run("INSERT INTO members VALUES('historical','b')")
  app.db.run("INSERT INTO agent_terminal_chats VALUES('historical','ask',NULL),('cli','ask','opencode')")
  await app.close()
  app = new Workspace({root,adapters:localAgentAdapters})
  try {
    const chats = app.snapshot().chats
    assert.deepEqual(chats.filter(c=>c.kind==='agent').map(c=>c.id),['cli'])
    assert.deepEqual(chats.find(c=>c.id==='historical').members,['b'])
    assert.equal(chats.find(c=>c.id==='cli').openMode,'terminal')
  } finally { await app.close() }
})

test('a pre-provider terminal schema upgrades twice without changing managed Bot history',async t => {
  const root = await temp(t)
  const legacy = new DatabaseSync(join(root,'workspace.sqlite3'))
  legacy.exec(`CREATE TABLE chats(id TEXT PRIMARY KEY,kind TEXT NOT NULL,name TEXT NOT NULL,updatedAt TEXT NOT NULL);
    CREATE TABLE agent_terminal_chats(chatId TEXT PRIMARY KEY REFERENCES chats(id),permission TEXT NOT NULL);
    INSERT INTO chats VALUES('managed','direct','Historical terminal','date');
    INSERT INTO agent_terminal_chats VALUES('managed','ask');`)
  legacy.close()
  for (let i=0;i<2;i++) {
    const app = new Workspace({root,adapters:localAgentAdapters})
    try {
      const chat = app.snapshot().chats[0]
      assert.equal(chat.kind,'direct')
      assert.equal(chat.openMode,'terminal')
      assert.equal(chat.provider,undefined)
      assert.equal(app.db.get('SELECT permission,localProvider FROM agent_terminal_chats').localProvider,null)
      assert.deepEqual(app.db.all('PRAGMA foreign_key_check'),[])
    } finally { await app.close() }
  }
})

test('provider terminal handles are shared only inside their chat and are closed by project archival',async t => {
  const base = await temp(t),bin = join(base,'aider')
  await writeFile(bin,'#!/bin/sh\nread reply\n',{mode:0o700})
  const app = new Workspace({root:join(base,'app'),adapters:localAgentAdapters,locate:async()=>({bin,source:homedir()})})
  try {
    const projectId = await app.handle('createProject',{name:'Fixture',folders:[base]})
    const one = await app.handle('createLocalAgentTerminal',{provider:'aider',projectId})
    const two = await app.handle('createLocalAgentTerminal',{provider:'aider'})
    const first = await app.handle('panelAgentStart',{chatId:one})
    assert.equal((await app.handle('panelAgentStart',{chatId:one,botId:'agent:aider'})).id,first.id)
    const other = await app.handle('panelAgentStart',{chatId:two})
    await assert.rejects(app.handle('panelTerminalRead',{chatId:two,id:first.id}),/关闭/)
    await assert.rejects(app.handle('panelTerminalRead',{chatId:one,id:first.id,botId:'agent:codex'}),/不属于/)
    await app.handle('archiveProjectChats',{projectId})
    await assert.rejects(app.handle('panelTerminalRead',{chatId:one,id:first.id}),/关闭/)
    await assert.rejects(app.handle('panelAgentStart',{chatId:one}),/可用/)
    assert.equal((await app.handle('panelTerminalRead',{chatId:two,id:other.id})).exited,false)
  } finally { await app.close() }
})
