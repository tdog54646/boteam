import assert from 'node:assert/strict'
import test from 'node:test'
import { readServiceAccounts } from '../src/botServices.ts'
import { requestSequence } from '../src/requestSequence.ts'

const ready = { hasKey: true, hasSession: true, pending: false }
const account = { id: 'sample' }

test('a replaced connector read cannot start another IPC request or show stale status', async () => {
  const reads = requestSequence(), pending = Promise.withResolvers()
  const calls = [], visible = []
  const old = readServiceAccounts(method => {
    calls.push(method)
    return pending.promise
  }, reads.begin(), status => visible.push(status))
  const fresh = await readServiceAccounts(async method => method === 'status' ? ready : [account],
    reads.begin(), status => visible.push(status))
  pending.resolve({ ...ready, pending: true })
  assert.equal(await old, undefined)
  assert.deepEqual(calls, ['status'])
  assert.deepEqual(visible, [ready])
  assert.deepEqual(fresh, { status: ready, accounts: [account] })
})

test('leaving while accounts load cancels the pending status check and suppresses late errors', async () => {
  for (const fail of [true, false]) {
    const reads = requestSequence(), pending = Promise.withResolvers(), sent = Promise.withResolvers()
    let count = 0
    const result = readServiceAccounts(async method => {
      count++
      if (method === 'status') return { ...ready, pending: true }
      sent.resolve()
      return pending.promise
    }, reads.begin(), () => {})
    await sent.promise
    reads.cancel()
    if (fail) pending.reject(Error('closed'))
    else pending.resolve([account])
    assert.equal(await result, undefined)
    assert.equal(count, 2)
  }
})

test('a session that disappears during sign-in never publishes the old account list', async () => {
  const states = [{ ...ready, pending: true }, { ...ready, hasSession: false }]
  const result = await readServiceAccounts(async method => method === 'status' ? states.shift() : [account],
    requestSequence().begin(), () => {})
  assert.equal(result.status.hasSession, false)
  assert.deepEqual(result.accounts, [])
})

test('current service errors still reach the caller, and unconfigured accounts skip the remote list', async () => {
  const reads = requestSequence()
  await assert.rejects(readServiceAccounts(async () => { throw Error('unavailable') }, reads.begin(), () => {}), /unavailable/)
  const status = { hasKey: false }
  const result = await readServiceAccounts(method => { assert.equal(method, 'status'); return status }, reads.begin(), () => {})
  assert.deepEqual(result, { status, accounts: [] })
})
