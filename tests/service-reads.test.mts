import type { ServiceReplies, ServiceStatus } from '../shared/contracts/services.mts'
import assert from 'node:assert/strict'
import test from 'node:test'
import { readServiceAccounts, type ServiceCall } from '../src/botServices.ts'
import { requestSequence } from '../src/requestSequence.ts'

// These fixtures exercise only the two reads used by the settings panel.
type AccountRead = (method: 'status' | 'accounts') => Promise<ServiceStatus | ServiceReplies['accounts']>
function readAccounts(action: AccountRead, current: () => boolean, showStatus: (status: ServiceStatus) => void) {
  return readServiceAccounts(action as ServiceCall, current, showStatus)
}

const ready: ServiceStatus = { hasKey: true, hasSession: true, pending: null, tools: [], waits: [] }
const account = { id: 'sample', app: 'sample', label: 'Sample', status: 'active' }

test('a replaced connector read cannot start another IPC request or show stale status', async () => {
  const reads = requestSequence(), pending = Promise.withResolvers<ServiceStatus>()
  const calls: string[] = [], visible: ServiceStatus[] = []
  const old = readAccounts(method => {
    calls.push(method)
    return pending.promise
  }, reads.begin(), status => visible.push(status))
  const fresh = await readAccounts(async method => method === 'status' ? ready : [account],
    reads.begin(), status => visible.push(status))
  pending.resolve({ ...ready, pending: 'sample' })
  assert.equal(await old, undefined)
  assert.deepEqual(calls, ['status'])
  assert.deepEqual(visible, [ready])
  assert.deepEqual(fresh, { status: ready, accounts: [account] })
})

test('leaving while accounts load cancels the pending status check and suppresses late errors', async () => {
  for (const fail of [true, false]) {
    const reads = requestSequence(), pending = Promise.withResolvers<ServiceReplies['accounts']>(), sent = Promise.withResolvers<void>()
    let count = 0
    const result = readAccounts(async method => {
      count++
      if (method === 'status') return { ...ready, pending: 'sample' }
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
  const states = [{ ...ready, pending: 'sample' }, { ...ready, hasSession: false }]
  const result = await readAccounts(async method => method === 'status' ? states.shift()! : [account],
    requestSequence().begin(), () => {})
  assert.equal(result!.status.hasSession, false)
  assert.deepEqual(result!.accounts, [])
})

test('current service errors still reach the caller, and unconfigured accounts skip the remote list', async () => {
  const reads = requestSequence()
  await assert.rejects(readAccounts(async () => { throw Error('unavailable') }, reads.begin(), () => {}), /unavailable/)
  const status = { ...ready, hasKey: false, hasSession: false }
  const result = await readAccounts(async method => { assert.equal(method, 'status'); return status }, reads.begin(), () => {})
  assert.deepEqual(result, { status, accounts: [] })
})
