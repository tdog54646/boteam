import assert from 'node:assert/strict'
import test from 'node:test'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { editorIds } from '../shared/plugin-file-types.mts'
import { editors } from '../shared/plugin-editors.mts'
import { editorBundle } from '../desktop/plugins/editor-bundle.mts'
import { editorDocument, editorSuffix, persistDocument, exportFile, persistExport, documentInput, maxDocument } from '../desktop/plugins/editor-files.mts'
import { editorResources } from '../desktop/plugins/editor-assets.mts'
import { Workspace } from '../desktop/workspace.mts'

test('exact editor assets are authentic, match every upstream association and have no file or network access',async()=>{
  for(const dir of ['vendor/orca-editors','public/licenses/orca-editors','public/plugin-covers']){
    assert.deepEqual((await readdir(dir,{withFileTypes:true})).filter(f=>f.isDirectory()).map(f=>f.name).sort(),[...editorIds].sort())
  }
  for(const id of editorIds) {
    const bundle=editorBundle(id)
    const spec=editors[id]
    const upstream=JSON.parse(bundle.get('orca-plugin.json')!.toString())
    assert.equal(upstream.version,spec.version)
    assert.equal(upstream.execution,'sandboxed-ui')
    assert.equal(upstream.license,'MIT')
    assert.equal(upstream.publisher,'stablyai')
    const licenses=join('public','licenses','orca-editors',id)
    assert.match(await readFile(join(licenses,'LICENSE'),'utf8'),/Copyright \(c\) 2026 Lovecast Inc\./)
    if(id!=='image-markup')assert.match(await readFile(join(licenses,'THIRD_PARTY_NOTICES.txt'),'utf8'),/license|licence/i)
    for(const image of [spec.cover,...spec.screenshots]){
      const bytes=await readFile(join('public','plugin-covers',id,image))
      assert.ok(bytes.length>1024)
    }
    if(id==='excalidraw'){
      const drawing=upstream.contributes.newFiles[0]
      assert.equal(drawing.extension,'.excalidraw')
      assert.deepEqual(JSON.parse(bundle.get(drawing.template)!.toString()).elements,[])
    }
    assert.equal(upstream.contributes.customEditors.length,spec.files.length)
    for(const [index,editor] of spec.files.entries()){
      const custom=upstream.contributes.customEditors[index]
      assert.equal(custom.entry,'editor/'+editor.entry)
      assert.equal(custom.frame,id==='excalidraw'?'isolated':undefined)
      assert.equal(custom.contentKind==='bytes',editor.bytes)
      assert.deepEqual(editor.extensions.map(e=>'.'+e),custom.extensions)
      const r=editorResources(id,editor.entry,{language:'zh',dark:true})
      const english=editorResources(id,editor.entry,{language:'en',dark:false})
      assert.ok(r.accepts(r.url))
      if(!index)for(const [path,bytes] of bundle){
        if(!path.startsWith('editor/assets/'))continue
        const url=new URL(path.slice('editor/'.length),r.url).href
        assert.ok(r.accepts(url),path)
        const res=r.serve(url)
        assert.equal(res.status,200)
        const served=Buffer.from(await res.arrayBuffer())
        if(path.endsWith('.js') && bytes.includes('Orca')){
          const en=await english.serve(new URL(path.slice('editor/'.length),english.url).href).text()
          for(const copy of [served.toString(),en])assert.ok(!/\bOrca\b|stablyai/.test(copy),path)
          const saving=bytes.includes('Saving files needs')
          assert.ok(served.includes(saving?'无法保存文件':'无法请求打开此链接'),path)
          assert.ok(en.includes(saving?'Saving files is unavailable':'Unable to request opening this link'),path)
        }else assert.ok(served.equals(bytes),path)
      }
      const html=r.serve(r.url)
      const csp=html.headers.get('Content-Security-Policy')!
      for(const rule of ["default-src 'none'","connect-src 'self'","frame-src 'none'","object-src 'none'","base-uri 'none'"])
        assert.ok(csp.includes(rule))
      assert.ok(!csp.includes("'unsafe-eval'"))
      assert.ok(!csp.includes("'wasm-unsafe-eval'"))
      const body=await html.text()
      const en=await english.serve(english.url).text()
      for(const copy of [body,en]){
        assert.ok(copy.indexOf('editorClient')>0)
        assert.ok(!/\bOrca\b|stablyai/.test(copy),id)
      }
      if(id==='image-markup'){
        assert.ok(body.includes('不支持直接复制图片'))
        assert.ok(en.includes('Copying images is unavailable'))
      }
      for(const match of body.matchAll(/(?:src|href)="(\.\/assets\/[^"]+)"/g))
        assert.equal(r.serve(new URL(match[1]!,r.url).href).status,200)
      for(const target of ['file:///tmp/secret','https://example.com',r.url+'?x',new URL('/orca-plugin.json',r.url).href,
        english.url]) {
        assert.equal(r.accepts(target),false)
        assert.equal(r.serve(target).status,404)
      }
    }
  }
})

