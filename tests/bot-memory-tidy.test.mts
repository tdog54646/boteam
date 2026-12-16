import { fixtureAdapter } from './fixtures/agent-adapter.mts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { Workspace } from '../desktop/workspace.mts'
import { memoryReviewInput, applyMemoryOperations } from '../desktop/bot-memory-operations.mts'

test('tidy reviews owner home and side chats, restores a whole run, and preserves later edits', async t => {
  const root = await mkdtemp(join(tmpdir(),'boteam-memory-review-'))
  const ws = new Workspace({root,adapters:{codex:fixtureAdapter({})}})
  t.after(async()=>{await ws.close(); await rm(root,{recursive:true,force:true})})
  ws.db.run("INSERT INTO accounts(id,provider,identity,info) VALUES('account','codex','fixture',?)",JSON.stringify({status:'ready'}))
  const makeBot = (name: string) => ws.handle('createBot',{name,accountId:'account'})
  const id = await makeBot('Cedar'), other = await makeBot('Pine')
  const home = await ws.handle('botHome',{id}), side = await ws.handle('botSideChat',{id})
  const group = await ws.handle('botCreateGroup',{name:'Team',members:[id,other],replyMode:{kind:'mentions'}})
  const files = await ws.handle('botFiles',{id})
  const previous = '# Notes\r\n- Stable\r\n- Stable\r\n\r\n```\r\n- Code\r\n- Code\r\n```\r\n'
  await ws.handle('botSaveFiles',{id,revision:files.revision,memory:previous})
  const topic = join(files.homePath,'memory','agenda.md')
  await writeFile(topic,'owner topic\n')
  const say = (chatId: string,text: string,recipients=[id],author='user') => ws.db.run(
    'INSERT INTO messages(id,chatId,author,name,text,createdAt,recipients) VALUES(?,?,?,?,?,?,?)',
    randomUUID(),chatId,author,'me',text,new Date().toISOString(),JSON.stringify(recipients))
  say(home,'记住：主聊习惯')
  say(side,'记住：侧聊习惯')
  say(home,'记住：仅向访客发言',[other])
  say(group,'记住：群里说的话')
  say(side,'记住：系统交接',[id],'system')
  say(side,'remember: access_token=secret-credential')
  await ws.handle('botRunTidy',{id})
  const changed = (await ws.handle('botFiles',{id})).memory
  assert.match(changed,/主聊习惯/)
  assert.match(changed,/侧聊习惯/)
  assert.doesNotMatch(changed,/访客|群里|交接|secret-credential/)
  assert.match(changed,/- Code\r\n- Code\r\n/)
  const [run] = await ws.handle('botTidyHistory',{id})
  assert.equal(run!.chats,2)
  assert.equal(run!.merged,1)
  assert.deepEqual(run!.learned,['主聊习惯','侧聊习惯'])
  await assert.rejects(ws.handle('botUndoTidy',{id:other,runId:run!.id}))
  await writeFile(join(files.homePath,'MEMORY.md'),changed+'Owner edited')
  await assert.rejects(ws.handle('botUndoTidy',{id,runId:run!.id}),/已修改/)
  assert.match((await ws.handle('botFiles',{id})).memory,/Owner edited/)
  await writeFile(join(files.homePath,'MEMORY.md'),changed)
  await ws.handle('botUndoTidy',{id,runId:run!.id})
  assert.equal((await ws.handle('botFiles',{id})).memory,previous)
  assert.equal(await readFile(topic,'utf8'),'owner topic\n')
  const [reversal,original]=await ws.handle('botTidyHistory',{id})
  assert.equal(reversal!.source,'undo')
  assert.equal(reversal!.undoOf,run!.id)
  assert.equal(original!.undone,true)
  await ws.handle('botRunTidy',{id})
  assert.doesNotMatch((await ws.handle('botFiles',{id})).memory,/侧聊习惯/)
})

