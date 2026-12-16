import { partial } from './fixtures/partial.mts'
import assert from 'node:assert/strict'
import test from 'node:test'
import { TurnScheduler } from '../desktop/turns/scheduler.mts'

const task = (id: string, botId = 'b') => ({id, chatId:'chat', bot:{id:botId}})
type SchedulerOptions = ConstructorParameters<typeof TurnScheduler>[0]
const scheduler = (execute: SchedulerOptions['execute']) => new TurnScheduler(partial({execute, db:{get() { return undefined }}}))

test('a failed turn does not poison later work in its lane or a concurrently active recipient', async () => {
  const unblock = Promise.withResolvers<void>()
  const calls: string[] = []
  const turns = scheduler(async ({id}) => {
    calls.push(id)
    if (id === 'one') {
      await unblock.promise
      throw new Error('cleanup failed')
    }
  })
  const first = turns.queueTask(partial(task('one')))
  const second = turns.queueTask(partial(task('two')))
  await turns.queueTask(partial(task('peer', 'c')))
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
  const ready = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
  const calls: string[] = []
  const turns = scheduler(async ({id}) => {
    calls.push(id)
    ready.resolve()
    await release.promise
  })
  turns.queueTask(partial(task('active')))
  await ready.promise
  const blocked = turns.queueTask(partial(task('never')), new Promise(() => {}))
  const drain = Promise.all(turns.close())
  release.resolve()
  await Promise.all([blocked, drain])
  assert.deepEqual(calls, ['active'])
  assert.equal(turns.taskRuns.size, 0)
  assert.equal(turns.lanes.size, 0)
})
