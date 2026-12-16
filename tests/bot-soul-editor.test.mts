import type { Invoke, Payload } from '../shared/ipc.mts'
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { botFiles, saveBotFiles } from '../desktop/bot-files.mts'
import { createSoulEditor, soulStats } from '../src/bot-soul-editor.mts'

async function open(t: TestContext, intercept?: (method: string, run: () => object) => unknown) {
  const home = mkdtempSync(join(tmpdir(), 'boteam-soul-editor-'))
  t.after(() => rmSync(home, { recursive:true, force:true }))
  const soul = join(home, 'SOUL.md')
  const memory = join(home, 'MEMORY.md')
  writeFileSync(soul, '# Willow\n')
  writeFileSync(memory, 'private')
  const invoke = async (method: string, payload: Payload<'botSaveFiles'>) => {
    assert.equal(payload.id, 'willow')
    const run = () => {
      if (method === 'botFiles') return botFiles(home)
      if (method === 'botPreviewSoul') return { soul:'# Proposal', revision:botFiles(home).revision }
      assert.equal(method, 'botSaveFiles')
      assert.deepEqual(Object.keys(payload).sort(), ['id', 'revision', 'soul'])
      return saveBotFiles(home, payload)
    }
    return intercept ? intercept(method, run) : run()
  }
  const editor = createSoulEditor('willow', invoke as Invoke)
  await editor.refresh()
  return { editor, soul, memory, read:() => readFileSync(soul, 'utf8') }
}

test('Soul stats follow newline and whitespace counts, including the final empty line', () => {
  assert.deepEqual(soulStats(''), { lines:0, words:0 })
  assert.deepEqual(soulStats('# Willow\n\n## How I work\n- 直接回复\n'), { lines:5, words:8 })
})

test('An unrelated memory write does not prevent autosaving SOUL.md or overwrite MEMORY.md', async t => {
  const { editor, memory, read } = await open(t)
  editor.edit('My edit')
  writeFileSync(memory, 'changed separately')
  assert.equal(await editor.save(), true)
  assert.equal(read(), 'My edit')
  assert.equal(readFileSync(memory, 'utf8'), 'changed separately')
  assert.equal(editor.snapshot().dirty, false)
})

test('An outside edit refreshes a clean reader, but conflicts preserve both versions until resolved', async t => {
  const { editor, soul, read } = await open(t)
  writeFileSync(soul, 'Latest')
  await editor.refresh()
  assert.equal(editor.snapshot().draft, 'Latest')
  editor.edit('Mine')
  writeFileSync(soul, 'Theirs')
  assert.equal(await editor.save(), false)
  assert.equal(editor.snapshot().draft, 'Mine')
  assert.equal(editor.snapshot().conflict, true)
  assert.equal(read(), 'Theirs')
  editor.restore()
  assert.equal(editor.snapshot().draft, 'Theirs')
  editor.edit('Mine instead')
  writeFileSync(soul, 'Newer')
  await editor.refresh()
  assert.equal(await editor.save(), false)
  assert.equal(read(), 'Newer')
  assert.equal(await editor.save({ keepMine:true }), true)
  assert.equal(read(), 'Mine instead')
})

test('Choosing keep mine must not silently overwrite a newer third version', async t => {
  const { editor, soul, read } = await open(t)
  editor.edit('First')
  writeFileSync(soul, 'Second')
  await editor.refresh()
  writeFileSync(soul, 'Third')
  assert.equal(await editor.save({ keepMine:true }), false)
  assert.equal(editor.snapshot().conflict, true)
  assert.equal(read(), 'Third')
})

test('Suggestions are a review draft until explicitly accepted, including after manual edits', async t => {
  const { editor, read } = await open(t)
  await editor.suggest()
  assert.equal(editor.snapshot().draft, '# Proposal')
  editor.edit('# Edited proposal')
  assert.equal(await editor.save(), false)
  assert.equal(read(), '# Willow\n')
  editor.restore()
  assert.equal(editor.snapshot().draft, '# Willow\n')
  await editor.suggest()
  assert.equal(await editor.save({ accept:true }), true)
  assert.equal(read(), '# Proposal')
  assert.equal(editor.snapshot().suggested, false)
})

test('A slow write followed by another blur serializes the latest edit', async t => {
  const gate = Promise.withResolvers<void>()
  let writes = 0
  const { editor, read } = await open(t, async (method: string, run) => {
    if (method === 'botSaveFiles' && ++writes === 1) await gate.promise
    return run()
  })
  editor.edit('First')
  const pending = editor.save()
  editor.edit('Second')
  const final = editor.save()
  gate.resolve()
  await Promise.all([pending, final])
  assert.equal(writes, 2)
  assert.equal(read(), 'Second')
  assert.equal(editor.snapshot().dirty, false)
})

test('A late read does not undo newer edits, failed writes retain a retryable draft', async t => {
  const gate = Promise.withResolvers<void>()
  let reads = 0, failed = false
  const { editor, read } = await open(t, async (method: string, run) => {
    if (method === 'botFiles' && ++reads === 2) {
      const stale = run()
      await gate.promise
      return stale
    }
    if (method === 'botSaveFiles' && !failed) {
      failed = true
      throw new Error('No space')
    }
    return run()
  })
  const late = editor.refresh()
  editor.edit('Retry me')
  assert.equal(await editor.save(), false)
  assert.equal((editor.snapshot().error as Error).message, 'No space')
  assert.equal(editor.snapshot().draft, 'Retry me')
  assert.equal(await editor.save(), true)
  gate.resolve()
  await late
  assert.equal(read(), 'Retry me')
  assert.equal(editor.snapshot().draft, 'Retry me')
  assert.equal(editor.snapshot().error, null)
})

test('Focus refresh waits for a second queued save before reading from disk', async t => {
  const first = Promise.withResolvers<void>(), second = Promise.withResolvers<void>(), late = Promise.withResolvers<void>()
  let writes = 0, reads = 0
  const { editor, read } = await open(t, async (method: string, run) => {
    if (method === 'botSaveFiles') await (++writes === 1 ? first.promise : second.promise)
    const result = run()
    if (method === 'botFiles' && ++reads > 1) await late.promise
    return result
  })
  editor.edit('First')
  const one = editor.save()
  editor.edit('Final')
  const two = editor.save()
  const focus = editor.refresh()
  first.resolve()
  await one
  second.resolve()
  await two
  late.resolve()
  await focus
  assert.equal(read(), 'Final')
  assert.equal(editor.snapshot().draft, 'Final')
})
