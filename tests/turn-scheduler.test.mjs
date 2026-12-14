import assert from 'node:assert/strict'
import test from 'node:test'
import { TurnScheduler } from '../desktop/turns/scheduler.mts'

const task = (id, botId = 'b') => ({id, chatId:'chat', bot:{id:botId}})
const scheduler = execute => new TurnScheduler({execute, db:{get() { return undefined }}})

test('a failed turn does not poison later work in its lane or a concurrently active recipient', async () => {
  const unblock = Promise.withResolvers()
  const calls = []
  const turns = scheduler(async ({id}) => {
    calls.push(id)
    if (id === 'one') {
      await unblock.promise
      throw new Error('cleanup failed')
    }
  })
  const first = turns.queueTask(task('one'))
  const second = turns.queueTask(task('two'))
  await turns.queueTask(task('peer', 'c'))
  assert.deepEqual(calls, ['one', 'peer'])
  unblock.resolve()
  await assert.rejects(first, /cleanup failed/)
  await second
  assert.deepEqual(calls, ['one', 'peer', 'two'])
  assert.equal(turns.taskRuns.size, 0)
  assert.equal(turns.lanes.size, 0)
})

test('a cancelled native waiter never lets a third turn overtake the current owner', async () => {
  const turns = scheduler(async () => {})
  const claim = (controller = new AbortController()) => turns.claimNativeTurn('chat','member',controller.signal)
  const first = await claim()
  const aborted = new AbortController()
  const second = claim(aborted)
  let acquired = false
  const third = claim().then(release => { acquired = true; return release })
  aborted.abort()
  await assert.rejects(second, {name:'AbortError'})
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(acquired, false)
  first()
  const release = await third
  release()
  await Promise.all(turns.nativeTurns.values())
  assert.equal(turns.nativeTurns.size, 0)
})

test('shutdown releases queued dependencies but drains the active lane before closing', async () => {
  const ready = Promise.withResolvers(), release = Promise.withResolvers()
  const calls = []
  const turns = scheduler(async ({id}) => {
    calls.push(id)
    ready.resolve()
    await release.promise
  })
  turns.queueTask(task('active'))
  await ready.promise
  const blocked = turns.queueTask(task('never'), new Promise(() => {}))
  const drain = Promise.all(turns.close())
  release.resolve()
  await Promise.all([blocked, drain])
  assert.deepEqual(calls, ['active'])
  assert.equal(turns.taskRuns.size, 0)
  assert.equal(turns.lanes.size, 0)
})
