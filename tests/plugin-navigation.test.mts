import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, {type TestContext} from 'node:test'
import { Workspace } from '../desktop/workspace.mts'
import { parsePlugin } from '../desktop/plugins/manifest.mts'
import { builtinFile } from '../desktop/plugins/store.mts'

const panel={html:'<p>Clock</p>',css:'',script:'document.title="Clock"'}
const example={
  manifestVersion:2,apiVersion:2,id:'clock',name:'Clock',version:'1.0.0',engines:{boteam:'1.0.0'},
  author:'Local',category:'productivity',description:'Desk clock',execution:'sandboxed-ui',
  contributes:{},capabilities:[{id:'panel.open',required:true,reason:'Display clock'}],
  runtime:{scope:'workspace',panel,features:[],navigation:{icon:'blocks'}},
}
const bytes=(value:unknown)=>Buffer.from(JSON.stringify(value))
const launch=({id,revision}:{id:string;revision:number})=>({id,revision})
async function fixture(t:TestContext) {
  const root=await mkdtemp(join(tmpdir(),'boteam-navigation-'))
  const open=(pluginSafeMode=false)=>new Workspace({root,adapters:{},pluginSafeMode})
  const ws=open()
  t.after(async()=>{await ws.close();await rm(root,{recursive:true,force:true})})
  const page={documentRevision:1}
  const install=async (input:string|object)=>{
    const {digest,previewId,manifest}=typeof input==='string' ? await ws.plugins.pick(page,{builtin:input}) :
      await ws.plugins.pick(page,{},bytes(input))
    const item=ws.plugins.install(page,{digest,previewId,operationId:randomUUID()})
    return {item,enable:()=>ws.plugins.prepareReview({...launch(item),digest,operationId:randomUUID(),
      capabilities:manifest.capabilities.map(cap=>cap.id)}).commit()}
  }
  return {ws,open,install}
}

test('default catalog contains only the drawing and image editors and leaves native document previews alone', async t=>{
  const {ws}=await fixture(t)
  const {entries}=await ws.handle('pluginList',{})
  assert.deepEqual(entries.map(row=>row.id),['excalidraw','image-markup'])
  for (const entry of entries) {
    assert.equal(entry.author,'系统默认')
    const {manifest}=await builtinFile(entry.id)
    assert.ok(manifest.runtime && 'editor' in manifest.runtime.panel)
    assert.equal(manifest.runtime.panel.editor,entry.id)
    assert.ok(manifest.runtime.navigation?.icon)
    assert.equal(entry.install,undefined)
    // A copied manifest must not be able to change any part of the editor or its trust notice.
    assert.throws(()=>parsePlugin(bytes({...manifest,author:'Unknown publisher'})),/系统编辑器/)
    assert.throws(()=>parsePlugin(bytes({...manifest,runtime:{...manifest.runtime,
      panel:{editor:entry.id,integrity:'0'.repeat(64)}}})),/系统编辑器/)
  }
  assert.deepEqual((await builtinFile('excalidraw')).manifest.runtime?.openWith,
    ['excalidraw','excalidraw.json','excalidraw.md','excalidraw.svg','excalidraw.png'])
  for(const id of ['json-lens','docx','spreadsheet','sqlite-browser'])await assert.rejects(builtinFile(id))
})

