import { dialog,session,WebContentsView } from 'electron'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { z } from 'zod'
import type { WindowEvents } from '../../shared/ipc.mts'
import type { PluginBounds, PluginPanelRequest } from '../../shared/contracts/plugins.mts'
import type { WindowContext } from '../workspace-types.mts'
import type { Page } from './actions.mts'
import type { PanelSession, PluginPanelHost, PluginRuntime } from './runtime.mts'
import { pluginItemCounts } from '../queries/plugin-items.mts'
import { localize } from './manifest.mts'
import { panelBounds,panelResources } from './panel-assets.mts'
import { pluginQuery } from './turns.mts'
import { editorPanel, type EditorPanel } from './editor-panel.mts'
import { panelNavigationHint } from './navigation-hint.mts'
import { chooseFile } from './panel-files.mts'

type Instance={key:string; hint:ReturnType<typeof panelNavigationHint>; editor?:EditorPanel; layout:(b:PluginBounds)=>void; close:(crashed?:boolean)=>void}
const envelope=z.strictObject({method:z.string().max(30),payload:z.unknown().optional()})

// One ephemeral partition, resource origin and IPC receiver per panel. No workbench channels.
export function pluginPanels(runtime:PluginRuntime):PluginPanelHost {
  const current=new Map<Page,Instance>()
  async function open(page:WindowContext,p:PluginPanelRequest,access:PanelSession) {
    const {window}=page
    const {key,language}=p
    const {row,manifest,spec,launch}=access
    const documentEditor='editor' in spec.panel
    const panel=documentEditor?undefined:panelResources(spec,language,p.dark,p.scale)
    const scheme=documentEditor?'boteam-editor':'boteam-plugin'
    let editor:EditorPanel|undefined
    const partition=session.fromPartition('plugin-'+randomUUID(),{cache:false})
    // No clipboard reads. The document tools can copy only on an explicit
    // user gesture via Chromium's sanitized clipboard-write permission.
    const permitted=(permission:string)=>documentEditor && permission==='clipboard-sanitized-write'
    partition.setPermissionCheckHandler((_contents,permission)=>permitted(permission))
    partition.setPermissionRequestHandler((_contents,permission,reply)=>reply(permitted(permission)))
    partition.setDevicePermissionHandler(()=>false)
    partition.setDisplayMediaRequestHandler((_request,reply)=>reply({}))
    partition.on('will-download',event=>event.preventDefault())
    const files=()=>editor?.resources??panel!
    partition.webRequest.onBeforeRequest((request,reply)=>reply({cancel:!files().accepts(request.url)}))
    partition.protocol.handle(scheme,request=>files().serve(request.url))
    const view=new WebContentsView({webPreferences:{
      preload:join(import.meta.dirname,documentEditor?'editor-guest.cjs':'guest.cjs'),session:partition,sandbox:true,contextIsolation:true,nodeIntegration:false,
      nodeIntegrationInWorker:false,nodeIntegrationInSubFrames:false,webviewTag:false,webSecurity:true,
      allowRunningInsecureContent:false,disableDialogs:true,devTools:false,spellcheck:false,navigateOnDragDrop:false,
      disableBlinkFeatures:'WebUSB,WebBluetooth,Serial,WebHID,FileSystemAccess,WebRTC,PaymentRequest',
    }})
    const guest=view.webContents
    guest.setWindowOpenHandler(()=>({action:'deny'}))
    guest.setWebRTCIPHandlingPolicy('disable_non_proxied_udp')
    guest.setAudioMuted(true)
    guest.on('will-navigate',event=>event.preventDefault())
    guest.on('will-frame-navigate',event=>event.preventDefault())
    guest.on('will-redirect',event=>event.preventDefault())
    guest.on('will-attach-webview',event=>event.preventDefault())
    guest.on('context-menu',event=>event.preventDefault())
    guest.on('will-prevent-unload',event=>event.preventDefault())
    const hint=panelNavigationHint(window)
    const panelLifetime=new AbortController()
    let done=false, mounted=false, pending=0, picking=false
    const layout=(b:PluginBounds)=>{
      if (!done && !window.isDestroyed()) view.setBounds(panelBounds(b,window.getContentBounds(),window.webContents.getZoomFactor()))
    }
    const close=(crashed=false)=>{
      if (done) return
      done=true
      hint.hide()
      panelLifetime.abort()
      editor?.dispose()
      current.delete(page)
      runtime.forget(access)
      if (mounted && !window.isDestroyed()) window.contentView.removeChildView(view)
      if (!guest.isDestroyed()) guest.close({waitForBeforeUnload:false})
      partition.protocol.unhandle(scheme)
      partition.webRequest.onBeforeRequest(null)
      void partition.clearStorageData().catch(()=>{})
      if (!window.isDestroyed() && !window.webContents.isDestroyed() && page.documentRevision===access.document) {
        const message:WindowEvents['workspace:pluginClosed']={key,crashed}
        window.webContents.send('workspace:pluginClosed',message)
      }
    }
    function live() {
      if (done || window.isDestroyed() || guest.isDestroyed() || guest.getURL()!==files().url) throw new Error('Closed')
      runtime.check(access)
    }
    try {
      if(documentEditor){
        editor=editorPanel(runtime,page,p,access,guest,close)
        guest.setZoomFactor(p.scale)
      }
    } catch(error) {close(true);throw error}
    current.set(page,{key,layout,close,editor,hint})
    guest.once('destroyed',()=>close(true))
    guest.once('unresponsive',()=>close(true))
    guest.once('render-process-gone',()=>close(true))
    guest.on('before-input-event',(event,input)=>{
      if (input.type!=='keyDown') return
      // Editor keystrokes do not bubble up to the navigation rail.
      if (input.key==='Escape') hint.hide()
      if (documentEditor) return
      if (input.key==='Escape' || ((input.meta || input.control) && input.key.toLowerCase()==='w')) {
        event.preventDefault()
        close()
      }
    })
    async function call(method:string,payload:unknown) {
      live()
      if (method==='close') {setImmediate(()=>close());return}
      if (method==='info') return {language,dark:p.dark,scale:p.scale,version:manifest.version,
        settings:runtime.store.settings(row.id,manifest),
        toolReady:spec.tool?.backend==='https' ? !!runtime.remote?.binding(access) : !!spec.tool && !!runtime.workerTool}
      if (method==='file.initial') return runtime.initialFile(access)
      if (method==='storage.read') return runtime.read(access)
      if (method==='storage.write') {
        const data=z.strictObject({revision:z.number().int().nonnegative(),value:z.string()}).parse(payload)
        return runtime.write(access,data.revision,data.value)
      }
      if (method==='items.readCounts' && launch.scope?.chatId) {
        runtime.check(access,method)
        const {botId,chatId}=launch.scope
        const counts=pluginItemCounts(runtime.store.db,botId,chatId)
        runtime.store.audit(row.id,manifest.version,'counts')
        return counts
      }
      if (method==='worker.run' && runtime.workerCall) {
        runtime.check(access,method)
        const {action,input}=z.strictObject({action:z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/),input:z.unknown().optional()}).parse(payload)
        const value=await runtime.workerCall(access,action,input,panelLifetime.signal)
        live()
        return value
      }
      if (method==='tool.use' && spec.tool?.backend==='https' && runtime.remote && !picking) {
        runtime.check(access,method)
        const {query}=pluginQuery.parse(payload)
        const binding=runtime.remote.binding(access)
        if (!binding || !window.isVisible() || window.isMinimized() || !mounted) throw new Error('Unavailable')
        picking=true
        try {
          const approval=await dialog.showMessageBox(window,{
            type:'warning',cancelId:0,defaultId:0,buttons:language==='en'?['Cancel','Search once']:['取消','仅查询一次'],
            message:language==='en'?'Send this query to the service?':'允许向此服务发送查询内容？',
            detail:[binding.destination,manifest.id+' · '+spec.tool.name,JSON.stringify({query}),
              language==='en'?'The plugin panel will receive the result.':'结果将交给此插件面板。'].join('\n'),
          })
          live()
          if (approval.response!==1) return null
          runtime.store.audit(row.id,manifest.version,'tool')
          const result=await runtime.remote.search(access,binding.revision,query,panelLifetime.signal)
          live()
          return result
        } finally {picking=false}
      }
      if ((method==='file.open' || method==='file.save') && !picking) {
        runtime.check(access,method)
        // The isolated preload checks DOM focus and transient user activation. Native
        // window focus alone is unreliable when a child WebContentsView owns input.
        if (!window.isVisible() || window.isMinimized() || !mounted) throw new Error('Panel is not visible')
        picking=true
        try {
          const source=row.source==='builtin'?'BoTeam':language==='en'?'External plugin':'外部插件'
          return await chooseFile(dialog,window,source+' · '+localize(manifest.name,language),method==='file.open',payload,live)
        } finally {picking=false}
      }
      throw new Error('Method unavailable')
    }
    if(!documentEditor)guest.ipc.handle('plugin:call',async (event,wire:unknown)=>{
      if (event.sender!==guest || event.senderFrame!==guest.mainFrame || event.senderFrame?.url!==files().url ||
          pending>=8 || typeof wire!=='string' || wire.length>3145728) throw new Error('Invalid plugin call')
      pending++
      try {
        const {method,payload}=envelope.parse(JSON.parse(wire))
        if (Buffer.byteLength(wire)>(method==='file.save'?3145728:65536)) throw new Error('Over limit')
        return await call(method,payload)
      } catch {
        // Never leak local file paths, credentials, database errors or host call stacks.
        throw new Error(language==='en'?'Request denied. Check permissions, size and current version.':'操作失败。请检查权限、文件大小和数据版本。')
      } finally {pending--}
    })
    try {
      await guest.loadURL(files().url)
      live()
      window.contentView.addChildView(view)
      mounted=true
      layout(p.bounds)
      editor?.mounted()
      guest.focus()
    } catch {
      close(true)
      throw new Error(language==='en'?'The plugin panel could not open.':'插件面板无法打开。')
    }
  }
  return {open,
    async editorAction(page,key,action) {
      const item=current.get(page)
      // A failed or crashed open leaves only the renderer's error page.
      if(!item)return action==='close'
      if(item.key!==key || !item.editor)return false
      const ok=await item.editor.action(action)
      if(ok && action==='close')item.close()
      return ok
    },
    appearance(page,key,dark,scale) {
      const item=current.get(page)
      if(item?.key===key)item.editor?.appearance(dark,scale)
    },
    navigationHint(page,key,hint) {
      const item=current.get(page)
      if(!item || item.key!==key)return false
      if(hint)return item.hint.show(hint)
      item.hint.hide()
      return true
    },
    async prepareQuit() {
      for(const item of current.values()){
        if(item.editor && !await item.editor.action('close'))return false
      }
      return true
    },
    layout(page,key,bounds) {
    const item=current.get(page)
    if (item?.key===key) item.layout(bounds)
  },close(page,key) {
    const item=current.get(page)
    if (item && (!key || key===item.key)) item.close()
  }}
}
