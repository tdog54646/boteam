import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Workspace } from '../desktop/workspace.mjs'

async function fixture(t, run) {
  const root = await mkdtemp(join(tmpdir(), 'boteam-review-'))
  const calls = []
  const adapter = { async run(scope) {
    const session = scope.threadId || crypto.randomUUID()
    scope.emit({ type: 'identity', key: scope.account.identity, value: scope.bot.name })
    scope.emit({ type: 'session', value: session })
    calls.push({scope, session})
    await run(scope, calls)
  }}
  const options = {root, adapters: {claude: adapter, codex: adapter}}
  let ws = new Workspace(options)
  t.after(async () => { await ws.close(); await rm(root, {recursive:true,force:true}) })
  const bots = {}
  for (const provider of Object.keys(options.adapters)) {
    ws.db.run('INSERT INTO accounts(id,provider,identity,info) VALUES(?,?,?,?)', provider,provider,provider,'{"status":"ready"}')
    bots[provider] = await ws.handle('createBot',{accountId:provider,name:provider})
  }
  const chatId = await ws.handle('createChat',{kind:'group',members:Object.values(bots),name:'review'})
  return {get ws(){return ws}, calls, chatId, ...bots,
    send: (id,text) => ws.handle('send',{chatId,recipients:[id],text}),
    async drain(){ while(ws.lanes.size) await Promise.all([...ws.lanes.values()]) },
    async restart(){await ws.close(); ws = new Workspace(options)},
  }
}

test('a confirmed Claude review runs once in a fresh read-only Codex session and returns its exact result to Claude', async t => {
  const f = await fixture(t, async s => {
    if (s.account.provider === 'claude' && !s.threadId) {
      const target = s.reviewDelegation?.members[0]
      assert.equal(target?.id, f.codex)
      const request = {botId:target.id,task:'check the patch'}
      const first = await s.reviewDelegation.request(request,'original-tool-use')
      assert.deepEqual(await s.reviewDelegation.request(request,'original-tool-use'),first)
      s.emit({type:'text',value:'waiting'})
    } else s.emit({type:'text', value:s.account.provider === 'codex' ? 'review finding 4242' : 'fixed'})
  })
  await f.send(f.codex, 'existing reviewer conversation')
  await f.drain()
  await f.send(f.claude,'implement original issue')
  await f.drain()
  assert.deepEqual(f.calls.map(c=>c.scope.account.provider),['codex','claude','codex','claude'])
  const [original,parent,review,resume] = f.calls
  assert.equal(review.scope.permission,'read-only')
  assert.equal(review.scope.cwd,parent.scope.cwd)
  assert.equal(review.scope.threadId,null)
  assert.equal(f.ws.db.get('SELECT threadId FROM threads WHERE chatId=? AND botId=?', f.chatId,f.codex).threadId,original.session)
  assert.equal(resume.scope.threadId,parent.session)
  assert.equal(resume.scope.cwd,parent.scope.cwd)
  assert.match(resume.scope.prompt,/review finding 4242/)
  assert.match(resume.scope.prompt,/implement original issue/)
  const dispatch = f.ws.db.get("SELECT author,botId FROM messages WHERE text='check the patch'")
  assert.deepEqual({...dispatch},{author:'bot',botId:f.claude})
})

test('stopping a waiting delegation prevents late reviewer output from reviving Claude', async t => {
  const gate = Promise.withResolvers()
  t.after(() => gate.resolve())
  const f = await fixture(t, async s => {
    if (s.reviewDelegation) {
      await s.reviewDelegation.request({botId:f.codex,task:'review'},'call')
      s.emit({type:'text',value:'waiting'})
    } else if(s.account.provider==='codex') await gate.promise
  })
  const id = await f.send(f.claude,'write then review')
  await f.ws.lanes.get(f.chatId+'/'+f.claude)
  const parent = f.ws.db.get('SELECT id FROM tasks WHERE messageId=?',id)
  try { await f.ws.handle('cancel',{taskId:parent.id}) } finally { gate.resolve() }
  await f.drain()
  assert.equal(f.calls.filter(c=>c.scope.account.provider==='claude').length,1)
})

test('a restart delivers the committed review once and never re-executes the reviewer', async t => {
  const f = await fixture(t, async s => {
    if (s.reviewDelegation) await s.reviewDelegation.request({botId:f.codex,task:'review original diff'},'one')
    s.emit({type:'text',value:s.account.provider==='codex' ? 'persistent result' : 'okay'})
  })
  // Simulate process termination at the durable boundary after the review commit.
  const advance = f.ws.reviews.advance.bind(f.ws.reviews)
  f.ws.reviews.advance = id => {
    if (f.ws.reviews.relation(id)?.reviewTaskId!==id) advance(id)
  }
  await f.send(f.claude,'origin before restart')
  await f.drain()
  assert.equal(f.calls.length,2)
  await f.restart()
  await f.drain()
  assert.match(f.calls.at(-1).scope.prompt,/persistent result/)
  assert.match(f.calls.at(-1).scope.prompt,/origin before restart/)
  assert.equal(f.calls.at(-1).scope.threadId,f.calls[0].session)
  await f.restart()
  await f.drain()
  assert.equal(f.calls.length,3)
})

test('if the writer fails after dispatch the queued review never starts', async t => {
  const f = await fixture(t, async s => {
    await s.reviewDelegation.request({botId:f.codex,task:'review'},'failed-turn')
    throw new Error('writer failed')
  })
  await f.send(f.claude,'start')
  await f.drain()
  assert.equal(f.calls.length,1)
  assert.equal(f.ws.snapshot().groupReviews[0].stopped,1)
})
