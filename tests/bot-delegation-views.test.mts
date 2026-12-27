import type { WorkspaceSnapshot } from '../shared/renderer-models.mts'
import { partial } from './fixtures/partial.mts'
import assert from 'node:assert/strict'
import test from 'node:test'
import { delegationViews } from '../src/botDelegationViews.ts'
import { botDispatchDraft, dispatchModes } from '../src/botDispatchDraft.ts'
import { resolveMentions } from '../src/mentions.ts'
import { botDispatchIntent } from '../shared/bot-dispatch-intent.mts'

function snapshot() {
  return partial<WorkspaceSnapshot>({
    bots: [{ id: 'lead', name: 'Cedar' }, { id: 'worker', name: 'Robin' }],
    chats: [{ id: 'source', name: 'Plan the migration' }, { id: 'private', sideBotId: 'worker' },
      { id: 'group', name: 'Migration team' }],
    tasks: [{ id: 'parent', botId: 'lead' }, { id: 'child', botId: 'worker', chatId: 'private', messageId: 'assignment', status: 'done' },
      { id: 'review', botId: 'worker', chatId: 'group', messageId: 'review-prompt', status: 'approval' },
      { id: 'mention', botId: 'worker', chatId: 'group', messageId: 'mention-prompt', status: 'running' }],
    messages: [{ id: 'assignment', text: 'Check the query planner.\nInclude a test.' },
      { taskId: 'child', text: 'One index is missing.' }, { id: 'review-prompt', text: 'Review the migration.' }],
    botDelegations: [{ id: 'dispatch', sourceChatId: 'source', parentTaskId: 'parent', childChatId: 'private',
      childTaskId: 'child', childBotId: 'worker', childStatus: 'done' }],
    groupReviews: [{ chatId: 'group', parentTaskId: 'other-parent', reviewTaskId: 'review', writerId: 'lead',
      reviewerId: 'worker', mode: 'review', childStatus: 'approval' }],
  })
}

test('projects a direct assignment from the source turn to the actual target chat and back', () => {
  const { outgoing, incoming, byBot } = delegationViews(snapshot())
  const work = outgoing.get('parent')![0]!
  assert.equal(work, incoming.get('assignment'))
  assert.equal(work, byBot.get('worker')![0])
  assert.equal(work.scope, 'direct')
  assert.equal(work.targetChat!.id, 'private')
  assert.equal(work.sourceChat!.id, 'source')
  assert.equal(work.sourceName, 'Cedar')
  assert.equal(work.targetName, 'Robin')
  assert.equal(work.instruction, 'Check the query planner.\nInclude a test.')
  assert.equal(work.result, 'One index is missing.')
  assert.equal(work.status, 'done')
})

test('only a completed final segment is the handoff report, including older cc transcripts', () => {
  const progress = 'Checking the implementation first.'
  const finish = '| day | result |\n| --- | --- |\n| Mon | shipped |'
  for (const [status,segments,events,expected] of [
    ['done', [{text:progress},{text:finish}], [{kind:'mcp',segment:1}], finish],
    ['done', [{text:progress,phase:'commentary'},{text:finish,phase:'final_answer'}], [{kind:'meta',segment:2}], finish],
    ['done', [{text:progress}], [{kind:'command',segment:1}], ''],
    ['done', [{text:progress,phase:'commentary'}], [], ''],
    ['done', null, [{kind:'command',segment:1}], finish],
    ['done', [], [], finish],
    ['running', [{text:progress}], [], ''],
    ['failed', [{text:progress}], [], ''],
  ] as const) {
    const state = snapshot()
    state.botDelegations[0]!.childStatus = status
    state.tasks[1]!.events = partial(events)
    Object.assign(state.messages[1]!, {text:segments?.length ? segments.map(s=>s.text).join('\n') : finish,segments})
    assert.equal(delegationViews(state).outgoing.get('parent')![0]!.result, expected)
  }
})

test('shows the dispatching actor on a received assignment, including ordinary agent sessions', () => {
  const state = snapshot()
  assert.equal(delegationViews(state).incoming.get('assignment')!.sourceBotId, 'lead')
  state.chats[0] = partial({id:'source', kind:'agent', provider:'codex'})
  state.tasks[0]!.botId = 'agent:codex'
  state.messages[0]!.name = 'Codex'
  state.messages[0]!.createdAt = '2026-01-02T10:30:00Z'
  const work = delegationViews(state).incoming.get('assignment')!
  assert.equal(work.sourceProvider, 'codex')
  assert.equal(work.sourceName, 'Codex')
  assert.equal(work.createdAt, state.messages[0]!.createdAt)
})