test('semantic tidy archives verified dated lines, protects owner rules, and retains topic copies after Undo', async t => {
  const root = await mkdtemp(join(tmpdir(),'boteam-memory-ops-'))
  const ws = new Workspace({root,adapters:{codex:fixtureAdapter({})}})
  t.after(async()=>{await ws.close(); await rm(root,{recursive:true,force:true})})
  ws.db.run("INSERT INTO accounts(id,provider,identity,info) VALUES('account','codex','fixture',?)",JSON.stringify({status:'ready'}))
  const id = await ws.handle('createBot',{name:'Cedar',accountId:'account'})
  await ws.handle('botHome',{id})
  const files = await ws.handle('botFiles',{id})
  const lines = [
    '2026-02-01 The old branch has passed CI', '2026-02-02 CI passed on the old branch',
    '2026-02-03 The API route is /draft', '2026-03-03 The API route is /release',
    '2026-03-04 The review uses the decoder fixture', '2026-04-03 Always send me the draft first',
    'Manually written note', '2026-04-04 Some other note', '2026-04-05 A ninth note',
    '2026-04-06 A tenth note', '2026-04-07 Eleventh note', '2026-04-08 Task 17 is underway',
  ]
  const original = '# Team notes\r\n' + lines.map(line=>'- '+line).join('\r\n') + '\r\n'
  await ws.handle('botSaveFiles',{id,revision:files.revision,memory:original})
  const topic = join(files.homePath,'memory','reviews.md')
  await writeFile(topic,'Custom heading\r\nKeep this formatting  \r\n')
  const {promise: waiting, resolve: started} = Promise.withResolvers<void>()
  let release!: () => void
  let calls = 0
  ws.adapters.codex!.followupSuggestion = async ({transcript,bot,account})=>{
    calls++
    assert.equal(bot.id,id)
    assert.equal(account.id,'account')
    const refs = JSON.parse(transcript).facts.map((row: {ref: string})=>row.ref)
    started()
    await new Promise<void>(res=>{release=res})
    return JSON.stringify([
      {op:'merge',lines:[refs[0],refs[1]],keep:refs[1]},
      {op:'replace',line:refs[2],by:refs[3]},
      {op:'demote',lines:[refs[4]],topic:'reviews'},
      {op:'retire',line:refs[11],reason:'done'},
      {op:'retire',line:refs[5],reason:'wrong'}, {op:'demote',lines:[refs[6]],topic:'other'},
      {op:'demote',lines:[refs[7]],topic:'../outside'},{op:'retire',line:'L8#ffff',reason:'wrong'},
    ])
  }
  const revisionBefore = await ws.handle('botTidyHistory',{id})
  const first = ws.handle('botRunTidy',{id})
  await waiting
  const concurrent = ws.handle('botRunTidy',{id})
  await writeFile(join(files.homePath,'MEMORY.md'),original+'Hand edit\n')
  release()
  await assert.rejects(first,/修改|更新/)
  await assert.rejects(concurrent,/修改|更新/)
  assert.equal(calls,1)
  assert.deepEqual(await ws.handle('botTidyHistory',{id}),revisionBefore)
  assert.equal(await readFile(topic,'utf8'),'Custom heading\r\nKeep this formatting  \r\n')
  const done = ws.handle('botRunTidy',{id})
  while(calls<2) await new Promise(r=>setTimeout(r,2))
  release()
  await done
  const final = (await ws.handle('botFiles',{id})).memory
  for(const n of [0,2,4,11]) assert.ok(!final.includes(lines[n]!))
  for(const n of [1,3,5,6,7,8,9,10]) assert.ok(final.includes(lines[n]!))
  assert.ok(final.includes('Hand edit'))
  const archived = await readFile(join(files.homePath,'memory','archive.md'),'utf8')
  assert.match(archived,/^# Archive\r?\n/u)
  assert.match(archived,/old branch has passed CI · merged \d{4}-\d{2}-\d{2}/u)
  assert.match(archived,/2026-02-03 ~~The API route is \/draft~~ · replaced \d{4}-\d{2}-\d{2}/u)
  assert.match(archived,/Task 17 is underway · retired \(done\) \d{4}-\d{2}-\d{2}/u)
  const topicAfter = await readFile(topic,'utf8')
  assert.ok(topicAfter.startsWith('Custom heading\r\nKeep this formatting  \r\n'))
  assert.ok(topicAfter.includes(lines[4]!))
  const [row] = await ws.handle('botTidyHistory',{id})
  assert.equal(row!.merged,1)
  assert.equal(row!.replaced!.length,1)
  assert.equal(row!.retired!.length,1)
  assert.deepEqual(row!.filed,[{topic:'reviews',count:1}])
  await ws.handle('botUndoTidy',{id,runId:row!.id})
  assert.equal((await ws.handle('botFiles',{id})).memory,original+'Hand edit\n')
  assert.equal(await readFile(topic,'utf8'),topicAfter)
})

test('memory operations keep protected notes and apply a shared 25% retirement budget', () => {
  const lines = [
    '- 2026-01-01 Rule: Link to a source', '- 2026-01-02 Prefers: Deliver early',
    '- 2026-01-03 Decided: Use the original data', '- Owner note without a date',
    '- 2026-01-05 Task 12 finished', '- 2026-01-06 Task 13 finished',
    '- 2026-01-07 Task 14 finished', '- 2026-01-08 Task 15 finished',
  ]
  const memory = lines.join('\n')+'\n'
  const {facts} = memoryReviewInput(memory, [], {topics: [], archive: ''}, new Set())!
  assert.deepEqual(facts.map(fact=>fact.fixed),[true,true,true,true,false,false,false,false])
  const ops = facts.map(fact=>({op:'retire',line:fact.ref,reason:'done'}))
  const applied = applyMemoryOperations(memory,facts,JSON.stringify(ops))
  assert.equal(applied.retired.length,2)
  assert.equal(applied.memory,[...lines.slice(0,4),...lines.slice(6)].join('\n')+'\n')
  assert.deepEqual(applied.copies.archive,lines.slice(4,6))
  assert.throws(()=>applyMemoryOperations(memory,facts,'write over the file'),/无效/)
  assert.ok(!memoryReviewInput('- Manual note\n', [], {topics: [], archive: ''}, new Set()))
})
