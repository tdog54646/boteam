import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gitPosition, pendingPaths } from '../desktop/panel-git.mts'
import { Database } from '../desktop/database.mts'
import { ensureMemberWorktree, initMemberWorktrees, resolveMemberWorktree } from '../desktop/member-worktrees.mts'

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding:'utf8' }).trimEnd()

async function fixture(t: TestContext) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'boteam-writers-')))
  const root = join(dir, 'data'), repo = join(dir, 'project'), sub = join(repo, 'client')
  const ws = { root, db:new Database(root), lifetime:new AbortController() }
  t.after(async () => { ws.db.db.close(); await rm(dir, { recursive:true, force:true }) })
  initMemberWorktrees(ws.db)
  ws.db.run("INSERT INTO chats VALUES('g','group','team','now')")
  for (const id of ['dev1', 'dev2']) {
    ws.db.run("INSERT INTO bots(id,accountId,name,cwd) VALUES(?,'account',?,'')",id,id)
    ws.db.run("INSERT INTO members VALUES('g',?)",id)
  }
  await mkdir(sub,{recursive:true})
  git(repo,'init','-q')
  await writeFile(join(sub,'code'),'base\n')
  git(repo,'add','.')
  git(repo,'-c','user.name=Test','-c','user.email=test@example.test','commit','-qm','base')
  return { ws, dir, repo, sub, ensure:(botId: string,sourceCwd=sub) =>
    ensureMemberWorktree(ws,{chatId:'g',botId,sourceCwd}) }
}

test('parallel writers get distinct branches at the selected revision and keep their own edits across reopen', async t => {
  const { ws, repo, sub, ensure } = await fixture(t)
  await writeFile(join(sub,'code'),'local edit\n')
  const [a,b,duplicate] = await Promise.all([ensure('dev1'),ensure('dev2'),ensure('dev1')])
  assert.ok(a && b && duplicate)
  assert.notEqual(a.root,b.root)
  assert.notEqual(a.branch,b.branch)
  assert.equal(duplicate.cwd,a.cwd)
  assert.equal(a.cwd,join(a.root,'client'))
  assert.equal(git(a.cwd,'rev-parse','HEAD'),git(repo,'rev-parse','HEAD'))
  assert.equal(git(a.cwd,'branch','--show-current'),a.branch)
  assert.equal(await readFile(join(a.cwd,'code'),'utf8'),'base\n')
  await writeFile(join(a.cwd,'code'),'review this\n')
  assert.equal(await readFile(join(b.cwd,'code'),'utf8'),'base\n')
  assert.equal(await readFile(join(sub,'code'),'utf8'),'local edit\n')
  ws.db.db.close()
  ws.db = new Database(ws.root)
  initMemberWorktrees(ws.db)
  const review = await resolveMemberWorktree(ws,{chatId:'g', botId:'dev1',expectedCwd:a.cwd})
  assert.equal(await readFile(join(review.cwd,'code'),'utf8'),'review this\n')
  assert.equal((await ensure('dev1',a.cwd))!.cwd,a.cwd)
  await assert.rejects(resolveMemberWorktree(ws,{chatId:'g',botId:'dev2',expectedCwd:a.cwd}))
})

test('a moved worktree or replaced subdirectory never redirects a review or silently creates an empty replacement', async t => {
  const { ws, dir, ensure } = await fixture(t)
  const a = await ensure('dev1')
  assert.ok(a)
  await rename(a.cwd, a.cwd + '-original')
  await symlink(dir,a.cwd)
  await assert.rejects(ensure('dev1'))
  await assert.rejects(resolveMemberWorktree(ws,{chatId:'g',botId:'dev1',expectedCwd:a.cwd}))
  await rename(a.root, a.root + '-moved')
  await assert.rejects(ensure('dev1'))
})

test('plain folders retain existing behavior and invalid members cannot create or reuse a checkout', async t => {
  const { ws, dir, ensure } = await fixture(t)
  assert.equal(await ensure('dev1',dir),null)
  await assert.rejects(ensure('unlisted'))
  await ensure('dev1')
  ws.db.run("DELETE FROM members WHERE botId='dev1'")
  await assert.rejects(resolveMemberWorktree(ws,{chatId:'g',botId:'dev1'}))
})

test('delivery overlap paths are relative to a nested project and exclude sibling folders',async t=>{
  const {ensure,ws}=await fixture(t)
  const tree=await ensure('dev1')
  assert.ok(tree)
  const {cwd,root}=tree
  await writeFile(join(cwd,'pending.txt'),'edits')
  await writeFile(join(cwd,'code'),'staged')
  await writeFile(join(root,'outside.md'),'another project')
  git(cwd,'add','code')
  const position=await gitPosition(cwd,ws.lifetime.signal)
  assert.equal(position.branch,tree.branch)
  assert.equal(position.gitDir,tree.gitDir)
  assert.equal(position.head,tree.baseCommit)
  assert.deepEqual((await pendingPaths(cwd,ws.lifetime.signal)).sort(),['code','pending.txt'])
})
