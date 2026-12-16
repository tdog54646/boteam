import { partial } from './fixtures/partial.mts'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { run } from '../desktop/adapters/claude.mts'
import { startDualNative } from './fixtures/claude-gateway-model.mts'

function pdfWithImage() {
  const stream = (dictionary: string, data: string) => '<< '+dictionary+' /Length '+data.length+' >>\nstream\n'+data+'\nendstream'
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count 1 /Kids [3 0 R] >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /XObject << /Im 4 0 R >> >> /Contents 5 0 R >>',
    stream('/Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /ASCIIHexDecode',
      'FF000000FF000000FFFFFFFF>'),
    stream('', 'q 100 0 0 100 20 20 cm /Im Do Q'),
  ]
  let pdf = '%PDF-1.4\n'
  const offsets = []
  for (const [i, obj] of objects.entries()) {
    offsets.push(pdf.length)
    pdf += (i+1)+' 0 obj\n'+obj+'\nendobj\n'
  }
  const start = pdf.length
  pdf += 'xref\n0 6\n0000000000 65535 f \n' + offsets.map(n => String(n).padStart(10,'0')+' 00000 n \n').join('') +
    'trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n'+start+'\n%%EOF\n'
  return Buffer.from(pdf)
}
const model='claude-sonnet-4-6', bin=process.env.BOTEAM_TEST_UPSTREAM_CLAUDE!
test('local and gateway Claude Read expose the original image-bearing PDF as a document to the model', {skip:!bin,timeout:60_000}, async t => {
  const cwd=await mkdtemp(join(tmpdir(),'bt-pdf-read-'))
  t.after(() => rm(cwd,{recursive:true,force:true}))
  const file=join(cwd,'swatches.pdf'), pdf=pdfWithImage()
  await writeFile(file,pdf)
  const received = new Map()
  const key='pdf-fixture-loopback-key'
  const gateway=await startDualNative({key,bin,model,respond(body) {
    const remote=body.tools.some(tool=>tool.name==='mcp__boteam_client__Read')
    const blocks=body.messages.flatMap(m=>Array.isArray(m.content) ? m.content : [])
    const result=blocks.find(block=>block.type==='tool_result')
    if (!result) return {type:'tool_use',id:'toolu_pdf_read',name:remote ? 'mcp__boteam_client__Read' : 'Read',input:{file_path:file}}
    const documents=blocks.concat(Array.isArray(result.content)?result.content:[]).filter(block=>block.type==='document')
    received.set(remote ? 'gateway':'native', documents.map(block=>block.source))
    return {type:'text', text:'PDF_READ_COMPLETE'}
  }})
  t.after(gateway.stop)
  await new Promise<void>((resolve,reject)=>{
    const child=execFile(bin,['--bare','-p','--model',model,'--setting-sources','','--tools','Read','--allowedTools','Read',
      '--permission-mode','dontAsk','--strict-mcp-config','--no-session-persistence','--','Read the test PDF.'],{
      cwd,env:{HOME:cwd,TMPDIR:cwd,PATH:process.env.PATH,CLAUDE_CONFIG_DIR:cwd,ANTHROPIC_API_KEY:'fixture-loopback-only',
        ANTHROPIC_BASE_URL:gateway.modelUrl,CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1'}, timeout:30_000,
    },error=>error?reject(error):resolve())
    child.stdin!.end()
  })
  const original=[{type:'base64',media_type:'application/pdf',data:pdf.toString('base64')}]
  assert.deepEqual(received.get('native'),original)
  const account={bin,source:cwd,status:'ready' as const,provider:'claude',identity:'gateway:pdf-test',model,
    gateway:{url:gateway.url,key,models:[{id:model,label:model}]}}
  await run(partial({account,bot:{},cwd,prompt:'Read the test PDF.',signal:AbortSignal.timeout(25_000),approve:async()=>true,emit:()=>{}}))
  assert.deepEqual(received.get('gateway'),original)
})
