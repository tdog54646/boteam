import type { Message, Task, TaskEvent } from '../src/model.ts'
import { partial } from './fixtures/partial.mts'
import assert from 'node:assert/strict'
import test from 'node:test'
import { buildTurnModel, buildSubagentTurns, normalizeToolEvent, chatTimeline } from '../src/turnModel.ts'

const malformedTool = (input: unknown) => normalizeToolEvent(input as TaskEvent)

test('empty segments keep their tool coordinates without stealing the final answer', () => {
  const model = buildTurnModel(partial<Message>({ segments: [
    { id: 'a', text: '检查中' }, { id: 'a', text: '  ' }, { id: 'a', text: '完成' },
  ] }), partial<Task>({ events: [{ segment: 2, text: '执行命令 · pwd' }] }), new Map())
  assert.equal(model.finalSegment?.text, '完成')
  assert.deepEqual(model.timelineBlocks.map(b => b.type), ['commentary', 'tools'])
  assert.equal(model.allToolEvents[0]!.command, 'pwd')
})

test('tool groups and commentary remain distinct when native item IDs repeat', () => {
  const segments = ['one', 'two', 'three'].map(text => ({ id: 'item', text }))
  const model = buildTurnModel(partial<Message>({ segments }), partial<Task>({ events: [
    { segment: 1, text: '读取文件' }, { segment: 2, text: '查找目录' },
  ] }), new Map())
  assert.deepEqual(model.timelineBlocks.map(b => b.type), ['commentary', 'tools', 'commentary', 'tools'])
  assert.equal(new Set(model.timelineBlocks.map(b => b.key)).size, 4)
})

test('incomplete file events do not prevent opening a chat or its subagent transcript', () => {
  const event = { kind: 'fileChange', files: [null, { path: 'plan.md', mode: 'add' }, { path: 'tmp.md' }] } as unknown as TaskEvent
  const deletion = { kind: 'fileChange' as const, files: [{ path: 'tmp.md', mode: 'delete' }] }
  const text = '[计划](plan.md) [结果](report.pdf) [结果](report.pdf)'
  const main = buildTurnModel(partial<Message>({ text }), partial<Task>({ events: [event, deletion] }), new Map())
  const [child] = buildSubagentTurns(partial([
    { role: 'activity', meta: event }, { role: 'activity', meta: deletion },
    { role: 'assistant', text },
  ]), false)
  for (const view of [main, child]) {
    assert.deepEqual(view!.outputFiles, [{ path: 'plan.md', action: 'created' }, { path: 'report.pdf', action: null }])
    assert.deepEqual([...view!.knownFiles!], ['plan.md', 'tmp.md'])
  }
})

test('both old and structured activity labels keep their category and target', () => {
  assert.equal(normalizeToolEvent({ text: '读取网页：https://example.org' }).url, 'https://example.org')
  assert.equal(normalizeToolEvent({ text: '等待权限确认 · 运行命令' }).status, 'failed')
  assert.equal(normalizeToolEvent({ text: '查找文件' }).category, 'search')
  assert.equal(normalizeToolEvent({ kind: 'webSearch', source: { title: 'hello' } }).query, 'hello')
  assert.equal(normalizeToolEvent({ kind: 'read', path: 'app.js' }).filePath, 'app.js')
})

test('multi-recipient and orphan tasks render exactly once in insertion order, with linear lookup work', () => {
  const messages = [{ id: 'p' }, { id: 'response', taskId: 'done' }]
  let reads = 0
  const tasks = Array.from({ length: 100 }, (_, i) => ({
    id: String(i), get messageId() { ++reads; return i % 2 ? 'p' : 'hidden' },
  }))
  tasks.push({ id: 'done', messageId: 'p' })
  for (let i = 0; i < 100; i++) messages.push({ id: 'other-' + i })
  const { pending, byTask, publicMessages, latest } = chatTimeline(partial(messages), partial({kind: "direct"}), partial(tasks))
  assert.equal(byTask.get('done'), tasks.at(-1))
  assert.equal(publicMessages.size, 0)
  assert.equal(latest!.id, 'other-99')
  for (const message of messages) assert.equal(pending.get(message.id)?.length ?? 0, message.id === 'p' ? 50 : 0)
  assert.equal(pending.get('p')![0]!.id, '1')
  assert.equal(pending.get(null)!.at(-1)!.id, '98')
  assert.ok(reads <= 3 * tasks.length, 'per-message task scans: ' + reads)
})

test('only published group replies can be quoted or used as the follow-up anchor', () => {
  const messages = [{ id: 'p', publishSeq: 1 }, { id: 'winner', publishSeq: 3 }, { id: 'later', publishSeq: 2 }, { id: 'private' }]
  const { latest, publicMessages } = chatTimeline(partial(messages), partial({kind: "group"}), [])
  assert.equal(latest!.id, 'winner')
  assert.deepEqual([...publicMessages.keys()], ['p', 'winner', 'later'])
})

test('legacy tool text and malformed file lists remain renderable without fake file links', () => {
  assert.equal(normalizeToolEvent('读取文件').kind, 'read')
  assert.equal(malformedTool({kind: 'fileChange', files: {path: 'x.md'}}).files, undefined)
  assert.equal(malformedTool({kind: 'read', filePath: 22}).filePath, undefined)
  const mixed = malformedTool({kind: 'fileChange', files: [null, {path: 4}, {path: 'ok.js'}]})
  assert.deepEqual(mixed.files, [{path: 'ok.js', kind: 'modified'}])
})

test('the primary path is a shortcut only for one surviving file', () => {
  const file = { path: 'main.js', mode: 'update' }
  const deleted = { path: 'old.js', mode: 'delete' }
  const activity = (files: { path: string; mode: string; }[]) => normalizeToolEvent({kind: 'fileChange', path: files[0]!.path, files})
  assert.equal(activity([file, deleted]).filePath, undefined)
  assert.equal(activity([deleted]).filePath, undefined)
  assert.equal(activity([file]).filePath, 'main.js')
  assert.equal(normalizeToolEvent({ kind: 'fileChange', files: [file] }).filePath, 'main.js')
  assert.equal(normalizeToolEvent({ kind: 'read', path: 'guide.md' }).filePath, 'guide.md')
})

test('chat order and navigator targets stay independent of text updates in interleaved chats', () => {
  const timeline = [
    { id: 'p', chatId: 'a', author: 'user', text: 'Question 1' },
    { id: 'other', chatId: 'b', author: 'user', text: 'Other' },
    { id: 'second', chatId: 'a', author: 'user', text: 'Question 2' },
    { id: 'hidden', chatId: 'a', author: 'system', text: 'Continuation' },
    { id: 'r', chatId: 'a', author: 'bot', taskId: 'job', text: 'Start' },
    { id: 'terminal', chatId: 'a', author: 'bot', text: 'Terminal answer' },
  ]
  const jobs = [{ id: 'job', messageId: 'p' }]
  const { positions, turns, pending, latest } = chatTimeline(partial(timeline), partial({ id: 'a', kind: 'direct' }), partial(jobs), new Set(['hidden']))
  assert.deepEqual(positions, [0, 2, 4, 5])
  assert.deepEqual(turns.map(t => [t.id, t.reply]), [['p', 4], ['second', 5]])
  assert.equal(positions.at(-1), turns.at(-1)!.reply)
  assert.equal(latest!.id, 'terminal')
  assert.equal(pending.size, 0)
  const live = timeline.with(4, { ...timeline[4]!, text: 'Updated answer' })
  assert.equal(live[turns[0]!.reply!]!.text, 'Updated answer')
  assert.equal(timeline[4]!.text, 'Start')
})