test('lists formal group review in the same group conversation and excludes ordinary mentions', () => {
  const { byBot, incoming } = delegationViews(snapshot())
  const work = byBot.get('worker')!.find(entry => entry.childTaskId === 'review')!
  assert.equal(work, incoming.get('review-prompt'))
  assert.equal(work.scope, 'group')
  assert.equal(work.mode, 'review')
  assert.equal(work.sourceChat!.id, work.targetChat!.id)
  assert.equal(work.childTaskId, 'review')
  assert.equal(work.status, 'approval')
  assert(!byBot.get('worker')!.some(entry => entry.childTaskId === 'mention'))
})

test('assignments in either private or ordinary chats preserve their mode, including older tasks', () => {
  for (const mode of ['handoff', 'review', 'question', 'task', undefined] as const) {
    const state = snapshot()
    if (mode) state.botDelegations[0]!.mode = mode
    const {outgoing, byBot} = delegationViews(state)
    assert.equal(outgoing.get('parent')![0]!.mode, mode || 'task')
    assert.equal(byBot.get('worker')![0]!.mode, mode || 'task')
  }
})

test('editable menu commands resolve in both languages and keep the original mention bindings', () => {
  const bots = [{id:'cc1',name:'cc'}, {id:'cc2',name:'cc'}, {id:'planner',name:'Project Review'}]
  const text = '@cc help on the launch'
  const existing = [{id:'cc1',name:'cc',start:0}]
  for (const tr of [(zh: string) => zh, (zh: string,en?: string) => en ?? zh]) {
    for (const mode of dispatchModes) {
      for (const recipients of [[], mode === 'task' ? [bots[1]!,bots[2]!] : [bots[1]!]]) {
        const draft = botDispatchDraft(mode, recipients, text, existing, tr)
        assert.ok(draft.text.endsWith(text))
        const tokens = resolveMentions(draft.text,bots,[],{picked:draft.mentions,allowEveryone:false})
        assert.deepEqual(tokens.map(token => token.ids), [...recipients.map(bot => [bot.id]), ['cc1']])
        const intent = botDispatchIntent(draft.text,bots,recipients.map(bot => bot.id))
        assert.equal(intent.mode,mode,draft.text)
        if (recipients.length) assert.deepEqual(intent.targetIds,recipients.map(bot => bot.id),draft.text)
        else assert.equal(intent.chooseTargets,true,draft.text)
      }
    }
  }
})

test('keeps a finished result and refreshes in-place status without reviving stopped work', () => {
  const state = snapshot()
  state.botDelegations[0]!.stopped = 1
  state.groupReviews[0]!.childStatus = 'done'
  const { outgoing, byBot } = delegationViews(state)
  assert.equal(outgoing.get('parent')![0]!.status, 'done')
  assert.equal(outgoing.get('parent')![0]!.stopped, true)
  assert.equal(byBot.get('worker')![1]!.status, 'done')
  assert.equal(delegationViews({}).outgoing.size, 0)
})

test('surfaces delivery and child faults and associates a resumed turn with the same batch', () => {
  const state = snapshot()
  state.tasks[0]!.events = partial([{ text: '无法交付派工结果：来源已暂停' }])
  state.tasks[1]!.error = 'Worker stopped before the test finished'
  state.botDelegations[0]!.childStatus = 'interrupted'
  state.botDelegations[0]!.resumeTaskId = 'resume'
  state.tasks.push(partial({ id: 'resume', status: 'queued', messageId: 'internal' }))
  state.messages.push(partial({ id: 'internal', author: 'system', text: '{"result":"Worker output"}' }))
  const { outgoing, byTask, continuationInputs } = delegationViews(state)
  const work = outgoing.get('parent')![0]!
  assert.equal(work.deliveryError, '无法交付派工结果：来源已暂停')
  assert.equal(work.failureReason, 'Worker stopped before the test finished')
  assert.equal(work.resumeStatus, 'queued')
  assert.equal(byTask.get('child'), work)
  assert.equal(byTask.get('resume'), work)
  assert.deepEqual([...continuationInputs], ['internal'])
})

test('a forwarded handoff card waits for the downstream report and never shows the intermediate acknowledgement as delivery', () => {
  const state = snapshot()
  const top = state.botDelegations[0]!
  top.mode = 'handoff'
  state.botDelegations.push(partial({parentTaskId:'child',childTaskId:'another',mode:'handoff',childStatus:'running'}))
  const receipt = () => delegationViews(state).outgoing.get('parent')![0]!
  assert.equal(receipt().status,'running')
  assert.equal(receipt().result,'')
  state.botDelegations[1]!.resumeTaskId='report'
  state.tasks.push(partial({id:'report',botId:'worker',status:'done'}))
  state.messages.push(partial({taskId:'report',text:'Forwarded delivery'}))
  assert.equal(receipt().status,'done')
  assert.equal(receipt().result,'Forwarded delivery')
})
