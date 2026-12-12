import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Workspace } from '../desktop/workspace.mjs'
import { codexUsageStop } from '../desktop/adapters/usage-limit-stop.mjs'

const fact = '我偏好用表格看报告。'

async function setup(t, outcomes, { text = fact, args = { action: 'add', fact }, seeds = [] } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'boteam-memory-quota-'))
  const thread = 'memory-fixture-thread'
  const resumedWithMemory = []
  let attempt = 0
  const adapter = {
    permissionModes: ['default', 'full', 'read-only'],
    async run({ emit, itemTool, prompt, threadId }) {
      emit({ type: 'identity', key: 'fixture', value: 'Fixture' })
      emit({ type: 'session', value: threadId || thread })
      if (attempt === 0) {
        const memory = itemTool.companions.find(tool => tool.definition.name === 'bot_memory')
        assert.deepEqual(memory.call(args), { staged: true })
      } else {
        assert.equal(threadId, thread)
        assert.equal(prompt, 'Continue where you left off.')
        resumedWithMemory.push(Boolean(itemTool?.companions.some(tool => tool.definition.name === 'bot_memory')))
      }
      const outcome = outcomes[attempt++]
      if (outcome === 'quota')
        throw codexUsageStop('usageLimitExceeded', '', [{ remainingPercent: 0, resetsAt: Date.now() + 3_600_000 }])
      if (outcome === 'failed') throw new Error('Fixture continuation failed')
      emit({ type: 'text', value: 'Done' })
    },
  }
  const open = () => new Workspace({ root, adapters: { codex: adapter } })
  let ws = open()
  t.after(async () => {
    await ws.close()
    await rm(root, { recursive: true, force: true })
  })
  ws.db.run("INSERT INTO accounts(id,provider,identity,info) VALUES('a','codex','fixture',?)", JSON.stringify({ status: 'ready' }))
  const botId = await ws.handle('createBot', { accountId: 'a', name: 'Pear' })
  const chatId = await ws.handle('botHome', { id: botId })
  const files = () => ws.botProfiles.files(botId)
  const memory = () => files().memory
  const save = next => ws.handle('botSaveFiles', { id: botId, memory: next, revision: files().revision })
  if (seeds.length) await save(memory() + seeds.map(seed => '- ' + seed + '\n').join(''))
  const before = memory()
  const drain = async () => {
    while (ws.lanes.size) await Promise.all([...ws.lanes.values()])
  }
  const messageId = await ws.handle('send', { chatId, recipients: [botId], text, permission: 'full' })
  await drain()
  const taskId = ws.db.get('SELECT id FROM tasks WHERE messageId=?', messageId).id
  const task = () => ws.db.get('SELECT status,error,events FROM tasks WHERE id=?', taskId)
  const checkpoint = () => ws.db.get('SELECT context FROM usage_limit_runs WHERE taskId=?', taskId).context
  const receipts = () => JSON.parse(task().events).filter(event => event.kind === 'memoryReceipt')
  const resume = async () => {
    await ws.handle('continueUsageLimit', { taskId })
    await drain()
  }
  const restart = async () => {
    await ws.close()
    ws = open()
  }
  const configure = autoLearn => ws.handle('botConfigure', { id: botId, tidyUp: { autoLearn } })
  const readOnly = () => ws.handle('setComposerSettings', { chatId, botId, permission: 'read-only' })
  assert.equal(task().status, 'quota', task().error)
  assert.equal(memory(), before)
  assert.deepEqual(receipts(), [])
  return { before, checkpoint, configure, memory, readOnly, receipts, restart, resume, resumedWithMemory, save, task }
}

test('staged owner preference survives restart and repeated quota cuts, then saves once', async t => {
  const { before, checkpoint, memory, receipts, restart, resume, task } = await setup(t, ['quota', 'quota', 'done'])
  assert.ok(JSON.parse(checkpoint()).memory)
  assert.ok(!checkpoint().includes(fact))
  await restart()
  await resume()
  assert.equal(task().status, 'quota')
  assert.equal(memory(), before)
  assert.deepEqual(receipts(), [])
  await resume()
  assert.equal(task().status, 'done')
  assert.equal(memory(), before + '- [自动记忆] ' + fact + '\n')
  assert.deepEqual(receipts().map(event => event.memory.added), [[fact]])
  assert.equal(JSON.parse(checkpoint()).memory, undefined)
})

test('a staged automatic preference stays excluded after opt-out and re-enabling between quota attempts', async t => {
  const { before, configure, memory, receipts, resume, resumedWithMemory, task } = await setup(t, ['quota', 'done'])
  await configure(false)
  await configure(true)
  await resume()
  assert.equal(task().status, 'done')
  assert.equal(memory(), before)
  assert.deepEqual(receipts(), [])
  assert.deepEqual(resumedWithMemory, [false])
})

test('a failed quota continuation does not commit or acknowledge staged memory', async t => {
  const { before, checkpoint, memory, receipts, resume, task } = await setup(t, ['quota', 'failed'])
  await resume()
  assert.equal(task().status, 'failed')
  assert.equal(task().error, 'Fixture continuation failed')
  assert.equal(memory(), before)
  assert.deepEqual(receipts(), [])
  assert.equal(JSON.parse(checkpoint()).memory, undefined)
})

test('switching the chat to read-only before continuation discards the staged update', async t => {
  const { before, memory, readOnly, receipts, resume, resumedWithMemory, task } = await setup(t, ['quota', 'done'])
  await readOnly()
  await resume()
  assert.equal(task().status, 'done')
  assert.equal(memory(), before)
  assert.deepEqual(receipts(), [])
  assert.deepEqual(resumedWithMemory, [false])
})

test('an unrelated owner write does not invalidate a staged correction', async t => {
  const replacement = '我偏好用列表看报告。'
  const unrelated = '此项目默认使用 pnpm。'
  const { before, memory, receipts, resume, save, task } = await setup(t, ['quota', 'done'], {
    text: '请把记忆「' + fact + '」改为「' + replacement + '」',
    args: { action: 'replace', fact, replacement },
    seeds: [fact],
  })
  await save(before + '- ' + unrelated + '\n')
  await resume()
  assert.equal(task().status, 'done')
  assert.equal(memory(), before.replace(fact, replacement) + '- ' + unrelated + '\n')
  assert.deepEqual(receipts().map(event => event.memory.added), [[replacement]])
})

test('a newer deletion during quota wait prevents a staged preference from returning', async t => {
  const { before, memory, receipts, resume, save, task } = await setup(t, ['quota', 'done'])
  await save(before + '- ' + fact + '\n')
  await save(before)
  await resume()
  assert.equal(task().status, 'done')
  assert.equal(memory(), before)
  assert.ok(!receipts().some(event => event.memory?.added.includes(fact)))
  assert.equal(receipts()[0]?.status, 'conflict')
})