test('editor save rechecks the file, permission, type and scope, and never follows links',async t=>{
  const root=await mkdtemp(join(tmpdir(),'boteam-edit-file-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const path=join(root,'plan.excalidraw')
  await writeFile(path,'{}')
  const a=editorDocument('excalidraw',path)
  assert.equal(a.readOnly,false)
  assert.deepEqual(documentInput(a),{kind:'text',text:'{}',fileType:'excalidraw'})
  assert.throws(()=>persistDocument(a,path,Buffer.from('[]'),()=>{throw Error('revoked')}),/revoked/)
  assert.equal(await readFile(path,'utf8'),'{}')
  await writeFile(path,'{"outside":1}')
  assert.throws(()=>persistDocument(a,path,Buffer.from('[]'),()=>{}))
  assert.equal(await readFile(path,'utf8'),'{"outside":1}')
  const outside=editorDocument('excalidraw',path)
  assert.throws(()=>persistDocument(outside,path+'.png',Buffer.from('[]'),()=>{}))
  assert.throws(()=>persistDocument(outside,join(root,'file.exe'),Buffer.from('[]'),()=>{}))
  const next=persistDocument(outside,path,Buffer.from('{"type":"excalidraw"}'),()=>{})
  assert.equal(await readFile(path,'utf8'),'{"type":"excalidraw"}')
  assert.equal(next.path,await realpath(path))
  const link=join(root,'link.excalidraw')
  await symlink(path,link)
  assert.throws(()=>editorDocument('excalidraw',link))
  assert.throws(()=>persistDocument(next,link,Buffer.from('{}'),()=>{}))
  const png=join(root,'art.png')
  await writeFile(png,'source')
  const source=editorDocument('image-markup',png)
  const copy=join(root,'copy.png')
  const result=exportFile('image-markup',{suggestedName:'markup.png',mimeType:'image/png',
    data:Uint8Array.from([137,80,78,71,13,10,26,10])})
  assert.throws(()=>persistExport(source,png,result,()=>{}))
  assert.throws(()=>persistExport(source,join(root,'unrelated.ext'),result,()=>{}))
  await symlink(png,copy)
  assert.throws(()=>persistExport(source,copy,result,()=>{}))
  assert.equal(await readFile(png,'utf8'),'source')
  await rm(copy)
  assert.throws(()=>persistExport(source,copy,result,()=>{throw Error('closed')}),/closed/)
  await assert.rejects(readFile(copy))
  persistExport(source,copy,result,()=>{})
  assert.deepEqual(await readFile(copy),result.bytes)
  assert.equal(editorSuffix('excalidraw','ART.EXCALIDRAW.MD'),'excalidraw.md')
  assert.equal(editorSuffix('excalidraw','notexcalidraw.md'),undefined)
  assert.throws(()=>editorDocument('image-markup',path))
  for(const [id,ext] of [['image-markup','webp'],['image-markup','bmp'],['image-markup','avif'],['image-markup','gif']] as const) {
    const file=join(root,'read.'+ext)
    await writeFile(file,'DO NOT REPLACE')
    const read=editorDocument(id,file)
    assert.equal(read.readOnly,true)
    assert.throws(()=>persistDocument(read,file,Buffer.from('x'),()=>{}))
  }
  assert.throws(()=>exportFile('excalidraw',{mimeType:'image/svg+xml',suggestedName:'../a.svg',data:'<svg/>'}))
  for(const type of ['excalidraw','excalidrawlib']){
    const data=JSON.stringify({type,version:2})
    const request={mimeType:'application/vnd.'+type+'+json',suggestedName:'Sketch',data}
    const output=exportFile('excalidraw',request)
    assert.equal(output.name,'Sketch.'+type)
    assert.equal(output.bytes.toString(),data)
    assert.throws(()=>exportFile('image-markup',request))
    assert.throws(()=>exportFile('excalidraw',{...request,data:'not a drawing'}))
  }
  assert.throws(()=>exportFile('image-markup',{mimeType:'image/png',suggestedName:'a.png',data:new ArrayBuffer(0)}))
  assert.throws(()=>exportFile('image-markup',{mimeType:'text/csv',suggestedName:'a.csv',data:'city\n上海'}))
})

test('file menu passes one document snapshot only to the selected enabled editor and respects compound suffixes',async t=>{
  const root=await mkdtemp(join(tmpdir(),'boteam-edit-tickets-'))
  const ws=new Workspace({root,adapters:{}})
  t.after(async()=>{await ws.close();await rm(root,{recursive:true,force:true})})
  const page={documentRevision:1}
  const runtime=ws.plugins.runtime
  for(const id of ['image-markup','excalidraw']){
    const {digest,previewId,manifest}=await ws.plugins.pick(page,{builtin:id})
    const item=ws.plugins.install(page,{digest,previewId,operationId:crypto.randomUUID()})
    ws.plugins.prepareReview({id:item.id,revision:item.revision,digest,operationId:crypto.randomUUID(),
      capabilities:manifest.capabilities.map(cap=>cap.id)}).commit()
  }
  const file={absolute:join(root,'flow.excalidraw.png'),isDirectory:false,size:5}
  await writeFile(file.absolute,'hello')
  const list=runtime.fileTargets(page,file)
  assert.match(list[0]!.label,/Excalidraw/)
  assert.equal(list[0]!.open().editor,'excalidraw')
  assert.equal(runtime.fileTargets(page,{...file,absolute:'picture.jpg',size:maxDocument}).length,1)
  for(const ext of ['docx','xlsx','xlsm','xlsb','xls','ods','db','sqlite','sqlite3','db3']) {
    assert.deepEqual(runtime.fileTargets(page,{...file,absolute:'original.'+ext}),[])
  }
  assert.equal(runtime.fileTargets(page,{...file,size:maxDocument+1}).length,0)
  assert.equal(runtime.fileTargets(page,{...file,absolute:'notes.md'}).length,0)
})
