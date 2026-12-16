import assert from 'node:assert/strict'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { botFiles, saveBotFiles } from '../desktop/bot-files.mts'

function setup(t: TestContext) {
  const dir = fs.mkdtempSync(join(tmpdir(), 'boteam-private-write-'))
  t.after(() => {
    t.mock.restoreAll()
    syncBuiltinESMExports()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  fs.writeFileSync(join(dir, 'SOUL.md'), 'before')
  fs.writeFileSync(join(dir, 'MEMORY.md'), 'old')
  const original = botFiles(dir)
  return { dir, original, save: () => saveBotFiles(dir, { revision: original.revision, soul: 'after', memory: 'new' }) }
}

test('a failed write does not leave private text in the bot folder or publish the other edit', t => {
  const { dir, original, save } = setup(t)
  const write = fs.writeFileSync
  t.mock.method(fs, 'writeFileSync', (file: string, content: string, ...rest: [fs.WriteFileOptions?]) => {
    if (content === 'new') {
      write(file, 'partial', ...rest)
      throw Object.assign(new Error('out of space'), { code: 'ENOSPC' })
    }
    return write(file, content, ...rest)
  })
  syncBuiltinESMExports()
  assert.throws(save, { code: 'ENOSPC' })
  assert.deepEqual(botFiles(dir), original)
  assert.deepEqual(fs.readdirSync(dir).sort(), ['MEMORY.md', 'SOUL.md'])
})

test('a second rename failure restores the first file and preserves the primary error', t => {
  const { dir, original, save } = setup(t)
  const rename = fs.renameSync
  t.mock.method(fs, 'renameSync', (from: string, to: string) => {
    if (to === join(dir, 'MEMORY.md')) throw new Error('rename failed')
    rename(from, to)
  })
  syncBuiltinESMExports()
  assert.throws(save, /rename failed/)
  assert.deepEqual(botFiles(dir), original)
  assert.deepEqual(fs.readdirSync(dir).sort(), ['MEMORY.md', 'SOUL.md'])
})

test('rollback retains the exact pre-edit bytes from a non-UTF-8 editor', t => {
  const { dir } = setup(t)
  const path = join(dir, 'SOUL.md')
  const raw = Buffer.from([0xfe, 0xff, 0x30])
  fs.writeFileSync(path, raw)
  const { revision } = botFiles(dir)
  const rename = fs.renameSync
  t.mock.method(fs, 'renameSync', (from: string, to: string) => {
    if (to === join(dir, 'MEMORY.md')) throw new Error('second file locked')
    rename(from, to)
  })
  syncBuiltinESMExports()
  assert.throws(() => saveBotFiles(dir, { revision, soul: 'after', memory: 'new' }), /second file locked/)
  assert.deepEqual(fs.readFileSync(path), raw)
})

test('rollback does not overwrite a concurrent edit to the published file', t => {
  const { dir, save } = setup(t)
  const rename = fs.renameSync
  t.mock.method(fs, 'renameSync', (from: string, to: string) => {
    if (to === join(dir, 'MEMORY.md')) {
      fs.writeFileSync(join(dir, 'SOUL.md'), 'another author')
      throw new Error('locked')
    }
    rename(from, to)
  })
  syncBuiltinESMExports()
  assert.throws(save, /locked/)
  assert.equal(botFiles(dir).soul, 'another author')
  assert.deepEqual(fs.readdirSync(dir).sort(), ['MEMORY.md', 'SOUL.md'])
})

test('changes to the second file during publication are retained and the first edit rolls back', t => {
  const { dir, save } = setup(t)
  const rename = fs.renameSync
  let replaced = false
  t.mock.method(fs, 'renameSync', (from: string, to: string) => {
    rename(from, to)
    if (to === join(dir, 'SOUL.md') && !replaced) {
      replaced = true
      fs.writeFileSync(join(dir, 'MEMORY.md'), 'external revision')
    }
  })
  syncBuiltinESMExports()
  assert.throws(save, /替换|更新/)
  assert.equal(botFiles(dir).soul, 'before')
  assert.equal(botFiles(dir).memory, 'external revision')
  assert.deepEqual(fs.readdirSync(dir).sort(), ['MEMORY.md', 'SOUL.md'])
})

test('a fresh external edit to the first file stops the second publication', t => {
  const { dir, save } = setup(t)
  const rename = fs.renameSync
  t.mock.method(fs, 'renameSync', (from: string, to: string) => {
    rename(from, to)
    if (to === join(dir, 'SOUL.md')) fs.writeFileSync(to, 'another author')
  })
  syncBuiltinESMExports()
  assert.throws(save, /替换|更新/)
  assert.equal(botFiles(dir).soul, 'another author')
  assert.equal(botFiles(dir).memory, 'old')
})
