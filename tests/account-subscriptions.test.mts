import { partial } from './fixtures/partial.mts'
import assert from 'node:assert/strict'
import test from 'node:test'
import { AccountSubscriptions } from '../desktop/account-subscriptions.mts'

test('only fresh native evidence reaches account snapshots; removed/rebound accounts discard in-flight results', async t => {
  t.mock.timers.enable({apis:['Date','setTimeout'],now:100})
  const lifetime = new AbortController()
  t.after(() => lifetime.abort())
  const seeded = {key:'invented',email:'old@example.test',plan:'pro',expiresAt:999999999}
  const rows: { id: string, provider: string, identity: string, status: 'ready' | 'login', bindingRevision?: number }[] = [
    {id:'a',provider:'codex',identity:'native:codex',status:'ready'},
    {id:'b',provider:'codex',identity:'native:codex',status:'login'},
    {id:'c',provider:'other',identity:'native:other',status:'ready'},
  ]
  const readers: (PromiseWithResolvers<typeof answer | null> & {signal: AbortSignal})[] = []
  const proofs = new AccountSubscriptions(partial({
    lifetime, notify:() => {},
    accounts:{locateSystem:async () => ({bin:'/native'})},
    db:{account:id => rows.find(row => row.id === id)!},
    adapters:{codex:{subscription:({signal}) => {
      const result = Promise.withResolvers<typeof answer | null>()
      readers.push({...result,signal})
      return result.promise
    }}},
  }))
  const snap = () => {
    const accounts = rows.map(row => ({...row,subscription:seeded}))
    proofs.attach(partial(accounts))
    return accounts.map(account => account.subscription?.plan)
  }
  const none = [undefined,undefined,undefined]
  assert.deepEqual(snap(),none)
  await Promise.resolve()
  assert.equal(readers.length,1)
  assert.deepEqual(snap(),none)
  const answer = {key:'workspace:user',email:'current@example.test',plan:'pro'}
  readers[0]!.resolve(answer)
  await Promise.all([...proofs.pending])
  assert.deepEqual(snap(),['pro',undefined,undefined])
  t.mock.timers.tick(5*60_000 + 1)
  assert.deepEqual(snap(),none)
  await Promise.resolve()
  assert.equal(readers.length,2)
  rows[0]!.bindingRevision = 1
  assert.deepEqual(snap(),none)
  await Promise.resolve()
  assert.equal(readers[1]!.signal.aborted,true)
  readers[1]!.resolve(answer)
  readers[2]!.resolve(null)
  await Promise.all([...proofs.pending])
  assert.deepEqual(snap(),none)
  assert.equal(readers.length,3)
})
