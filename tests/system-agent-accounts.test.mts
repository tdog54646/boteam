import type { Payload } from '../shared/ipc.mts'
import { fixtureAdapter } from './fixtures/agent-adapter.mts'
import { partial } from './fixtures/partial.mts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Workspace } from '../desktop/workspace.mts'

test('first launch binds the installed system CLI, concurrently and independently of managed bots', async t => {
  const root = await mkdtemp(join(tmpdir(), 'boteam-system-account-'))
  let installed = true, loggedIn = true, executable = '/fixture/claude'
  const seen: string[][] = []
  const provider = 'claude'
  const ws = new Workspace(partial({root,
    adapters:{[provider]:fixtureAdapter({ async inspectNative() { return loggedIn ? 'signed-in' : 'signed-out' },
      async run({account, emit}) {
        seen.push([account.identity,account.bin])
        emit({type:'identity',value:'本机 CLI', key:account.identity})
        emit({type:'text',value:'native reply'})
      } })},
    locate:async (_provider,_source,options) => {
      assert.equal(options?.systemDefault,true)
      return {bin:installed ? executable : null, source:root}
    }}))
  t.after(async () => { await ws.close(); await rm(root,{recursive:true,force:true}) })
  ws.db.run('INSERT INTO accounts(id,provider,identity,info) VALUES(?,?,?,?)','old',provider,'historical',
    JSON.stringify({status:'ready',managed:true,source:root,bin:'/private/claude'}))
  const oldBot = await ws.saveBot({accountId:'old',name:'保留绑定'},false)
  loggedIn = false
  await assert.rejects(ws.handle('agentLaunchAccount',{provider}), /claude auth login/)
  loggedIn = true
  const [id, again] = await Promise.all([1,2].map(() => ws.handle('agentLaunchAccount',{provider})))
  assert.equal(id,again)
  assert.equal(ws.snapshot().bots.length,1)
  const [chatId, secondChat] = await Promise.all([1,2].map(() => ws.handle('createAgentChat',{provider})))
  assert.notEqual(chatId,secondChat)
  const bot = 'agent:' + provider
  assert.equal(ws.scopeActor({chatId}).accountId,id)
  assert.deepEqual(ws.snapshot().bots.map(b => b.id),[oldBot])
  assert.deepEqual(ws.db.all('SELECT * FROM members'),[])
  assert.equal(ws.db.account(id!).identity,'native:claude')
  assert.equal(ws.bot(oldBot).accountId,'old')
  assert.equal(ws.snapshot().accounts.length,2)
  await ws.handle('send',{chatId,text:'hi',recipients:[bot]} as Payload<'send'>)
  for (let i=0; i<100 && !seen.length; i++) await new Promise(r=>setTimeout(r,15))
  assert.deepEqual(seen,[['native:claude',executable]])
  executable = '/upgraded/claude'
  ws.db.run("UPDATE accounts SET info=? WHERE id=?",JSON.stringify({status:'login',reason:'restored'}),id!)
  await ws.handle('send',{chatId,text:'second',recipients:[bot]} as Payload<'send'>)
  for (let i=0; i<100 && seen.length<2; i++) await new Promise(r=>setTimeout(r,15))
  assert.deepEqual(seen[1],['native:claude',executable])
  assert.equal(ws.db.account(id!).status,'ready')
  assert.equal(ws.db.account(id!).reason,undefined)
  installed = false
  await assert.rejects(ws.handle('createAgentChat',{provider}), /安装/)
})
