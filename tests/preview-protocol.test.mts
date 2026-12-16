import { partial } from './fixtures/partial.mts'
import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { clearHtmlPreviews, releaseHtmlPreview, setupPreviewProtocol, stageHtmlPreview } from '../desktop/preview-protocol.mts'
import { PREVIEW_CSP } from '../shared/preview-csp.mts'

function preview(t: TestContext) {
  const handlers = new Map()
  setupPreviewProtocol(partial({ handle: (scheme, handler) => handlers.set(scheme, handler) }))
  t.after(() => clearHtmlPreviews())
  return (url: string) => handlers.get('boteam-preview')({ url })
}

test('a closed tab drops only its own HTML and a window reload drops all of its remaining previews', async t => {
  const read = preview(t)
  const owner = {}, other = {}
  const first = stageHtmlPreview('<p>closed</p>', owner)
  const second = stageHtmlPreview('<p>open</p>', owner)
  const separate = stageHtmlPreview('other window', other)
  releaseHtmlPreview(first, other)
  assert.equal(await read(first).text(), '<p>closed</p>')
  releaseHtmlPreview(first, owner)
  releaseHtmlPreview(first, owner)
  assert.equal(read(first).status, 404)
  assert.equal(await read(second).text(), '<p>open</p>')
  clearHtmlPreviews(owner)
  assert.equal(read(second).status, 404)
  assert.equal(await read(separate).text(), 'other window')
  clearHtmlPreviews()
  assert.equal(read(separate).status, 404)
})

test('empty and expired previews use the same content policy and never cache document bytes', async t => {
  const read = preview(t)
  const owner = {}
  const url = stageHtmlPreview('', owner)
  assert.equal(read(url).status, 200)
  assert.equal(await read(url).text(), '')
  for (const target of [url, 'boteam-preview://frame/missing/index.html']) {
    const response = read(target)
    assert.equal(response.headers.get('content-security-policy'), PREVIEW_CSP)
    assert.equal(response.headers.get('cache-control'), 'no-store')
  }
  assert.throws(() => stageHtmlPreview('文'.repeat(3 * 1024 * 1024), owner), /超出限制/)
})

test('unreleased previews stay bounded and evict in creation order', t => {
  const read = preview(t)
  const owner = {}
  const urls = Array.from({length:65}, (_, index) => stageHtmlPreview(String(index), owner))
  assert.equal(read(urls[0]!).status, 404)
  assert.equal(read(urls[1]!).status, 200)
  assert.equal(read(urls[64]!).status, 200)
})
