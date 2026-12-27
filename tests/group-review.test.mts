import type { Assignment } from '../desktop/adapters/types.mts'
import type { WorkspaceTask } from './fixtures/task.mts'
import { fixtureAdapter } from './fixtures/agent-adapter.mts'
import { partial } from './fixtures/partial.mts'
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Workspace } from '../desktop/workspace.mts'

function restoreLegacyGroupReadSchema(ws: Workspace) {
  ws.db.db.exec(`DROP TRIGGER clear_group_assignment_unread;
    ALTER TABLE group_review_children DROP COLUMN unread`)
}

type Provider = 'claude' | 'codex' | 'antigravity'
type Call = {scope: WorkspaceTask; session: string}

function requestReview(scope: WorkspaceTask, assignment: Assignment, callId: string) {
  assert.ok(scope.reviewDelegation?.request)
  return scope.reviewDelegation.request(assignment, callId)
}

async function fixture<P extends Provider = 'claude' | 'codex'>(t: TestContext,
  run: (scope: WorkspaceTask, calls: Call[]) => void | Promise<void>, providers?: readonly P[]) {
  const root = await mkdtemp(join(tmpdir(), 'boteam-review-'))
  const calls: Call[] = []
  const adapter = fixtureAdapter({ async run(scope: WorkspaceTask) {
    const session = scope.threadId || crypto.randomUUID()
    scope.emit({ type: 'identity', key: scope.account.identity, value: scope.bot.name })
    scope.emit({ type: 'session', value: session })
    calls.push({scope, session})
    await run(scope, calls)
  }})
  const options = {root, adapters:Object.fromEntries((providers ?? ['claude', 'codex']).map(provider =>
    [provider,{...adapter,permissionModes:['default',provider==='codex' ? 'read-only' : 'plan']}]))}
  let ws = new Workspace(options)
  t.after(async () => { await ws.close(); await rm(root, {recursive:true,force:true}) })
  const bots: Record<string, string> = {}
  for (const provider of Object.keys(options.adapters)) {
    ws.db.run('INSERT INTO accounts(id,provider,identity,info) VALUES(?,?,?,?)', provider,provider,provider,'{"status":"ready"}')
    bots[provider] = await ws.handle('createBot',{accountId:provider,name:provider})
  }
  const chatId = await ws.handle('createChat',{kind:'group',members:Object.values(bots),name:'review'})
  return {get ws(){return ws}, calls, chatId, ...bots as Record<P, string>,
    send: (id: string,text: string) => ws.handle('send',{chatId,recipients:[id],text}),
    async drain(){ while(ws.lanes.size) await Promise.all([...ws.lanes.values()]) },
    async restart(){await ws.close(); ws = new Workspace(options)},
  }
}

test('a confirmed Claude review runs once in a fresh read-only Codex session and returns its exact result to Claude', async t => {
  const f = await fixture(t, async (s): Promise<void> => {
    if (s.account.provider === 'claude' && !s.threadId) {
      const target = s.reviewDelegation?.members?.[0]
      assert.ok(target)
      assert.equal(target.id, f.codex)
      const request = {botId:target.id,task:'check the patch'}
      const first = await requestReview(s,request,'original-tool-use')
      assert.deepEqual(await requestReview(s,request,'original-tool-use'),first)
      s.emit({type:'text',value:'waiting'})
    } else {
      if (s.account.provider === 'codex' && s.prompt.includes('check the patch')) {
        s.emit({type:'text',value:'Reviewer is preparing to read the patch.',phase:'commentary',itemId:'progress'})
        s.emit({type:'tool',value:'Read patch',kind:'command'})
      }
      s.emit({type:'text', value:s.account.provider === 'codex' ? 'review finding 4242' : 'fixed',phase:'final_answer',itemId:'answer'})
    }
  })
  await f.send(f.codex, 'existing reviewer conversation')
  await f.drain()
  await f.send(f.claude,'implement original issue')
  await f.drain()
  assert.deepEqual(f.calls.map(c=>c.scope.account.provider),['codex','claude','codex','claude'])
  const [original,parent,review,resume] = f.calls
  assert.ok(original && parent && review && resume)
  assert.equal(review.scope.permission,'read-only')
  assert.equal(review.scope.cwd,parent.scope.cwd)
  assert.equal(review.scope.threadId,null)
  assert.equal(f.ws.db.get('SELECT threadId FROM threads WHERE chatId=? AND botId=?', f.chatId,f.codex)!.threadId,original.session)
  assert.equal(resume.scope.threadId,parent.session)
  assert.equal(resume.scope.cwd,parent.scope.cwd)
  assert.match(resume.scope.prompt,/review finding 4242/)
  assert.doesNotMatch(resume.scope.prompt,/preparing to read/)
  assert.match(resume.scope.prompt,/implement original issue/)
  const dispatch = f.ws.db.get("SELECT author,botId FROM messages WHERE text='check the patch'")
  assert.deepEqual({...dispatch},{author:'bot',botId:f.claude})
})

