import { isInlineImage, type ImageBlock } from '../services/claude-gateway/protocol.mts'
import { partial } from './fixtures/partial.mts'
import type { AgentEvent } from '../desktop/adapters/types.mts'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { crc32, deflateSync } from 'node:zlib'
import { run } from '../desktop/adapters/claude.mts'
import { openClaudeGatewayRelay } from '../desktop/adapters/claude-gateway-relay.mts'
import { inlineImages } from '../desktop/adapters/usage.mts'
import { createGateway } from '../services/claude-gateway/server.mts'
import { startDualNative } from './fixtures/claude-gateway-model.mts'

const model = 'claude-sonnet-4-6'
const key = 'image-test-loopback-only'
const mib = 1024 * 1024
const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

// Uncompressed, solid RGB rows make a genuinely large PNG with deterministic pixels.
function rgbPng(width: number, height: number, shade: number) {
  function chunk(type: string, data: Buffer) {
    const buffer = Buffer.alloc(data.length + 12)
    buffer.writeUInt32BE(data.length)
    buffer.write(type, 4)
    data.copy(buffer, 8)
    buffer.writeUInt32BE(crc32(buffer.subarray(4, -4)), buffer.length - 4)
    return buffer
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width)
  header.writeUInt32BE(height, 4)
  header[8] = 8
  header[9] = 2
  const stride = width * 3 + 1
  const pixels = Buffer.alloc(stride * height, shade)
  for (let y = 0; y < height; y++) pixels[y * stride] = 0
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
    chunk('IDAT', deflateSync(pixels, { level: 0 })), chunk('IEND', Buffer.alloc(0)),
  ])
}

async function stage(t: TestContext, buffers: Buffer<ArrayBuffer>[]) {
  const cwd = await mkdtemp(join(tmpdir(), 'bt-claude-images-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const attachments = await Promise.all(buffers.map(async (buffer, i: number) => {
    const name = 'screenshot-' + i + '.png'
    const path = join(cwd, name)
    await writeFile(path, buffer)
    return { path, name, mimeType: 'image/png' }
  }))
  return { cwd, attachments }
}

test('Claude receives all snapshots for native resizing above the old single and combined image cutoffs', async t => {
  const buffers = [rgbPng(1600, 1200, 30), rgbPng(1250, 960, 50), rgbPng(1250, 960, 70), rgbPng(1250, 960, 90)]
  assert.ok(buffers[0]!.length > 5 * mib && buffers.reduce((sum, image) => sum + image.length, 0) > 15 * mib)
  const { attachments } = await stage(t, buffers)
  const images = await inlineImages(attachments, { provider: 'claude' })
  assert.deepEqual(images.map(image => hash(Buffer.from(image.data, 'base64'))), buffers.map(hash))
  // Other providers keep their existing size policy.
  assert.equal((await inlineImages(attachments)).length, 3)
})

test('an oversized Claude attachment fails explicitly before reading it into memory', async t => {
  const { attachments } = await stage(t, [Buffer.alloc(0)])
  await truncate(attachments[0]!.path, 129 * mib)
  await assert.rejects(inlineImages(attachments, { provider: 'claude' }), /screenshot-0\.png.*分开|压缩/)
})

test('a Messages body over eight MiB makes the complete round trip through the desktop relay and gateway', async t => {
  const images = [rgbPng(1220, 960, 95), rgbPng(1220, 960, 125)]
  const hashes = images.map(hash)
  const server = createGateway({ key, model, startRun({ body, onText, onFinish }) {
    const content = body.messages[0]!.content
    assert.ok(Array.isArray(content) && content.every(isInlineImage))
    const received = content.map(block => hash(Buffer.from(block.source.data, 'base64')))
    onText(JSON.stringify(received))
    onFinish({})
  } })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  const url = 'http://127.0.0.1:' + (server.address()! as import('node:net').AddressInfo).port
  const relay = await openClaudeGatewayRelay({ url, key }, model)
  t.after(relay.close)
  const blocks = images.map(image => ({
    type: 'image', source: {type: 'base64', media_type: 'image/png', data: image.toString('base64')},
  }))
  const body = JSON.stringify({model, max_tokens: 100, messages: [{role: 'user', content: blocks}]})
  assert.ok(Buffer.byteLength(body) > 8 * mib)
  const res = await fetch(relay.url + '/v1/messages', {method: 'POST', body, headers: {'x-api-key': relay.token}})
  assert.equal(res.status, 200)
  assert.deepEqual(JSON.parse((await res.json()).content[0].text), hashes)
})

