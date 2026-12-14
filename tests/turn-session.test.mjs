import assert from 'node:assert/strict'
import test from 'node:test'
import { openSession, releaseSession } from '../desktop/turns/session.mts'

const task = {id:'child', chatId:'team', bot:{id:'member'}, account:{id:'a', provider:'codex'}, permission:'read-only'}
function fixture(relation, overrides) {
  const released = []
  const ctx = {
    db: { get() {}, required() { return {kind:'group'} } },
    reviews: {
      relation: () => relation,
      takeCheckout() {},
      finishDirectory(_id, directory) { directory?.release?.() },
    },
    botDelegations: { relation() {} },
    composer: { member: () => ({accountId:'a'}) },
    groupDirectory: async () => ({cwd:'/work', release:() => released.push('checkout')}),
    claimNativeTurn: async () => () => released.push('native'),
    ...overrides,
  }
  const state = {controller:new AbortController()}
  const lease = {}
  return {state, released, open:() => openSession(ctx, task, state, lease), release:() => releaseSession(ctx, task.id, lease)}
}

test('a mismatched worker checkout fails preflight and releases its lease before entering the native FIFO', async () => {
  const session = fixture({childId:'child', parentStatus:'done', workerCwd:'/old', mode:'task'})
  try {
    await assert.rejects(session.open(), /工作树已变更/)
  } finally { session.release() }
  assert.deepEqual(session.released, ['checkout'])
})

test('cancellation at the end of the native queue releases both reservations without binding a session', async () => {
  const session = fixture(undefined, {
    async claimNativeTurn() {
      session.state.controller.abort()
      return () => session.released.push('native')
    },
  })
  try {
    await assert.rejects(session.open(), {name:'AbortError'})
  } finally { session.release() }
  assert.deepEqual(session.released, ['native','checkout'])
  assert.equal(session.state.cwd, undefined)
})
