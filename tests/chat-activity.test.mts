import assert from 'node:assert/strict'
import test from 'node:test'
import { codexActivity, fileActivity } from '../desktop/adapters/chat-activity.mts'

test('file counts distinguish diff headers from increment and decrement statements', () => {
  const diff = '--- a/test.js\n+++ b/test.js\n@@ -1 +1 @@\n---counter\n+++counter\n'
  const { files } = fileActivity({ files: [{ path: 'test.js', diff }] })
  assert.deepEqual(files, [{ path: 'test.js', mode: 'update', added: 1, removed: 1 }])
})

test('a partially reported count does not pass a raw protocol field into the timeline', () => {
  const { files } = fileActivity({ files: [
    null, { path: 'test.js', added: 4, removed: { patch: 'private' } },
    { path: 'test.md', added: -2, removed: 3 },
  ] })
  assert.deepEqual(files, [
    { path: 'test.js', mode: 'update', added: 4, removed: 0 },
    { path: 'test.md', mode: 'update', added: 0, removed: 3 },
  ])
})

test('overview receives individual agent states without copying their private messages', () => {
  const item = { type: 'collabAgentToolCall', tool: 'wait', receiverThreadIds: ['one', 'two'],
    agentsStates: { one: { status: 'completed', message: 'private' }, two: { status: 'running' } } }
  const updates = codexActivity(item, true)
  assert.deepEqual(updates.map(update => update.agent), [
    { id: 'one', status: 'completed' }, { id: 'two', status: 'running' },
  ])
  assert.ok(!JSON.stringify(updates).includes('private'))
  assert.equal(codexActivity({ type: 'subAgentActivity', kind: 'started', agentThreadId: 'one',
    agentPath: 'reviewer' }, false)[0]!.agent!.name, 'reviewer')
})

test('overview receives web result URLs and the query for searches without result links', () => {
  const item = { type: 'webSearch', query: '桌面工具', results: [
    { url: 'https://example.test/view?id=2&token=secret', snippet: 'unused' },
    { url: 'https://example.test/view?id=2&token=secret' },
  ] }
  assert.deepEqual(codexActivity(item, false), [])
  assert.deepEqual(codexActivity(item, true).map(e => e.source!.url), ['https://example.test/view?id=2'])
  assert.equal(codexActivity({ ...item, results: null! }, true)[0]!.source!.title, '桌面工具')
})