const bin = process.env.BOTEAM_TEST_UPSTREAM_CLAUDE!
test('two native Claude Code processes deliver a resized attachment, an intact small attachment and a local Read image', {
  skip: !bin, timeout: 100_000,
}, async t => {
  const large = rgbPng(1600, 1200, 96), small = rgbPng(40, 30, 32), readImage = rgbPng(45, 30, 192)
  const { cwd, attachments } = await stage(t, [large, small, readImage])
  let attached: ImageBlock['source'][] = [], fromTool: ImageBlock['source'][] = []
  let nativeImageHashes: string[] = []
  const gateway = await startDualNative({key, model, bin, respond(body) {
    const blocks = body.messages.flatMap(message => Array.isArray(message.content) ? message.content : [])
    if (blocks.some(block => block.type === 'text' && block.text === 'Direct local image baseline')) {
      nativeImageHashes = blocks.filter(block => block.type === 'image').map(block => hash(Buffer.from(block.source.data, 'base64')))
      return {type:'text', text:'COMPLETE'}
    }
    const results = blocks.filter(block => block.type === 'tool_result')
    if (!results.length) {
      attached = blocks.filter(block => block.type === 'image').map(block => block.source)
      return { type:'tool_use', id:'toolu_image_read', name:'mcp__boteam_client__Read',
        input:{ file_path:attachments[2]!.path } }
    }
    fromTool = results.flatMap(block => Array.isArray(block.content) ? block.content : [])
      .filter(block => block.type === 'image').map(block => block.source)
    return {type:'text', text:'IMAGE_TRANSFER_COMPLETE'}
  }})
  t.after(gateway.stop)
  // Give the unmodified CLI the same two PNGs against exactly the same model endpoint.
  await new Promise<void>((resolve, reject) => {
    const child = execFile(bin, ['--bare','-p','--verbose','--input-format','stream-json','--output-format','stream-json',
      '--model',model,'--tools','','--strict-mcp-config','--no-session-persistence'], {
      cwd, env:{HOME:cwd,TMPDIR:cwd,PATH:process.env.PATH,CLAUDE_CONFIG_DIR:cwd,
        ANTHROPIC_BASE_URL:gateway.modelUrl,ANTHROPIC_API_KEY:'fixture-loopback-only',CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1'},
      timeout:30_000,
    }, error => error ? reject(error) : resolve())
    child.stdin!.on('error', reject)
    child.stdin!.end(JSON.stringify({type:'user', message:{role:'user', content:[
      {type:'text',text:'Direct local image baseline'}, ...[large, small].map(buffer => ({
        type:'image', source:{type:'base64',media_type:'image/png',data:buffer.toString('base64')},
      })),
    ]}})+'\n')
  })
  assert.equal(nativeImageHashes?.length, 2)
  const events: AgentEvent[] = []
  await run(partial({
    account: { bin, source:cwd, status:'ready' as const, provider:'claude', identity:'gateway:image-test', model,
      gateway:{ url:gateway.url, key, models:[{id:model, label:model}] } },
    bot:{}, cwd, attachments:attachments.slice(0, 2), prompt:'Check the attachments and read the local image.',
    signal:AbortSignal.timeout(85_000), approve:async () => true, emit:event => { events.push(event) },
  }))
  assert.ok(events.some(event => event.type === 'text' && event.value === 'IMAGE_TRANSFER_COMPLETE'))
  assert.equal(attached.length, 2)
  assert.deepEqual(attached.map(image => hash(Buffer.from(image.data, 'base64'))), nativeImageHashes)
  const resized = Buffer.from(attached[0]!.data, 'base64')
  assert.ok(resized.length > 0 && resized.length < 5 * mib)
  assert.equal(hash(Buffer.from(attached[1]!.data, 'base64')), hash(small))
  assert.deepEqual(fromTool.map(image => hash(Buffer.from(image.data, 'base64'))), [hash(readImage)])
})
