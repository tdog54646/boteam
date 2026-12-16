import type { Submission } from '../shared/chat-commands.mts'
import type { StoredAccount } from '../desktop/rows.mts'
import type { EnqueuedMessage, EnqueueOptions } from '../desktop/workspace-types.mts'
import { partial, type FixtureFields } from './fixtures/partial.mts'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { Database } from '../desktop/database.mts'
import { sendDraft } from '../desktop/turns/drafts.mts'
import { enqueueMessages } from '../desktop/turns/submission.mts'

async function batch(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'boteam-batch-'))
  const db = new Database(root)
  t.after(async () => {
    db.db.close()
    await rm(root, {recursive:true, force:true})
  })
  db.db.exec('CREATE TEMP TABLE receipts(id TEXT)')
  const deliveries: {id: string; after?: Promise<unknown>; independent?: boolean; stored: string[]}[] = [], changes: string[] = []
  const stored = () => db.all<{id: string}>('SELECT id FROM receipts ORDER BY rowid').map(row => row.id)
  const context = {
    db,
    prepare({chatId, recipients}: Submission, options?: EnqueueOptions) {
      db.run('INSERT INTO receipts(id) VALUES(?)',chatId)
      if (chatId === 'reject') throw new Error('invalid delivery')
      return {
        messageId:chatId, orderedChatId:!options?.delivery && chatId,
        delivery:options?.delivery, tasks:recipients!.map(id => ({id})),
      }
    },
    forget: (id: string) => changes.push('forget ' + id),
    chatBarrier: async (id: string) => id,
    queueTask({id}: {id: string}, after?: Promise<unknown>, independent?: boolean) {
      assert.equal(db.db.isTransaction, false)
      deliveries.push({id, after, independent, stored:stored()})
    },
    notify: () => changes.push('notify'),
    wakePeers: () => changes.push('wake'),
  }
  return {submit: (entries: FixtureFields<EnqueuedMessage[]>) => enqueueMessages(partial(context), partial(entries)), stored, deliveries, changes, db}
}

test('failing a later entry rolls back the complete batch including before hooks with no work scheduled', async t => {
  const {db, submit, stored, deliveries, changes} = await batch(t)
  const before = () => db.run("INSERT INTO receipts(id) VALUES('created chat')")
  assert.throws(() => submit([
    {submission:{chatId:'first', recipients:['a']}, options:{before}},
    {submission:{chatId:'reject', recipients:['b']}},
  ]), /invalid delivery/)
  assert.deepEqual(stored(), [])
  assert.deepEqual(deliveries, [])
  assert.deepEqual(changes, [])
})

test('every recipient sees the committed batch and co-invitees share one history barrier', async t => {
  const {submit, deliveries, changes} = await batch(t)
  const after = Promise.resolve('parent')
  const ids = submit([
    {submission:{chatId:'first', recipients:['a','b']}},
    {submission:{chatId:'second', recipients:['c']}, options:{delivery:{after, independentLane:true}}},
  ])
  assert.deepEqual(ids, ['first','second'])
  assert.deepEqual(deliveries.map(d => d.id), ['a','b','c'])
  for (const delivery of deliveries) assert.deepEqual(delivery.stored, ids)
  assert.equal(deliveries[0]!.after, deliveries[1]!.after)
  assert.equal(await deliveries[0]!.after, 'first')
  assert.equal(deliveries[2]!.after, after)
  assert.equal(deliveries[2]!.independent, true)
  assert.deepEqual(changes, ['forget first','forget second','notify','wake'])
})

test('two concurrent first sends acknowledge one durable draft and reject a changed retry', async () => {
  const gate = Promise.withResolvers<void>()
  const draft = {kind:'direct' as const, members:['b'], id:crypto.randomUUID()}
  const input = {draft, text:'Hello', recipients:['b']}
  let digest: string | undefined, checks = 0, commits = 0
  const ctx = {
    db:{get:() => digest ? {digest} : undefined, account:() => ({identity:'a'})},
    members:() => [{id:'b', accountId:'a'}],
    accounts:{current:async (account: StoredAccount) => {
      if (++checks === 1) await gate.promise
      return account
    }},
    catalogKey:(account: StoredAccount) => account.identity,
    lifetime:new AbortController().signal,
    send(submission: Submission, _goal: unknown, _slash: unknown, first: EnqueueOptions['first']) {
      assert.ok(first)
      assert.equal(submission.chatId, draft.id)
      commits++
      digest = first.digest
      first.apply()
    },
  }
  const pending = sendDraft(partial(ctx), input)
  const committed = await sendDraft(partial(ctx), input)
  gate.resolve()
  assert.deepEqual(await pending, committed)
  await assert.rejects(sendDraft(partial(ctx), {...input, text:'Different'}), /未发送/)
  assert.equal(checks, 2)
  assert.equal(commits, 1)
})

test('a changed account binding prevents all draft settings and messages from committing', async () => {
  const draft = {kind:'direct' as const, members:['b'], id:crypto.randomUUID()}
  let identity = 'before'
  const ctx = {
    db:{get() {}, account:() => ({identity})},
    members:() => [{id:'b', accountId:'a'}],
    accounts:{current:async (account: StoredAccount) => account},
    composer:{prepare:async () => {
      identity = 'after'
      return () => assert.fail('settings committed')
    }},
    catalogKey:(account: StoredAccount) => account.identity,
    lifetime:new AbortController().signal,
    send:() => assert.fail('message committed'),
  }
  await assert.rejects(sendDraft(partial(ctx), {draft, text:'Hello', settings:{b:{model:'x'}}}), /账号配置已变化/)
})
