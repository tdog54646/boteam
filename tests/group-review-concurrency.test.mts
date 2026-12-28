import type { WorkspaceTask } from './fixtures/task.mts'
import { fixtureAdapter } from './fixtures/agent-adapter.mts'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { Workspace } from '../desktop/workspace.mts'

const waitOptions = {timeout:5000}

async function fixture(t: TestContext, run: (scope: WorkspaceTask, reviewer: string) => Promise<void>, shared: boolean) {
  const root = await mkdtemp(join(tmpdir(), 'boteam-review-queue-'))
  const bots: Record<string, string> = {}
  const adapter = fixtureAdapter({ async run(scope: WorkspaceTask) {
    scope.emit({type:'identity', key:scope.account.identity, value:scope.bot.name})
    scope.emit({type:'session', value:scope.threadId || crypto.randomUUID()})
    await run(scope, bots.reviewer!)
    scope.emit({type:'text', value:'completed ' + scope.bot.name})
  }})
  const workspace = new Workspace({root:join(root,'state'), adapters:{claude:adapter, codex:adapter}})
  t.after(async () => {
    await workspace.close()
    await rm(root, {recursive:true, force:true})
  })
  for (const provider of ['claude','codex'])
    workspace.db.run('INSERT INTO accounts(id,provider,identity,info) VALUES(?,?,?,?)',provider,provider,provider,'{"status":"ready"}')
  for (const name of ['writer','reader','reviewer']) {
    const cwd = join(root,shared ? 'checkout' : name)
    await mkdir(cwd,{recursive:true})
    bots[name] = await workspace.handle('createBot',{name, cwd, accountId:name === 'reviewer' ? 'codex' : 'claude'})
  }
  const chatId = await workspace.handle('createChat',{kind:'group',name:'reviews',members:Object.values(bots)})
  // This fixture exercises the explicit delegate_to_member protocol.
  await workspace.handle('botSetGroupReply',{id:chatId,replyMode:{kind:'mentions',proactiveDelegation:false,autoRelay:false}})
  return {workspace,bots,chatId,send:(name: string) => workspace.handle('send',{chatId,recipients:[bots[name]!],text:name})}
}

test('a review inheriting the checkout can finish before an earlier review waiting for that checkout', async t => {
  const writerStarted = Promise.withResolvers<void>(), allowWriter = Promise.withResolvers<void>()
  const reviewed: string[] = []
  const {workspace,bots,chatId,send} = await fixture(t,async (s,reviewer) => {
    if (s.reviewDelegation) {
      if (s.bot.name === 'writer') {
        writerStarted.resolve()
        await allowWriter.promise
      }
      await s.reviewDelegation.request!({botId:reviewer,task:'inspect ' + s.bot.name,mode:'review'},s.bot.id)
    } else if (s.bot.id === reviewer) reviewed.push(s.prompt.split('\n').at(-1)!)
  },true)
  workspace.db.run("INSERT INTO composer_settings(chatId,botId,permission) VALUES(?,?,'plan')",chatId,bots.reader!)
  try {
    await send('writer')
    await writerStarted.promise
    await send('reader')
    await t.waitFor(() => assert.equal(workspace.db.get(`SELECT t.status FROM tasks t JOIN group_reviews r
      ON r.reviewTaskId=t.id`)?.status,'running'),waitOptions)
    allowWriter.resolve()
    await t.waitFor(() => assert.equal(workspace.db.get("SELECT count(*) AS n FROM tasks WHERE status='done'")!.n,6),waitOptions)
    assert.deepEqual(reviewed,['inspect writer','inspect reader'])
  } finally { allowWriter.resolve() }
})

test('cancelling a review waiting for the native reviewer releases its checkout without starting a second native turn', async t => {
  const parents = new Map(['writer','reader'].map(name => [name,Promise.withResolvers<void>()]))
  const activeReview = Promise.withResolvers<void>(), finishReview = Promise.withResolvers<void>()
  const reviewed: string[] = []
  const {workspace,bots,chatId,send} = await fixture(t,async (s,reviewer) => {
    if (s.reviewDelegation) {
      await s.reviewDelegation.request!({botId:reviewer,task:'inspect ' + s.bot.name,mode:'review'},s.bot.id)
      await parents.get(s.bot.name)!.promise
    } else if (s.bot.id === reviewer) {
      reviewed.push(s.prompt)
      activeReview.resolve()
      await finishReview.promise
    }
  },false)
  try {
    await Promise.all([send('writer'),send('reader')])
    await t.waitFor(() => assert.equal(workspace.db.get('SELECT count(*) AS n FROM group_reviews')!.n,2),waitOptions)
    parents.get('writer')!.resolve()
    await activeReview.promise
    const key = chatId + '/' + bots.reviewer
    const firstTurn = workspace.nativeTurns.get(key)
    parents.get('reader')!.resolve()
    const child = workspace.db.get<{id: string}>(`SELECT r.reviewTaskId AS id FROM group_reviews r JOIN tasks p ON p.id=r.parentTaskId
      JOIN bots b ON b.id=p.botId WHERE b.name='reader'`)!
    // The second child owns its checkout and is now queued behind the first native run.
    await t.waitFor(() => assert.notEqual(workspace.nativeTurns.get(key),firstTurn),waitOptions)
    await workspace.handle('cancel',{taskId:child.id})
    await t.waitFor(() => assert.ok(!workspace.taskRuns.has(child.id)),waitOptions)
    assert.equal(reviewed.length,1)
    assert.match(reviewed[0]!,/inspect writer$/)
    assert.equal(workspace.reviews.heldCheckouts.size,0)
    finishReview.resolve()
    await t.waitFor(() => assert.equal(workspace.db.get("SELECT count(*) AS n FROM tasks WHERE status='done'")!.n,4),waitOptions)
  } finally {
    for (const parent of parents.values()) parent.resolve()
    finishReview.resolve()
  }
})
