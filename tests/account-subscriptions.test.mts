import { partial } from './fixtures/partial.mts'
import assert from 'node:assert/strict'
import test from 'node:test'
import { AccountSubscriptions, currentPayer } from '../desktop/account-subscriptions.mts'
import type { Account } from '../shared/contracts/accounts.mts'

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

test('native usage and a display address do not establish a payer or survive a binding change',async t=>{
  const lifetime=new AbortController()
  t.after(()=>lifetime.abort())
  const account: Account={id:'native',provider:'antigravity',identity:'native:antigravity',source:'/home',bin:'/agy',
    bindingRevision:0,status:'ready',loginState:'native',note:''}
  const recorded:string[]=[]
  const release=Promise.withResolvers<void>()
  const started=Promise.withResolvers<void>()
  const proofs = new AccountSubscriptions(partial({
    lifetime,notify:()=>{},
    accounts:{locateSystem:async()=>({bin:account.bin,source:account.source}),updating:new Set<string>()},
    composer:{recordQuota:(id,value)=>{recorded.push(id+':'+value?.model);return null}},
    db:{account:()=>account},
    adapters:{antigravity:{subscription:async({reportUsage,reportEmail})=>{
      const report={scope:'model' as const,model:'Gemini Models',windows:[{minutes:300,remainingPercent:37}]}
      reportUsage?.(report)
      started.resolve()
      await release.promise
      reportEmail?.('native@example.test')
      return null
    }}},
  }))
  const snap = () => {
    const rows=[{...account}]
    proofs.attach(rows)
    return rows[0]!
  }
  assert.equal(snap().nativeLogin,undefined)
  await started.promise
  assert.deepEqual(recorded,['native:Gemini Models'])
  release.resolve()
  await Promise.all([...proofs.pending])
  assert.equal(snap().nativeLogin?.email,'native@example.test')
  assert.equal(snap().subscription,undefined)
  assert.equal(currentPayer(proofs,account.id),undefined)
  account.bindingRevision++
  assert.equal(snap().nativeLogin,undefined)
  proofs.attach([])
  await Promise.all([...proofs.pending])
  assert.equal(proofs.entries.size,0)
  assert.equal(recorded.length,1)
})
