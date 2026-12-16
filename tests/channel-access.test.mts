import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { ChannelAccess } from '../desktop/channels/access.mts'
import { jsonRequest } from '../desktop/channels/transport.mts'
import type { Database } from '../desktop/database.mts'
import { prepare, type SqlBindings } from '../desktop/sqlite.mts'

function setup(t: TestContext) {
  const native = new DatabaseSync(':memory:')
  t.after(() => native.close())
  native.exec("CREATE TABLE channels(id TEXT PRIMARY KEY); INSERT INTO channels VALUES('discord'),('telegram')")
  const db: Pick<Database, 'db' | 'get' | 'run'> = {
    db: native,
    run: (q, ...args) => prepare(native, q).run(...args),
    get: <T extends object>(q: string, ...args: SqlBindings) => prepare<T>(native, q).get(...args),
  }
  return new ChannelAccess(db as Database)
}

test('a damaged saved policy denies delivery until the owner fixes it', t => {
  const access = setup(t)
  const event = {sender:'owner', room:'room', group:false, paired:true}
  for (const policy of ['{', 'null', '{"dmPolicy":"open"}', '{"dmPolicy":"pairing","allowFrom":[],"groups":[1]}']) {
    access.db.run("INSERT OR REPLACE INTO channel_policies VALUES('discord',?)",policy)
    assert.equal(access.decision('discord',event),'deny')
    assert.equal(access.decision('discord',{...event,group:true}),'deny')
    assert.equal(access.db.get("SELECT policy FROM channel_policies")?.policy,policy)
  }
  const previous = access.read('discord')
  access.save('discord',{...previous,dmPolicy:'pairing'},previous)
  assert.equal(access.decision('discord',event),'allow')
})

test('changing a returned channel policy or the original form cannot modify cached decisions', t => {
  const access = setup(t)
  const policy = access.read('discord')
  policy.groups.push({room:'room',requireMention:true,allowFrom:[]})
  policy.delivery.mentionPatterns.push('triage')
  access.save('discord', policy)
  policy.delivery.mentionPatterns.length = 0
  access.read('discord').groups.length = 0
  const stored = access.read('discord')
  assert.deepEqual(stored.delivery.mentionPatterns, ['triage'])
  assert.equal(stored.groups.length, 1)
  assert.equal(access.decision('discord', {group:true,room:'room',sender:'alice',paired:false,text:'triage'}),'allow')
})

test('edited channel policy rejects stale windows and invalid patterns, credentials cascade deletes grants', t => {
  const access = setup(t)
  const first = access.read('discord')
  const event = { sender:'alice', room:'community', group:true, paired:false, mentioned:false, text:'review @triage' }
  assert.equal(access.decision('discord',event),'deny')
  assert.equal(access.decision('discord',{ ...event, paired:true }),'allow')
  const policy = { ...first, groups:[{ room:'community', allowFrom:['alice'], requireMention:true }],
    delivery:{ ...first.delivery, mentionPatterns:['@triage\\b'] } }
  access.save('discord',policy,first)
  assert.equal(access.decision('discord',event),'allow')
  assert.equal(access.decision('discord',{ ...event,text:'review' }),'deny')
  assert.equal(access.decision('discord',{ ...event,sender:'bob' }),'deny')
  assert.throws(() => access.save('discord',first,first), /其他窗口/)
  assert.throws(() => access.save('discord',{ ...policy, delivery:{ ...policy.delivery, mentionPatterns:['['] } }), /规则无效/)
  assert.deepEqual(access.read('discord'),policy)
  access.db.run('DELETE FROM channels WHERE id=?','discord')
  assert.deepEqual(access.read('discord'),first)
})

test('Discord disabled applies to guilds, other platforms keep registered groups when DMs are disabled', t => {
  const access = setup(t)
  for (const id of ['discord','telegram']) {
    const policy = { ...access.read(id), dmPolicy:'disabled' as const, groups:[{ room:'one', requireMention:false, allowFrom:[] }] }
    access.save(id,policy)
    assert.equal(access.decision(id,{ room:'one', group:true, sender:'alice', paired:false }), id === 'discord' ? 'deny' : 'allow')
    assert.equal(access.decision(id,{ room:'one', group:false, sender:'alice', paired:true }), 'deny')
  }
})

test('a grant revoked during a platform rate-limit delay prevents a second submission', async t => {
  let requests = 0
  t.mock.method(globalThis,'fetch', async () => {
    requests++
    return Response.json({ retry_after: 0.01 },{ status:429 })
  })
  const request = jsonRequest('https://example.invalid', { retry429:true, beforeSend() {
    if (requests) throw new Error('revoked')
  } })
  await assert.rejects(request,/revoked/)
  assert.equal(requests,1)
})
