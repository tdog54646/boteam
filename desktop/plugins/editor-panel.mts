import { dialog, shell, type WebContents } from 'electron'
import { watchFile, unwatchFile } from 'node:fs'
import type { EditorAction, EditorStatus, PluginPanelRequest } from '../../shared/contracts/plugins.mts'
import { editors, editorTypes } from '../../shared/plugin-editors.mts'
import type { WindowContext } from '../workspace-types.mts'
import type { PanelSession, PluginRuntime } from './runtime.mts'
import { editorResources } from './editor-assets.mts'
import { editorChannel, storedPreference } from './editor-channel.mts'
import { digest } from './manifest.mts'
import type { EditorUpdate } from './editor-protocol.mts'
import { documentInput, documentOutput, editorDocument, exportFile, initialDocument, persistDocument, persistExport,
  type EditorDocument } from './editor-files.mts'

type Preference=Extract<EditorUpdate,{kind:'storage'}>
const preferences=new Set<(install:string,change:Preference)=>void>()
const views=new Map<string,unknown>()

export function editorPanel(runtime:PluginRuntime,page:WindowContext,p:PluginPanelRequest,
  access:PanelSession,guest:WebContents,close:()=>void) {
  if(!('editor' in access.spec.panel))throw new Error('Editor is not installed')
  const id=access.spec.panel.editor
  const {window}=page
  const {key,language}=p
  const en=language==='en'
  const t=(zh:string,english:string)=>en?english:zh
  const spec=editors[id]
  const {db}=runtime.store
  const install=access.row.id
  let dark=p.dark
  let doc=access.editorFile??initialDocument(id,en)
  delete access.editorFile
  let resources=editorResources(id,doc.entry,{language,dark})
  let version=1,dirty=false,autoSave=false,busy=false,disposed=false,watchAgain=false
  let problem:string|undefined
  let conflict:string|undefined
  let timer:ReturnType<typeof setTimeout>|undefined
  let stopWatch=()=>{}
  const canAutoSave=()=>!!doc.path && !doc.readOnly && !conflict
  const status=()=>{
    if(disposed || window.isDestroyed() || window.webContents.isDestroyed() || page.documentRevision!==access.document)return
    const data:EditorStatus={key,name:doc.name,sample:doc.sample,readOnly:doc.readOnly,dirty,
      autoSave,canAutoSave:canAutoSave(),conflict:!!conflict,busy,error:problem}
    window.webContents.send('workspace:editorStatus',data)
  }
  function live() {
    if(disposed || window.isDestroyed() || guest.isDestroyed() || guest.getURL()!==resources.url)
      throw new Error('Editor closed')
    runtime.check(access)
    return resources.url
  }
  function fileAccess(write=false) {
    live()
    runtime.check(access,write?'file.save':'file.open')
  }
  function viewKey() {return doc.path?digest(install+'\n'+doc.path):undefined}
  const storage=()=>{
    const data:Record<string,string>={}
    if(spec.storage) {
      runtime.check(access,'storage.local')
      for(const row of db.all('SELECT key,value FROM plugin_editor_storage WHERE installId=?',install)){
        const item=storedPreference.safeParse(row)
        if(item.success)data[item.data.key]=item.data.value
      }
    }
    return data
  }
  function update(item:EditorUpdate) {
    try {
      if(item.kind==='dirty') {
        dirty=!doc.readOnly && item.dirty
        status()
        schedule()
      } else if(item.kind==='view') {
        const key=viewKey()
        if(!key || id!=='excalidraw')return
        views.delete(key)
        views.set(key,item.value)
        if(views.size>128)views.delete(views.keys().next().value!)
      } else if(spec.storage) {
        runtime.check(access,'storage.local')
        if(item.value===null)db.run('DELETE FROM plugin_editor_storage WHERE installId=? AND key=?',install,item.key)
        else db.run('INSERT OR REPLACE INTO plugin_editor_storage(installId,key,value) VALUES(?,?,?)',install,item.key,item.value)
        for(const listener of preferences)if(listener!==preference)listener(install,item)
      }
    } catch {problem=t('本机设置未能保存。','Could not store the editor preference.');status()}
  }
  function preference(owner:string,change:Preference) {
    if(owner===install && channel.ready())void channel.request(change).catch(()=>{})
  }
  const channel=editorChannel(guest,{
    live,update,
    start(){
      fileAccess()
      return {content:documentInput(doc),readOnly:doc.readOnly,version,storage:storage(),view:views.get(viewKey()??'')}
    },
    async exportFile(input){
      const saved=await exclusive(async()=>{
        fileAccess(true)
        const result=exportFile(id,input)
        const {name,ext}=result
        const selected=await dialog.showSaveDialog(window,{title:t('导出副本','Export a copy'),defaultPath:name,
          filters:[{name:ext.toUpperCase(),extensions:[ext]}]})
        if(selected.canceled || !selected.filePath)return false
        fileAccess(true)
        persistExport(doc,selected.filePath,result,()=>fileAccess(true))
        return true
      })
      return {status:saved?'saved':'cancelled'}
    },
    async openLink(raw){
      const opened=await exclusive(async()=>{
        if(id!=='excalidraw')return false
        const url=new URL(raw)
        if(!['https:','http:','mailto:'].includes(url.protocol) || url.username || url.password)return false
        const choice=await dialog.showMessageBox(window,{type:'question',cancelId:0,defaultId:0,
          message:t('用系统应用打开这个链接？','Open this link in the system application?'),detail:url.href,
          buttons:[t('取消','Cancel'),t('打开链接','Open link')]})
        live()
        if(choice.response!==1)return false
        await shell.openExternal(url.href)
        return true
      })
      return {opened}
    },
  })

  function schedule() {
    clearTimeout(timer)
    if(dirty && autoSave && canAutoSave() && !problem && !busy)
      timer=setTimeout(()=>void action('save'),1200)
  }
  async function exclusive(run:()=>Promise<boolean>) {
    if(busy || disposed)return false
    busy=true
    clearTimeout(timer)
    status()
    try {
      live()
      return await run()
    } finally {
      busy=false
      status()
      schedule()
      if(watchAgain && !disposed){watchAgain=false;void outside()}
    }
  }
  async function outside() {
    if(!doc.path || disposed)return
    if(busy){watchAgain=true;return}
    await exclusive(async()=>{
      fileAccess()
      const latest=editorDocument(id,doc.path!)
      if(latest.hash===doc.hash && latest.readOnly===doc.readOnly){conflict=undefined;return true}
      if(!doc.readOnly && channel.ready()){
        // Never silently replace a marked-up image with different pixels.
        const flushed=await channel.request({kind:'flush'})
        fileAccess()
        dirty=flushed.dirty
        if(dirty && (conflict || latest.readOnly || id==='image-markup' || doc.extension==='excalidraw.png')){
          autoSave=false
          conflict=latest.readOnly?undefined:latest.hash
          problem=latest.readOnly?t('文件已变为只读，请另存为。','This file is now read-only. Save a copy.'):undefined
          return true
        }
      }
      try {
        const reply=await channel.request({kind:'outside',doc:{
          content:documentInput(latest),readOnly:latest.readOnly,version:++version,
        }})
        live()
        doc=latest
        dirty=reply.dirty
        conflict=undefined
        if(doc.readOnly)autoSave=false
        problem=undefined
      } catch (error) {
        if(!dirty || latest.readOnly)throw error
        conflict=latest.hash
        autoSave=false
      }
      return true
    }).catch(()=>{
      problem=t('磁盘文件已变化或无法读取。请另存副本或重新载入。','File changed or unavailable. Save a copy or reload.')
      autoSave=false
      status()
    })
  }
  function watch() {
    stopWatch()
    const file=doc.path
    if(!file)return
    const listener=()=>void outside()
    watchFile(file,{persistent:false,interval:1100},listener)
    stopWatch=()=>unwatchFile(file,listener)
  }
  async function save(asCopy=false) {
    if(doc.readOnly)return false
    fileAccess(true)
    let source=doc
    if(!asCopy && conflict && doc.path){
      const choice=await dialog.showMessageBox(window,{type:'warning',defaultId:0,cancelId:0,
        buttons:[t('取消','Cancel'),t('覆盖','Overwrite')],
        message:t('覆盖磁盘上的“'+doc.name+'”？','Overwrite “'+doc.name+'” on disk?'),
        detail:t('这会替换其他应用写入的版本。若要同时保留两份，请取消并选择“另存为”。',
          'This replaces changes saved by another app. Cancel and use Save as to keep both versions.')})
      fileAccess(true)
      if(choice.response!==1)return false
      // Publish only against the version the user was warned about.
      source={...doc,hash:conflict}
    }
    const reply=await channel.request({kind:'snapshot'})
    fileAccess(true)
    if(!reply.dirty && doc.path && !asCopy)return true
    const bytes=reply.content?documentOutput(doc,reply.content):doc.bytes
    let target=doc.path
    if(asCopy || !target){
      const extension=doc.extension.split('.').at(-1)!
      const choice=await dialog.showSaveDialog(window,{
        title:t('另存为','Save as'),defaultPath:doc.name,
        filters:[{name:'.'+doc.extension,extensions:[extension]}],
      })
      fileAccess(true)
      if(choice.canceled || !choice.filePath)return false
      target=choice.filePath
    }
    doc=persistDocument(source,target,bytes,()=>fileAccess(true))
    conflict=undefined
    watch()
    problem=undefined
    if(reply.content){
      const ack=await channel.request({kind:'saved',revision:reply.revision})
      dirty=ack.dirty
    }
    return true
  }
  async function confirmClose() {
    if(!doc.readOnly && channel.ready()){
      const result=await channel.request({kind:'flush'})
      live()
      dirty=result.dirty
    }
    if(!dirty)return true
    const choice=await dialog.showMessageBox(window,{type:'question',defaultId:1,cancelId:0,
      buttons:[t('取消','Cancel'),t('保存','Save'),t('不保存','Discard')],
      message:t('保存对“'+doc.name+'”的更改？','Save changes to “'+doc.name+'”?'),
      detail:t('选择不保存会丢弃尚未写入文件的更改。','Discarding will lose the changes made in this editor.')})
    live()
    if(choice.response===1)return await save() && !dirty
    return choice.response===2
  }
  async function replace(next:EditorDocument) {
    const nextResources=editorResources(id,next.entry,{language,dark})
    if(!await confirmClose())return false
    // Save in the confirmation dialog may have just replaced the chosen file.
    // Re-read its current bytes AND fingerprint before disposing the old view.
    fileAccess()
    if(next.path)next=editorDocument(id,next.path)
    stopWatch()
    channel.reset()
    doc=next
    resources=nextResources
    version++
    dirty=false
    autoSave=false
    conflict=undefined
    problem=undefined
    await guest.loadURL(resources.url)
    live()
    watch()
    guest.focus()
    return true
  }
  async function action(command:EditorAction) {
    return exclusive(async()=>{
      if(command==='close')return confirmClose()
      if(command==='autoSave'){
        if(!canAutoSave())return false
        autoSave=!autoSave
        return true
      }
      if(command==='save' || command==='saveAs')return save(command==='saveAs')
      fileAccess()
      if(command==='new')return id==='excalidraw' && replace(initialDocument(id,en))
      if(command==='reload')return replace(doc.path?editorDocument(id,doc.path):initialDocument(id,en))
      const extensions=[...new Set(editorTypes(id).map(type=>type.split('.').at(-1)!))]
      const choice=await dialog.showOpenDialog(window,{title:t('打开文件','Open file'),properties:['openFile','noResolveAliases'],
        filters:[{name:editorTypes(id).map(ext=>'.'+ext).join(', '),extensions}]})
      fileAccess()
      const path=choice.filePaths[0]
      if(choice.canceled || !path)return false
      return replace(editorDocument(id,path))
    }).catch(()=>{
      autoSave=false
      problem=command==='open'||command==='reload'?
        t('无法打开。请检查文件类型、权限和大小限制。','Could not open this file. Check type, permissions and size.'):
        t('无法完成保存。请检查文件是否有冲突，或另存为副本。','Cannot save. Check for conflicting edits or save a copy.')
      status()
      return false
    })
  }
  guest.on('before-input-event',(event,input)=>{
    if(input.type!=='keyDown' || !(input.meta || input.control) || input.alt)return
    const key=input.key.toLowerCase()
    const command=key==='s'?(input.shift?'saveAs':'save'):key==='o'?'open':key==='w'?'close':undefined
    if(!command)return
    event.preventDefault()
    if(!input.isAutoRepeat)void action(command).then(ok=>{if(ok && command==='close')close()})
  })
  const onClose=(event:Electron.Event)=>{
    if(disposed)return
    event.preventDefault()
    void action('close').then(ok=>{
      if(ok && !disposed){close();if(!window.isDestroyed())window.close()}
    })
  }
  window.on('close',onClose)
  preferences.add(preference)
  return {
    get resources(){return resources},
    action,
    mounted(){watch();status()},
    appearance(next:boolean,scale:number){
      dark=next
      guest.setZoomFactor(scale)
      void channel.request({kind:'theme',dark}).catch(()=>{})
    },
    dispose(){
      disposed=true
      clearTimeout(timer)
      stopWatch()
      preferences.delete(preference)
      window.off('close',onClose)
      channel.reset()
    },
  }
}
export type EditorPanel=ReturnType<typeof editorPanel>
