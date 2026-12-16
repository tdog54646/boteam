import { partial } from './fixtures/partial.mts'
import assert from 'node:assert/strict'
import test from 'node:test'
import { QQBot } from '@tencent-connect/qqbot-nodejs'
import { qq } from '../desktop/channels/clients.mts'

test('QQ can receive and reply after a non-fatal SDK error on a connected gateway', async t => {
  const received: (string | null | undefined)[] = [], sent: unknown[][] = []
  let status: string
  const replyTarget = { scope: 'c2c', targetId: 'user', msgId: 'incoming' }
  t.mock.getter(QQBot.prototype, 'connectionState', () => 'connected')
  t.mock.method(QQBot.prototype, 'start', async function (this: { emit: (name: string, ...args: unknown[]) => Promise<void> }) {
    await this.emit('ready', {})
    await this.emit('error', new Error('recoverable middleware event'))
    await this.emit('message', {}, { kind: 'c2c', messageId: 'incoming', senderId: 'user', content: 'hi', replyTarget })
  })
  t.mock.method(QQBot.prototype, 'sendText', async (target: typeof replyTarget, text: string) => { sent.push([target, text]) })
  await qq(partial({ signal: new AbortController().signal, ready() { status = 'connected' }, status(value) { status = value },
    async receive(event) {
      if (status !== 'connected') return
      received.push(event.text)
      await event.reply('reply')
    } }), { id: 'qq-bot', secret: 'fixture' })
  assert.deepEqual(received, ['hi'])
  assert.deepEqual(sent, [[replyTarget, 'reply']])
})
