import type { ChannelContext } from '../desktop/channels/types.mts'
import { partial } from './fixtures/partial.mts'
import assert from 'node:assert/strict'
import test from 'node:test'
import { wechat } from '../desktop/channels/wechat.mts'

function storedContext() {
  const controller = new AbortController()
  const keys = new Map([['account', JSON.stringify({ id: 'bot', token: 'fixture', host: 'https://ilinkai.weixin.qq.com' })]])
  return { controller, keys, ctx: partial<ChannelContext>({
    signal: controller.signal, ready() {}, load: (key: string) => keys.get(key)!,
    store: (key, value) => { keys.set(key, value!) }, clearKeys: () => keys.clear(),
  }) }
}

test('WeChat accepts direct messages without a context token and preserves distinct uint64 event IDs', async t => {
  const { controller, ctx } = storedContext()
  const ids: string[] = [], replies: Record<string, unknown>[] = []
  let polls = 0
  t.mock.method(globalThis, 'fetch', async (url: URL, options: {body: string}) => {
    if (url.pathname.endsWith('/sendmessage')) {
      replies.push(JSON.parse(options.body).msg)
      return Response.json({ ret: 0 })
    }
    if (polls++) { controller.abort(); return Response.json({}) }
    const msg = '{"message_type":1,"from_user_id":"user","item_list":[{"type":1,"text_item":{"text":"hi"}}],"message_id":'
    return new Response('{"msgs":[' + msg + '18446744073709551614},' + msg + '18446744073709551615}]}')
  })
  ctx.receive = event => { ids.push(event.id!); return event.reply('reply') as Promise<void> }
  await wechat(ctx)
  assert.equal(ids.length, 2)
  assert.equal(new Set(ids).size, 2)
  assert.ok(replies.every(msg => msg.to_user_id === 'user' && !('context_token' in msg)))
  assert.equal(replies.length, 2)
})

test('an idle WeChat poll keeps its cursor and session alive for the next incoming message', async t => {
  const { controller, ctx } = storedContext()
  let polls = 0
  const timeouts: number[] = [], cursors: string[] = [], received: string[] = []
  const timeout = AbortSignal.timeout.bind(AbortSignal)
  t.mock.method(AbortSignal, 'timeout', (ms: number) => { timeouts.push(ms); return timeout(ms) })
  t.mock.method(globalThis, 'fetch', async (_url: unknown, options: {body: string}) => {
    cursors.push(JSON.parse(options.body).get_updates_buf)
    if (!polls++) return Response.json({ get_updates_buf: 'first', longpolling_timeout_ms: 60_000 })
    if (polls === 2) throw new DOMException('idle poll timed out', 'TimeoutError')
    if (polls === 3) return Response.json({ msgs: [{ client_id: 'after-idle', message_type: 1, from_user_id: 'user',
      context_token: 'reply-token', item_list: [{ type: 1, text_item: { text: 'still connected' } }] }] })
    throw new Error('unexpected poll')
  })
  ctx.receive = event => { received.push(event.text!); controller.abort(); return undefined }
  await wechat(ctx)
  assert.deepEqual(cursors, ['', 'first', 'first'])
  assert.ok(timeouts[1]! >= 60_000)
  assert.deepEqual(received, ['still connected'])
})

test('a rejected WeChat reply does not erase the verified account or polling cursor', async t => {
  const { controller, keys, ctx } = storedContext()
  let failure: Promise<void>
  t.mock.method(globalThis, 'fetch', async (url: URL, options: {body: string}) => {
    if (url.pathname.endsWith('/sendmessage')) return Response.json({ ret: -14 })
    if (JSON.parse(options.body).get_updates_buf) {
      await failure
      controller.abort()
      return Response.json({})
    }
    return Response.json({ get_updates_buf: 'cursor', msgs: [{ client_id: 'message', message_type: 1,
      from_user_id: 'user', context_token: 'expired-context', item_list: [{ type: 1, text_item: { text: 'hi' } }] }] })
  })
  ctx.receive = event => { failure = assert.rejects(event.reply('reply'), /微信|WeChat/); return undefined }
  await wechat(ctx)
  assert.ok(keys.has('account'))
  assert.equal(keys.get('cursor'), 'cursor')
})

test('WeChat waits for account storage before marking a new pairing ready', async t => {
  const {controller, keys, ctx} = storedContext()
  keys.clear()
  const saving = Promise.withResolvers<void>(), saved = Promise.withResolvers<void>()
  const steps: string[] = []
  ctx.qr = async () => {}
  ctx.store = async (key, value) => {
    saving.resolve()
    await saved.promise
    keys.set(key, value!)
    steps.push('stored')
  }
  ctx.ready = () => { steps.push('ready'); controller.abort() }
  t.mock.method(globalThis, 'fetch', async (url: URL) => {
    if (url.pathname.endsWith('/get_bot_qrcode')) return Response.json({qrcode:'fixture', qrcode_img_content:'fixture'})
    assert.ok(url.pathname.endsWith('/get_qrcode_status'))
    return Response.json({status:'confirmed', bot_token:'fixture', ilink_bot_id:'bot'})
  })
  const pairing = wechat(ctx)
  await saving.promise
  await new Promise(resolve => setImmediate(resolve))
  saved.resolve()
  await pairing
  assert.deepEqual(steps, ['stored', 'ready'])
})
