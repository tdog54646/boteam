import assert from 'node:assert/strict'
import { mkdtemp, open, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { panelRead } from '../desktop/panel-files.mts'
import { CODEX_PREVIEW_FILE_LIMIT } from '../shared/file-preview-rules.mts'
import { clearVideoPreviews, readVideoPreview } from '../desktop/media-preview.mts'

async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(),'boteam-stream-')))
  t.after(async () => { clearVideoPreviews(); await rm(root,{recursive:true,force:true}) })
  return root
}

const fetchVideo = (src: string,range?: string|null,method='GET') =>
  readVideoPreview(new Request(src,{method,headers:range ? {Range:range} : {}}))

test('a video larger than the whole-file limit is seekable without copying it into the renderer', async t => {
  const root = await fixture(t)
  const path = 'large video.MP4'
  const size = CODEX_PREVIEW_FILE_LIMIT + 5
  const handle = await open(join(root,path),'w')
  try {
    await handle.write('header')
    await handle.write('tail',size-4)
  } finally { await handle.close() }
  const preview = await panelRead(root,{path})
  assert.equal(preview.previewKind,'video')
  assert.equal(preview.oversize,false)
  assert.equal(preview.sizeBytes,size)
  assert.match(preview.src!,/^boteam-video:\/\/preview\/[a-f0-9-]+$/)
  assert.ok(!preview.src!.includes(path))
  const head = await fetchVideo(preview.src!,null,'HEAD')
  assert.equal(head.status,200)
  assert.equal(head.headers.get('content-type'),'video/mp4')
  assert.equal(head.headers.get('content-length'),String(size))
  assert.equal(head.headers.get('accept-ranges'),'bytes')
  assert.equal(head.body,null)
  for (const [range,start,end,text] of [['0-5',0,5,'header'],['-4',size-4,size-1,'tail'],
    [(size-3)+'-',size-3,size-1,'ail'],[(size-2)+'-'+size,size-2,size-1,'il']] as const) {
    const res = await fetchVideo(preview.src!,'bytes='+range)
    assert.equal(res.status,206)
    assert.equal(res.headers.get('content-range'),`bytes ${start}-${end}/${size}`)
    assert.equal(res.headers.get('content-length'),String(end-start+1))
    assert.equal(await res.text(),text)
  }
  for (const invalid of [size+'-', '7-3', '0-2,6-8', '-0', '-', '0-x']) {
    const res = await fetchVideo(preview.src!,'bytes='+invalid)
    assert.equal(res.status,416)
    assert.equal(res.headers.get('content-range'),'bytes */'+size)
  }
})

test('video preview URLs only serve the authorized file and stop working after replacement or revocation', async t => {
  const root = await fixture(t)
  const path = 'clip.webm'
  const absolute = join(root,path)
  await writeFile(absolute,'abcdef')
  const {src} = await panelRead(root,{path})
  const response = await fetchVideo(src!)
  assert.equal(response.headers.get('content-type'),'video/webm')
  assert.equal(await response.text(),'abcdef')
  assert.equal((await fetchVideo(src+'/other')).status,404)
  assert.equal((await fetchVideo(src!,null,'POST')).status,405)
  await rm(absolute)
  await symlink(join(root,'other'),absolute)
  await writeFile(join(root,'other'),'secret')
  assert.equal((await fetchVideo(src!)).status,404)
  await rm(absolute)
  await writeFile(absolute,'secret')
  assert.equal((await fetchVideo(src!)).status,404)
  const updated = await panelRead(root,{path})
  clearVideoPreviews()
  assert.equal((await fetchVideo(updated.src!)).status,404)
})