test('a completed reviewer with only pre-tool text returns no report or quoted scratch', async t => {
  const f = await fixture(t, async s => {
    if (s.reviewDelegation && !s.threadId) {
      await s.reviewDelegation.request!({botId:f.codex,task:'check the index'},'only-tools')
    } else if (s.account.provider === 'codex') {
      s.emit({type:'text',value:'Reviewer pre-tool note'})
      s.emit({type:'tool',value:'Look up index',kind:'command'})
    }
  })
  await f.send(f.claude,'review the index')
  await f.drain()
  const resume = f.calls.at(-1)!
  assert.match(resume.scope.prompt,/成员没有返回文字结果/)
  assert.doesNotMatch(resume.scope.prompt,/Reviewer pre-tool note/)
})

test('an unread group assignment survives restart and stays read after unrelated group activity', async t => {
  let newlyAssigned
  const f = await fixture(t, async s => {
    if (s.reviewDelegation && s.prompt.endsWith('delegate this task')) {
      await s.reviewDelegation.request!({botId: f.codex, task: 'check the work'}, 'once')
      const assignment = f.ws.snapshot().groupReviews.at(-1)!
      newlyAssigned = [assignment.childStatus, Boolean(assignment.unread)]
    }
    s.emit({type: 'text', value: 'finished'})
  })
  const chatId = await f.ws.handle('botCreateGroup', {members: [f.claude, f.codex], name: 'Assigned work'})
  const send = async (text: string) => {
    await f.ws.handle('send', {chatId, recipients: [f.claude], text})
    await f.drain()
  }
  const unread = () => {
    const snapshot = f.ws.snapshot()
    return [snapshot.chats.find(chat => chat.id === chatId)!.unread, Boolean(snapshot.groupReviews[0]?.unread)]
  }
  await send('delegate this task')
  assert.deepEqual(newlyAssigned, ['queued', true])
  assert.deepEqual(unread(), [true, true])
  await f.restart()
  assert.deepEqual(unread(), [true, true])
  await f.ws.handle('botSetUnread', {id: f.codex, unread: false})
  assert.deepEqual(unread(), [true, false])
  await send('delegate this task')
  assert.equal(Boolean(f.ws.snapshot().groupReviews.at(-1)!.unread), true)
  await f.ws.handle('setViewedChat', {chatId}, {window: partial<Electron.BrowserWindow>({isFocused: () => true})})
  assert.deepEqual(unread(), [false, false])
  assert.equal(Boolean(f.ws.snapshot().groupReviews.at(-1)!.unread), false)
  await send('ordinary follow-up')
  assert.deepEqual(unread(), [true, false])
  restoreLegacyGroupReadSchema(f.ws)
  await f.restart()
  assert.deepEqual(unread(), [true, false])
  assert.equal(Boolean(f.ws.snapshot().groupReviews.at(-1)!.unread), false)
})

test('stopping a waiting delegation prevents late reviewer output from reviving Claude', async t => {
  const gate = Promise.withResolvers<void>()
  t.after(() => gate.resolve())
  const f = await fixture(t, async s => {
    if (s.reviewDelegation) {
      await s.reviewDelegation.request!({botId:f.codex,task:'review'},'call')
      s.emit({type:'text',value:'waiting'})
    } else if(s.account.provider==='codex') await gate.promise
  })
  const id = await f.send(f.claude,'write then review')
  await f.ws.lanes.get(f.chatId+'/'+f.claude)
  const parent = f.ws.db.get<{id: string}>('SELECT id FROM tasks WHERE messageId=?',id)!
  const child = f.ws.db.get<{reviewTaskId: string}>('SELECT reviewTaskId FROM group_reviews WHERE parentTaskId=?',parent.id)!
  try {
    await f.ws.handle('cancel',{taskId:parent.id})
    await f.ws.handle('cancel',{taskId:child.reviewTaskId})
  } finally { gate.resolve() }
  await f.drain()
  assert.equal(f.calls.filter(c=>c.scope.account.provider==='claude').length,1)
})

