import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Workspace } from '../desktop/workspace.mjs'
import { initMemberWorktrees } from '../desktop/member-worktrees.mjs'
import { groupRunDirectory } from '../desktop/group-working-directory.mjs'

async function fixture(t,{project=false,git=false}={}) {
  const temp = await realpath(await mkdtemp(join(tmpdir(),'boteam-group-paths-')))
  const ws = new Workspace({root:join(temp,'data'), adapters:{codex:{}}})
  t.after(async () => { await ws.close(); await rm(temp,{recursive:true,force:true}) })
  initMemberWorktrees(ws.db)
  const projectDir = join(temp, 'project')
  await mkdir(projectDir)
  if (git) {
    const run = (...args) => execFileSync('git',args,{cwd:projectDir})
    run('init','-q')
    await writeFile(join(projectDir,'test'),'test')
    run('add','.')
    run('-c','user.name=Fixture','-c','user.email=fixture@example.test','commit','-qm','base')
  }
  ws.db.run("INSERT INTO accounts(id,provider,identity,info) VALUES('account','codex','account','{}')")
  const members = []
  for (const name of ['one','two']) members.push(await ws.handle('createBot',{accountId:'account',name}))
  const projectId = project ? await ws.handle('createProject',{folders:[projectDir]}) : null
  const chatId = await ws.handle('createChat',{kind:'group',name:'team',members,projectId})
  return {ws, projectDir, chatId, members, run:(i,opts={}) => groupRunDirectory(ws,{
    chatId, bot:ws.bot(members[i]), permission:'default', signal:ws.lifetime.signal, ...opts})}
}

test('new Git group runs receive separate committed-base worktrees and reuse the directory of their bound thread', async t => {
  const { projectDir,run } = await fixture(t,{project:true,git:true})
  const [first,second] = await Promise.all([run(0),run(1)])
  assert.notEqual(first.cwd,second.cwd)
  assert.notEqual(first.cwd,projectDir)
  assert.match(first.baseCommit,/^[0-9a-f]{40,64}$/)
  first.release?.()
  second.release?.()
  const resumed = await run(0,{thread:{cwd:first.cwd}})
  assert.equal(resumed.cwd,first.cwd)
  resumed.release?.()
})

test('pinned Git directory and explicit non-Git project serialize writes, allow reads and release aborted waiters', async t => {
  for (const git of [true,false]) {
    const { ws,projectDir,chatId,members,run } = await fixture(t,{project:true,git})
    const sub = join(projectDir,'sub')
    await mkdir(sub)
    ws.db.run('INSERT INTO fork_member_context(chatId,botId,cwd) VALUES(?,?,?)',chatId,members[1],sub)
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
    first.release()
    const second = await blocked
    assert.equal(second.cwd,sub)
    second.release()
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
