import { partial } from './fixtures/partial.mts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { replyBuffer } from '../desktop/reply-buffer.mts'
import { redact, redactParts } from '../desktop/native.mts'

test('redaction is independent of the split point, including empty ranges and multiple rules', () => {
  const value = '🙂 api_key: example\nBearer sample\n-----BEGIN PRIVATE KEY-----\nmock\n-----END PRIVATE KEY-----\nend'
  const expected = redact(value)
  for (let i = 0; i <= value.length; i++) {
    const input = ['', value.slice(0, i), '', value.slice(i, i + 4), value.slice(i + 4), '']
    const parts = redactParts(input)
    assert.equal(parts.length, input.length)
    assert.equal(parts.join(''), expected)
    assert.equal(parts[2], '')
    assert.equal(parts.at(-1), '')
  }
})

test('resuming a legacy answer with an empty segment list preserves the existing text', () => {
  const reply = replyBuffer({ text: 'earlier', segments: '[]' }, { chain: 1 }, partial({}))
  reply.append({type: 'text', value: 'continued', itemId: 'first' })
  const saved = reply.finish()
  assert.equal(saved.text, 'earlier\n\ncontinued')
  assert.deepEqual(JSON.parse(saved.segments!).map((s: {text: string}) => s.text), ['earlier', 'continued'])
})

test('resuming handles damaged segment metadata while preserving the complete saved text', () => {
  for (const segments of ['null', '{}', '[null]', '[{"text":2}]', '[']) {
    const reply = replyBuffer({text:'prior answer', segments}, {chain:2}, partial({}))
    reply.append({type: 'text',value:'new answer', itemId:'second'})
    const saved = reply.finish()
    assert.equal(saved.text, 'prior answer\n\nnew answer')
    assert.deepEqual(JSON.parse(saved.segments!).map((item: {text: string}) => item.text), ['prior answer', 'new answer'])
  }
})

test('normal and masked text have the same segment order and spacing as a single completed reply', () => {
  for (const parts of [
    ['', 'x\n', '', '\ny', 'z', '', ''],
    ['hello 🙂', 'api_key=example end', 'after'],
    ['Authorization: Bearer example', 'Bearer more', '', '\n\nmore text'],
    ['api_key:', 'example', 'Bearer', 'sample', 'next'],
  ]) {
    const reply = replyBuffer(undefined, undefined, partial({}))
    parts.forEach((value, i) => reply.append({type: 'text', value, itemId: 'a' + i }))
    const saved = reply.finish()
    const combined = parts.filter(Boolean).reduce((s, v) => s + '\n'.repeat(Math.max(0,
      2 - (s.match(/\n*$/)![0].length + v.match(/^\n*/)![0].length))) + v)
    assert.equal(saved.text, redact(combined))
    const records: {id: string, text: string}[] = JSON.parse(saved.segments!)
    assert.deepEqual(records.map(r => r.id), parts.map((_, i) => 'a' + i))
    assert.doesNotMatch(JSON.stringify(records), /example|sample/)
    assert.equal(records.at(-1)!.text, parts.at(-1))
  }
})