test('a restart delivers the committed review once and never re-executes the reviewer', async t => {
  const f = await fixture(t, async s => {
    if (s.reviewDelegation) await s.reviewDelegation.request!({botId:f.codex,task:'review original diff'},'one')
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
  assert.match(f.calls.at(-1)!.scope.prompt,/persistent result/)
  assert.match(f.calls.at(-1)!.scope.prompt,/origin before restart/)
  assert.equal(f.calls.at(-1)!.scope.threadId,f.calls[0]!.session)
  await f.restart()
  await f.drain()
  assert.equal(f.calls.length,3)
})

test('if the writer fails after dispatch the queued review never starts', async t => {
  const f = await fixture(t, async s => {
    await requestReview(s,{botId:f.codex,task:'review'},'failed-turn')
    throw new Error('writer failed')
  })
  await f.send(f.claude,'start')
  await f.drain()
  assert.equal(f.calls.length,1)
  assert.equal(f.ws.snapshot().groupReviews[0]!.stopped,1)
})

test('an intervening writer message leaves the in-flight checkout stable and the reply attached to its original task', async t => {
  const reviewing = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
  t.after(() => release.resolve())
  const f = await fixture(t, async s => {
    if (s.account.provider === 'codex') {
      reviewing.resolve()
      await release.promise
      s.emit({type:'text',value:'finding for first change'})
    } else if (!s.threadId) {
      await requestReview(s,{botId:f.codex,task:'inspect first change'},'first')
    } else s.emit({type:'text',value:'ok'})
  })
  await f.send(f.claude,'first change')
  await reviewing.promise
  await f.send(f.claude,'separate question')
  assert.equal(f.calls.length,2)
  release.resolve()
  await f.drain()
  assert.equal(f.calls.length,4)
  assert.ok(f.calls[2]!.scope.prompt.endsWith('separate question'))
  assert.match(f.calls[3]!.scope.prompt,/finding for first change/)
  assert.ok(f.calls[3]!.scope.prompt.endsWith('原任务：first change'))
})

test('a failed review returns the failure and keeps partial private reviewer output out of the continuation', async t => {
  const f = await fixture(t, async s => {
    if (s.reviewDelegation) await s.reviewDelegation.request!({botId:f.codex,task:'review'},'failure')
    else if (s.account.provider === 'codex') {
      s.emit({type:'text',value:'unpublished reviewer scratch'})
      throw new Error('reviewer unavailable')
    } else s.emit({type:'text',value:'reported failure'})
  })
  await f.send(f.claude,'review this change')
  await f.drain()
  assert.equal(f.calls.length,3)
  assert.match(f.calls[2]!.scope.prompt,/评审未完成.*reviewer unavailable/)
  assert.doesNotMatch(f.calls[2]!.scope.prompt,/unpublished reviewer scratch/)
})

test('in a shared legacy checkout a pending Codex write cannot replace the patch it was asked to review', async t => {
  const directory = await mkdtemp(join(tmpdir(),'boteam-legacy-shared-'))
  t.after(()=>rm(directory,{recursive:true,force:true}))
  const written = Promise.withResolvers<void>(), submit = Promise.withResolvers<void>()
  let reviewed
  const f = await fixture(t, async s => {
    if (s.account.provider==='claude' && s.reviewDelegation) {
      await writeFile(join(s.cwd,'patch'),'writer A')
      written.resolve()
      await submit.promise
      await s.reviewDelegation.request!({botId:f.codex,task:'review my patch'},'legacy')
    } else if (s.account.provider==='codex' && s.permission==='read-only') {
      reviewed = await readFile(join(s.cwd,'patch'),'utf8')
      s.emit({type:'text',value:'read '+reviewed})
    } else if(s.account.provider==='codex') {
      await writeFile(join(s.cwd,'patch'),'writer B')
      s.emit({type:'text',value:'changed'})
    }
  })
  for (const botId of [f.claude,f.codex]) {
    f.ws.associateThread(f.chatId,botId,f.ws.bot(botId).accountId,crypto.randomUUID(),directory)
  }
  await f.send(f.claude,'write')
  await written.promise
  await f.send(f.codex,'unrelated write')
  submit.resolve()
  await f.drain()
  assert.equal(reviewed,'writer A')
  assert.equal(await readFile(join(directory,'patch'),'utf8'),'writer B')
})

test('every provider can delegate ordinary work to every other group member in that member’s own native thread', async t => {
  const providers = ['codex','antigravity','claude'] as const
  let selected: string
  const f = await fixture(t, async s => {
    if (s.prompt.endsWith('dispatch a task')) {
      const peers = s.reviewDelegation?.members
      assert.ok(peers?.some(peer=>peer.id===selected && peer.modes!.includes('task')))
      assert.ok(!peers!.some(peer=>peer.id===s.bot.id))
      const receipt = await requestReview(s,{botId:selected,task:'process these inputs',mode:'task'},'call')
      assert.ok(receipt && typeof receipt === 'object' && 'status' in receipt)
      assert.equal(receipt.status,'queued')
    }
    s.emit({type:'text',value:s.bot.id+' result'})
  }, providers)
  for (const provider of providers) await f.send(f[provider],'establish group thread')
  await f.drain()
  const initial = new Map(f.calls.map(({scope,session})=>[scope.bot.id,{session,cwd:scope.cwd}]))
  for (const sender of providers) for (const target of providers.filter(p=>p!==sender)) {
    selected=f[target]
    const before=f.calls.length
    await f.send(f[sender],'dispatch a task')
    await f.drain()
    const runs=f.calls.slice(before)
    assert.deepEqual(runs.map(({scope})=>scope.bot.id),[f[sender],selected,f[sender]],sender+' → '+target)
    assert.equal(runs[1]!.scope.threadId,initial.get(selected)!.session)
    assert.equal(runs[1]!.scope.cwd,initial.get(selected)!.cwd)
    assert.equal(runs[2]!.scope.threadId,initial.get(f[sender])!.session)
    assert.ok(runs[2]!.scope.prompt.includes(selected+' result'))
    assert.ok(runs[2]!.scope.prompt.includes(initial.get(selected)!.cwd))
    assert.match(runs[2]!.scope.prompt,/原任务：dispatch a task/)
  }
})

test('read-only and plan initiators keep a delegated worker within a non-writing mode', async t => {
  const f = await fixture(t,async s => {
    if (s.prompt.endsWith('handoff from read only'))
      await requestReview(s,{botId:f.antigravity,mode:'task',task:'analyse inputs'},'restricted')
    s.emit({type:'text',value:'ok'})
  },['codex','antigravity'])
  f.ws.db.run('INSERT INTO composer_settings(chatId,botId,permission) VALUES(?,?,?)',f.chatId,f.codex,'read-only')
  f.ws.db.run('INSERT INTO composer_settings(chatId,botId,permission) VALUES(?,?,?)',f.chatId,f.antigravity,'workspace-auto')
  await f.send(f.codex,'handoff from read only')
  await f.drain()
  assert.equal(f.calls[1]?.scope.permission,'plan')
  assert.equal(f.calls[1]?.scope.planMode,true)
  assert.equal(f.calls[2]?.scope.permission,'read-only')
})

test('mutual sends in concurrent turns complete once on each original conversation', {timeout:5000},async t => {
  const both = Promise.withResolvers<void>()
  let senders = 0
  const f = await fixture(t, async s => {
    if (s.reviewDelegation && s.prompt.endsWith('mutual handoff')) {
      if (++senders===2) both.resolve()
      await both.promise
      const peer=s.reviewDelegation.members![0]
      await s.reviewDelegation.request!({botId:peer!.id,task:'produce a result',mode:'task'},s.bot.id)
    }
    s.emit({type:'text',value:'ok'})
  },['claude','codex'])
  await Promise.all([f.send(f.claude,'mutual handoff'),f.send(f.codex,'mutual handoff')])
  await f.drain()
  assert.equal(f.calls.length,6)
  assert.equal(f.ws.db.get("SELECT count(*) AS n FROM tasks WHERE status='done'")!.n,6)
})

test('same-provider peers can take tasks, and self, archived or foreign member IDs cannot be used', async t => {
  let peer: string, foreign: string, archived: string
  const f = await fixture(t, async s => {
    if (s.prompt.endsWith('dispatch between accounts')) {
      assert.deepEqual(s.reviewDelegation?.members?.map(m=>m.id),[peer])
      for (const botId of [s.bot.id,foreign,archived]) {
        await assert.rejects(async () => requestReview(s,{botId,task:'invalid',mode:'task'},botId),/本群/)
      }
      await requestReview(s,{botId:peer,task:'process data',mode:'task'},'valid')
    }
    s.emit({type:'text',value:s.bot.name+' done'})
  },['codex'])
  const create = (name: string)=>f.ws.handle('createBot',{accountId:'codex',name})
  peer=await create('peer')
  foreign=await create('another chat')
  archived=await create('inactive')
  for (const botId of [peer,archived]) f.ws.db.run('INSERT INTO members VALUES(?,?)',f.chatId,botId)
  f.ws.db.run('UPDATE bots SET archived=1 WHERE id=?',archived)
  await f.send(f.codex,'dispatch between accounts')
  await f.drain()
  assert.deepEqual(f.calls.map(c=>c.scope.bot.id),[f.codex,peer,f.codex])
  assert.notEqual(f.calls[0]!.session,f.calls[1]!.session)
})

test('a review waits for an already running recipient turn without blocking mutual handoffs', async t => {
  const running=Promise.withResolvers<void>(), finish=Promise.withResolvers<void>()
  t.after(()=>finish.resolve())
  const f=await fixture(t,async s=>{
    if (s.prompt.endsWith('normal recipient turn')) { running.resolve(); await finish.promise }
    if (s.prompt.endsWith('dispatch review now'))
      await requestReview(s,{botId:f.codex,task:'check this',mode:'review'},'review')
    s.emit({type:'text',value:'done'})
  })
  await f.send(f.codex,'normal recipient turn')
  await running.promise
  await f.send(f.claude,'dispatch review now')
  await f.ws.lanes.get(f.chatId+'/'+f.claude)
  // A settled parent and a busy Codex still leave the review queued.
  await new Promise(resolve=>setImmediate(resolve))
  const state=f.ws.db.get('SELECT t.status FROM group_reviews r JOIN tasks t ON t.id=r.reviewTaskId')!
  finish.resolve()
  await f.drain()
  assert.equal(state.status,'queued')
  assert.equal(f.calls.length,4)
})

test('pre-upgrade pending reviews migrate and deliver a single review receipt', async t => {
  const f = await fixture(t, async s => {
    if (s.prompt.endsWith('start old review'))
      await requestReview(s,{botId:f.codex,task:'legacy reviewer'},'legacy-call')
    s.emit({type:'text',value:s.account.provider==='codex' ? 'legacy finding' : 'ok'})
  })
  const advance = f.ws.reviews.advance.bind(f.ws.reviews)
  f.ws.reviews.advance = id => {
    if (f.ws.reviews.relation(id)?.reviewTaskId!==id) advance(id)
  }
  await f.send(f.claude,'start old review')
  await f.drain()
  f.ws.db.db.exec('ALTER TABLE group_reviews DROP COLUMN purpose')
  f.ws.db.db.exec('ALTER TABLE group_reviews DROP COLUMN mode')
  f.ws.db.db.exec('ALTER TABLE group_reviews DROP COLUMN leaseRoot')
  restoreLegacyGroupReadSchema(f.ws)
  await f.restart()
  await f.drain()
  assert.equal(f.calls.at(-1)!.scope.threadId,f.calls[0]!.session)
  assert.match(f.calls.at(-1)!.scope.prompt,/legacy finding/)
  assert.equal(f.ws.snapshot().groupReviews[0]!.mode,'review')
  assert.equal(Boolean(f.ws.snapshot().groupReviews[0]!.unread), true)
  await f.restart()
  await f.drain()
  assert.equal(f.calls.length,3)
})

test('committed ordinary work survives a restart between child completion and receipt dispatch', async t => {
  const f = await fixture(t, async s => {
    if (s.prompt.endsWith('delegate durable task'))
      await requestReview(s,{botId:f.antigravity,mode:'task',task:'complete persisted job'},'durable')
    s.emit({type:'text',value:s.account.provider==='antigravity' ? 'saved worker result' : 'ok'})
  },['codex','antigravity'])
  const advance = f.ws.reviews.advance.bind(f.ws.reviews)
  f.ws.reviews.advance = id => {
    if (f.ws.reviews.relation(id)?.reviewTaskId!==id) advance(id)
  }
  await f.send(f.codex,'delegate durable task')
  await f.drain()
  await f.restart()
  await f.drain()
  assert.equal(f.calls.at(-1)!.scope.threadId,f.calls[0]!.session)
  assert.match(f.calls.at(-1)!.scope.prompt,/saved worker result/)
  assert.match(f.calls.at(-1)!.scope.prompt,/接收成员的产出目录/)
  await f.restart()
  await f.drain()
  assert.deepEqual(f.calls.map(c=>c.scope.account.provider),['codex','antigravity','codex'])
})
