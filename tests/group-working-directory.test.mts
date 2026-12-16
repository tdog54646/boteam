import { fixtureAdapter } from './fixtures/agent-adapter.mts'
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Workspace } from '../desktop/workspace.mts'
import { initMemberWorktrees } from '../desktop/member-worktrees.mts'
import { groupRunDirectory } from '../desktop/group-working-directory.mts'

async function fixture(t: TestContext,{project=false,git=false}={}) {
  const temp = await realpath(await mkdtemp(join(tmpdir(),'boteam-group-paths-')))
  const ws = new Workspace({root:join(temp,'data'), adapters:{codex:fixtureAdapter({})}})
  t.after(async () => { await ws.close(); await rm(temp,{recursive:true,force:true}) })
  initMemberWorktrees(ws.db)
  const projectDir = join(temp, 'project')
  await mkdir(projectDir)
  if (git) {
    const run = (...args: string[]) => execFileSync('git',args,{cwd:projectDir})
    run('init','-q')
    await writeFile(join(projectDir,'test'),'test')
    run('add','.')
    run('-c','user.name=Fixture','-c','user.email=fixture@example.test','commit','-qm','base')
  }
  ws.db.run("INSERT INTO accounts(id,provider,identity,info) VALUES('account','codex','account','{}')")
  const members: string[] = []
  for (const name of ['one','two']) members.push(await ws.handle('createBot',{accountId:'account',name}))
  const projectId = project ? await ws.handle('createProject',{folders:[projectDir]}) : null
  const chatId = await ws.handle('createChat',{kind:'group',name:'team',members,projectId})
  return {ws, projectDir, chatId, members, run:(i: number,opts: Partial<Parameters<typeof groupRunDirectory>[1]> = {}) => groupRunDirectory(ws,{
    chatId, bot:ws.bot(members[i]!), permission:'default', signal:ws.lifetime.signal, ...opts})}
}

test('new Git group runs receive separate committed-base worktrees and reuse the directory of their bound thread', async t => {
  const { projectDir,run } = await fixture(t,{project:true,git:true})
  const [first,second] = await Promise.all([run(0),run(1)])
  assert.notEqual(first.cwd,second.cwd)
  assert.notEqual(first.cwd,projectDir)
  assert.match(first.baseCommit!,/^[0-9a-f]{40,64}$/)
  first.release?.()
  second.release?.()
  const resumed = await run(0,{thread:{cwd:first.cwd}})
  assert.equal(resumed.cwd,first.cwd)
  resumed.release?.()
})

test('batch workers with a pinned thread or fork get reusable private Git branches while ordinary turns keep their original checkout', async t => {
  const {ws,projectDir,chatId,members,run} = await fixture(t,{project:true,git:true})
  const thread = {cwd:projectDir,threadId:'old-native-thread'}
  ws.associateThread(chatId,members[0]!,'account',thread.threadId,projectDir)
  ws.db.run('INSERT INTO fork_member_context(chatId,botId,cwd) VALUES(?,?,?)',chatId,members[1]!,projectDir)
  await writeFile(join(projectDir,'test'),'private edits in shared checkout')
  const first = await run(0,{thread,parallelWorker:true})
  t.after(() => first.release?.())
  assert.notEqual(first.cwd,projectDir)
  const second = await run(1,{parallelWorker:true})
  t.after(() => second.release?.())
  assert.notEqual(first.cwd,second.cwd)
  assert.notEqual(first.branch,second.branch)
  for (const tree of [first,second]) {
    assert.equal(tree.detachedSession,true)
    assert.equal(await readFile(join(tree.cwd,'test'),'utf8'),'test')
    assert.equal(execFileSync('git',['branch','--show-current'],{cwd:tree.cwd,encoding:'utf8'}).trim(),tree.branch)
  }
  await writeFile(join(first.cwd,'test'),'batch output')
  assert.equal(await readFile(join(second.cwd,'test'),'utf8'),'test')
  first.release!()
  second.release!()
  const repeated = await run(0,{thread,parallelWorker:true})
  assert.equal(repeated.cwd,first.cwd)
  assert.equal(repeated.branch,first.branch)
  assert.equal(await readFile(join(repeated.cwd,'test'),'utf8'),'batch output')
  repeated.release!()
  for (const [i,context] of [[0,{thread}],[1,{}]] as const) {
    const ordinary = await run(i,context)
    assert.equal(ordinary.cwd,projectDir)
    assert.equal(ordinary.detachedSession,undefined)
    assert.equal(await readFile(join(ordinary.cwd,'test'),'utf8'),'private edits in shared checkout')
    ordinary.release!()
  }
  assert.equal(ws.db.get('SELECT count(*) AS n FROM member_worktrees WHERE chatId=?',chatId)!.n,0)
  assert.equal(ws.db.get('SELECT threadId FROM threads WHERE chatId=? AND botId=?',chatId,members[0]!)!.threadId,thread.threadId)
})

