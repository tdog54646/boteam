import type { PluginReview } from '../shared/contracts/plugins.mts'
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import type { WindowContext } from '../desktop/workspace-types.mts'
import { pluginWindowCommands } from '../desktop/plugins/window.mts'
import { viewWorkspace } from './fixtures/workspace-views.mts'
import { partial } from './fixtures/partial.mts'

test('navigation hints only forward a bounded 2x bitmap or dismissal to the owning panel',async t=>{
  const root=await mkdtemp(join(tmpdir(),'boteam-plugin-hint-'))
  const {ws}=viewWorkspace(root)
  t.after(async()=>{await ws.close();await rm(root,{recursive:true,force:true})})
  const page=partial<WindowContext>({documentRevision:1})
  const api=pluginWindowCommands(ws,partial({}),()=>false)
  const key=randomUUID()
  const hint={x:37,y:52,width:72,height:47,pixels:new Uint8Array(72*47*16)}
  assert.equal(api.pluginNavigationHint(page,{key,hint}),false)
  const received:unknown[]=[]
  ws.plugins.runtime.panels={
    async open(){},layout(){},close(){},
    navigationHint(owner,target,bitmap){
      assert.equal(owner,page)
      assert.equal(target,key)
      received.push(bitmap)
      return true
    },
  }
  assert.equal(api.pluginNavigationHint(page,{key,hint}),true)
  assert.equal(api.pluginNavigationHint(page,{key,hint:null}),true)
  assert.throws(()=>api.pluginNavigationHint(page,{key:'invalid',hint:null}))
  for(const invalid of [
    {x:-1},{x:140},{y:5.1},{width:513,pixels:new Uint8Array(513*47*16)},
    {height:81,pixels:new Uint8Array(72*81*16)},{width:0,pixels:new Uint8Array()},
    {pixels:hint.pixels.subarray(1)},{html:'<span>label</span>'},
  ]) assert.throws(()=>api.pluginNavigationHint(page,{key,hint:{...hint,...invalid}}))
  assert.deepEqual(received,[hint,null])
})

test('reviewed bytes survive a source replacement and reloading the window cancels a late approval', async t=>{
  const root=await mkdtemp(join(tmpdir(),'boteam-plugin-window-'))
  const {ws}=viewWorkspace(root)
  t.after(async()=>{await ws.close();await rm(root,{recursive:true,force:true})})
  const path=join(root,'file.boteam-plugin.json')
  const page=partial<WindowContext>({window:{isDestroyed:()=>false},documentRevision:1})
  let answer=1, reload=false
  const api=pluginWindowCommands(ws,partial({
    async showOpenDialog() {return {canceled:false,filePaths:[path]}},
    async showSaveDialog() {return {canceled:false,filePath:path}},
    async showMessageBox() {
      if (reload) page.documentRevision=2
      return {response:answer,checkboxChecked:false}
    },
  }),()=>false)
  assert.equal(await api.pluginExport(page,{builtin:'excalidraw'}),true)
  const original=await readFile(path,'utf8')
  const preview=await api.pluginPick(page,{})
  assert.ok(preview)
  assert.equal(preview.source,'local')
  await writeFile(path,'{}')
  const item=await api.pluginInstall(page,{previewId:preview.previewId,digest:preview.digest,operationId:randomUUID()})
  assert.ok(item)
  await api.pluginExport(page,{id:item.id})
  assert.equal(await readFile(path,'utf8'),original)
  const grant:PluginReview={id:item.id,revision:item.revision,digest:item.digest,capabilities:['panel.open','file.open','file.save','storage.local'],operationId:randomUUID()}
  reload=true
  await assert.rejects(async()=>api.pluginReview(page,grant))
  assert.equal((await ws.handle('pluginDetail',{id:item.id})).install.enabled,false)
  reload=false
  answer=0
  assert.equal(await api.pluginReview(page,grant),null)
  answer=1
  assert.equal((await api.pluginReview(page,grant))?.enabled,true)
  assert.equal(ws.pendingAccounts.size,0)
})

test('restore and window closure prevent installing a still-live preview or committing a delayed approval',async t=>{
  const root=await mkdtemp(join(tmpdir(),'boteam-plugin-window-'))
  const {ws}=viewWorkspace(root)
  t.after(async()=>{await ws.close();await rm(root,{recursive:true,force:true})})
  let restoring=false, destroyed=false
  const page=partial<WindowContext>({window:{isDestroyed:()=>destroyed},documentRevision:1})
  const choice=Promise.withResolvers<{response:number;checkboxChecked:boolean}>()
  const api=pluginWindowCommands(ws,partial({showMessageBox:()=>choice.promise}),()=>restoring)
  const pick=async()=>{
    const preview=await api.pluginPick(page,{builtin:'excalidraw'})
    assert.ok(preview)
    return {previewId:preview.previewId,digest:preview.digest,operationId:randomUUID()}
  }
  const first=await pick()
  restoring=true
  await assert.rejects(async()=>api.pluginInstall(page,first))
  restoring=false
  const second=await pick()
  destroyed=true
  await assert.rejects(async()=>api.pluginInstall(page,second))
  destroyed=false
  const item=await api.pluginInstall(page,await pick())
  assert.ok(item)
  const grant:PluginReview={id:item.id,revision:item.revision,digest:item.digest,capabilities:['panel.open','file.open','file.save','storage.local'],operationId:randomUUID()}
  const approval=api.pluginReview(page,grant)
  const closing=ws.close()
  choice.resolve({response:1,checkboxChecked:false})
  await assert.rejects(async()=>approval)
  await closing
  assert.equal(ws.pendingAccounts.size,0)
})

test('a validation-only preview is not an install ticket and retires earlier previews in that window',async t=>{
  const root=await mkdtemp(join(tmpdir(),'boteam-plugin-window-'))
  const {ws}=viewWorkspace(root)
  t.after(async()=>{await ws.close();await rm(root,{recursive:true,force:true})})
  const view=partial<WindowContext>({documentRevision:1})
  const first=await ws.plugins.pick(view,{builtin:'excalidraw'})
  const check=await ws.plugins.pick(view,{builtin:'excalidraw',checkOnly:true})
  for (const {digest,previewId} of [check,first]) {
    assert.throws(()=>ws.plugins.install(view,{digest,previewId,operationId:randomUUID()}))
  }
  assert.equal(ws.db.get('SELECT id FROM plugin_installs'),undefined)
})

test('a late bundled preview cannot replace a newer local pick or survive clearing pending requests',async t=>{
  const root=await mkdtemp(join(tmpdir(),'boteam-plugin-preview-'))
  const {ws}=viewWorkspace(root)
  t.after(async()=>{await ws.close();await rm(root,{recursive:true,force:true})})
  const view=partial<WindowContext>({documentRevision:1})
  const {bytes}=await ws.plugins.exportFile({builtin:'image-markup'})
  const old=ws.plugins.pick(view,{builtin:'excalidraw'})
  const current=await ws.plugins.pick(view,{},bytes)
  await assert.rejects(old,/重新预览/)
  const item=ws.plugins.install(view,{digest:current.digest,previewId:current.previewId,operationId:randomUUID()})
  assert.equal(item.digest,current.digest)
  const clearing=ws.plugins.pick(view,{builtin:'excalidraw'})
  ws.plugins.clear()
  await assert.rejects(clearing,/重新预览/)
})
