import { partial } from './fixtures/partial.mts'
import assert from 'node:assert/strict'
import test from 'node:test'
import { dispatchModeLabel } from '../src/botDispatchDraft.ts'
import { sidebarBotActivity } from '../src/sidebarBotActivity.ts'

test('an unrecognized delegation mode in history remains readable', () => {
  const english = (zh: string, en?: string) => en ?? zh
  assert.equal(dispatchModeLabel('review', english), 'Review')
  assert.equal(dispatchModeLabel('older-mode', english), 'older-mode')
  assert.equal(dispatchModeLabel('constructor', english), 'constructor')
})

test('a preview skips a missing reply if the rendered message list has shortened', () => {
  const message = {author: 'bot', chatId: 'c', taskId: 't', text: 'Answer'}
  const activity = sidebarBotActivity(partial({
    chats: [{id: 'c', homeBotId: 'b'}],
    messages: [message],
    tasks: [{id: 't', botId: 'b', chatId: 'c', status: 'done'}],
  }), partial({byTask: new Map()}))
  assert.equal(activity.previews.get('b'), 'Answer')
  assert.equal(activity.readPreviews([]).has('b'), false)
})