test('upgrade deactivates withdrawn editors without erasing preferences or hiding same-name local plugins',async t=>{
  const {ws,open,install}=await fixture(t)
  const drawing=(await install('excalidraw')).enable()
  const local=(await install({...example,id:'docx'})).enable()
  const entries=[drawing,local]
  for(const item of entries)await ws.handle('pluginPin',{...launch(item),pinned:true})
  const oldIds:string[]=[]
  for(const [source,pluginId] of [['builtin','docx'],['builtin','spreadsheet'],['builtin','sqlite-browser'],['local','spreadsheet']] as const){
    const id=randomUUID(),digest='a'.repeat(64)
    oldIds.push(id)
    ws.db.run('INSERT INTO plugin_installs(id,source,pluginId,digest,enabled) VALUES(?,?,?,?,1)',id,source,pluginId,digest)
    ws.db.run('INSERT INTO plugin_versions(installId,digest,version,summary,content) VALUES(?,?,?,?,?)',
      id,digest,'2.0.1',JSON.stringify({id:pluginId,editor:pluginId,navigation:{icon:'file-text'}}),bytes({}))
    ws.db.run('INSERT INTO plugin_pins(installId) VALUES(?)',id)
  }
  ws.db.run("INSERT INTO plugin_editor_storage VALUES(?,'orca-docx-views','{}')",oldIds[0]!)
  const before=ws.snapshot().pluginRevision!
  await ws.close()
  for(const mode of [true,false]){
    const next=open(mode)
    try {
      const catalog=await next.handle('pluginList',{})
      assert.deepEqual(catalog.entries.map(row=>[row.source,row.id]),[
        ['builtin','excalidraw'],['builtin','image-markup'],['local','docx']])
      assert.equal(catalog.revision,before+1)
      assert.equal(next.db.get('SELECT COUNT(*) AS n FROM plugin_pins')?.n,2)
      for(const id of oldIds) {
        assert.equal(next.db.get('SELECT enabled FROM plugin_installs WHERE id=?',id)?.enabled,0)
        await assert.rejects(next.handle('pluginDetail',{id}))
      }
      assert.equal(next.db.get('SELECT value FROM plugin_editor_storage WHERE installId=?',oldIds[0]!)?.value,'{}')
      assert.deepEqual((await next.handle('pluginNavigation',{})).filter(row=>row.pinned).map(row=>row.launch.id),
        mode?[]:entries.map(row=>row.id))
    } finally {await next.close()}
  }
})

test('only an opted-in workspace panel can be pinned, and pinning does not invalidate the running panel',async t=>{
  const {ws,install}=await fixture(t)
  const pin=(row:Parameters<typeof launch>[0],pinned=true)=>ws.handle('pluginPin',{...launch(row),pinned})
  for(const runtime of [{...example.runtime,scope:'private'},{...example.runtime,navigation:{icon:'<svg/>'}},
    {...example.runtime,navigation:{icon:'blocks',pinned:true}}])assert.throws(()=>parsePlugin(bytes({...example,runtime})))
  const plain=(await install({...example,id:'plain',runtime:{...example.runtime,navigation:undefined}})).enable()
  await assert.rejects(pin(plain))
  const {item,enable}=await install(example)
  await assert.rejects(pin(item))
  const active=enable()
  await assert.rejects(pin(item))
  const system=(await install('excalidraw')).enable()
  const access=ws.plugins.runtime.authorize({documentRevision:1},launch(active))
  const pinned=async()=>(await ws.handle('pluginNavigation',{})).filter(p=>p.pinned).map(p=>p.launch.id)
  assert.deepEqual(await pinned(),[])
  const before=ws.snapshot().pluginRevision!
  await pin(system)
  await pin(active)
  await pin(active)
  assert.equal(ws.snapshot().pluginRevision,before+2)
  assert.deepEqual(await pinned(),[system.id,active.id])
  ws.plugins.runtime.check(access)
  await pin(system,false)
  assert.deepEqual(await pinned(),[active.id])
  await ws.handle('pluginDisable',{...launch(active),operationId:randomUUID()})
  assert.deepEqual(await pinned(),[])
  await pin(system)
  ws.plugins.prepareRemoval({...launch(system),operationId:randomUUID()}).commit()
  assert.equal(ws.db.get('SELECT 1 FROM plugin_pins'),undefined)
})

test('pins survive restart and are suppressed in safe mode and after a failed integrity check',async t=>{
  const {ws,open,install}=await fixture(t)
  const a=(await install('image-markup')).enable()
  await ws.handle('pluginPin',{...launch(a),pinned:true})
  await ws.close()
  const safe=open(true)
  try {assert.deepEqual(await safe.handle('pluginNavigation',{}),[])} finally {await safe.close()}
  const next=open()
  try {
    const [entry]=await next.handle('pluginNavigation',{})
    assert.equal(entry?.pinned,true)
    assert.equal(entry?.launch.id,a.id)
    next.db.run('UPDATE plugin_versions SET content=? WHERE installId=?',Buffer.from('corrupt'),a.id)
    assert.deepEqual(await next.handle('pluginNavigation',{}),[])
    assert.equal(next.db.get('SELECT 1 FROM plugin_pins'),undefined)
  } finally {await next.close()}
})