test('a pinned non-Git member still uses its existing directory during a batch', async t => {
  const {projectDir,run} = await fixture(t,{project:true})
  const directory = await run(0,{thread:{cwd:projectDir},parallelWorker:true})
  assert.equal(directory.cwd,projectDir)
  assert.equal(directory.branch,undefined)
  assert.equal(directory.detachedSession,undefined)
  directory.release!()
})

test('pinned Git directory and explicit non-Git project serialize writes, allow reads and release aborted waiters', async t => {
  for (const git of [true,false]) {
    const { ws,projectDir,chatId,members,run } = await fixture(t,{project:true,git})
    const sub = join(projectDir,'sub')
    await mkdir(sub)
    ws.db.run('INSERT INTO fork_member_context(chatId,botId,cwd) VALUES(?,?,?)',chatId,members[1]!,sub)
    const first = await run(0,{thread:{cwd:projectDir}})
    assert.equal(first.cwd,projectDir)
    const reader = await run(1,{permission:'read-only'})
    assert.equal(reader.cwd,sub)
    const stop = new AbortController()
    const next = run(1,{signal:stop.signal})
    stop.abort()
    await assert.rejects(next)
    const blocked = run(1)
    // A read can enter while the second writer must be held until the first releases its checkout.
    assert.equal(await Promise.race([blocked.then(()=>'writer'),run(1,{permission:'plan'}).then(()=>'read')]),'read')
    first.release!()
    const second = await blocked
    assert.equal(second.cwd,sub)
    second.release!()
  }
})

test('unconfigured members can run concurrently with separate scratch files', async t => {
  const {run} = await fixture(t)
  const [a,b] = await Promise.all([run(0),run(1)])
  assert.notEqual(a.cwd,b.cwd)
  await Promise.all([writeFile(join(a.cwd,'same'),'a'),writeFile(join(b.cwd,'same'),'b')])
  a.release?.()
  b.release?.()
})

test('unborn Git worktrees serialize first turns across sibling folders and preserve established cwd after a commit', async t => {
  const {ws,projectDir,chatId,members,run} = await fixture(t)
  const git = (...args: string[]) => execFileSync('git',args,{cwd:projectDir,encoding:'utf8'}).trimEnd()
  git('init','-q')
  const dirs = ['api','web'].map(name => join(projectDir,name))
  for (const [index,dir] of dirs.entries()) {
    await mkdir(dir)
    await ws.handle('editBot',{id:members[index]!, name:'developer ' + index, cwd:dir})
  }
  const first = await run(0)
  assert.equal(first.cwd,dirs[0])
  assert.equal(first.baseCommit,undefined)
  const next = run(1)
  const reader = run(1,{permission:'read-only'})
  assert.equal(await Promise.race([next.then(()=>'writer'),reader.then(()=>'read')]),'read')
  first.release!()
  const second = await next
  assert.equal(second.cwd,dirs[1])
  assert.equal(ws.db.get('SELECT count(*) AS n FROM member_worktrees WHERE chatId=?',chatId)!.n,0)
  assert.equal(git('branch','--list'),'')
  await writeFile(join(dirs[1]!,'file'),'first revision')
  git('add','.')
  git('-c','user.name=Fixture','-c','user.email=fixture@example.test','commit','-qm','first')
  second.release!()
  ws.associateThread(chatId,members[0]!,'account','existing-thread',dirs[0]!)
  const thread = ws.db.get<{cwd: string}>('SELECT * FROM threads WHERE chatId=? AND botId=?',chatId,members[0]!)
  const resumed = await run(0,{thread})
  assert.equal(resumed.cwd,dirs[0])
  resumed.release!()
  // A member without a bound native thread now has a commit to branch from.
  const fresh = await run(1)
  assert.notEqual(fresh.cwd,dirs[1])
  assert.equal(fresh.baseCommit,git('rev-parse','HEAD'))
  fresh.release!()
})
