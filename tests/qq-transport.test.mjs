import assert from 'node:assert/strict'
import test from 'node:test'
import { QQBot } from '@tencent-connect/qqbot-nodejs'
import { qq } from '../desktop/channels/clients.mjs'

test('QQ can receive and reply after a non-fatal SDK error on a connected gateway', async t => {
  const received = [], sent = []
  let status
  const replyTarget = { scope: 'c2c', targetId: 'user', msgId: 'incoming' }
  t.mock.getter(QQBot.prototype, 'connectionState', () => 'connected')
  t.mock.method(QQBot.prototype, 'start', async function () {
    await this.emit('ready', {})
    await this.emit('error', new Error('recoverable middleware event'))
    await this.emit('message', {}, { kind: 'c2c', messageId: 'incoming', senderId: 'user', content: 'hi', replyTarget })
  })
  t.mock.method(QQBot.prototype, 'sendText', async (target, text) => { sent.push([target, text]) })
  await qq({ signal: new AbortController().signal, ready() { status = 'connected' }, status(value) { status = value },
    receive(event) {
      if (status !== 'connected') return
      received.push(event.text)
      return event.reply('reply')
    } }, { id: 'qq-bot', secret: 'fixture' })
  assert.deepEqual(received, ['hi'])
  assert.deepEqual(sent, [[replyTarget, 'reply']])
})
