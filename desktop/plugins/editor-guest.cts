// The document guest has no path, general IPC, workbench, worker or panel APIs.
import type { EditorBridge, EditorRequest } from './editor-protocol.mts'

const {contextBridge,ipcRenderer}:typeof import('electron')=require('electron')
let subscribed=false
const gesture=()=>{
  if(!document.hasFocus() || !navigator.userActivation?.isActive)throw new Error('Click to continue')
}
const api:EditorBridge={
  start:()=>ipcRenderer.invoke('editor:start'),
  update:item=>ipcRenderer.send('editor:update',item),
  exportFile:async input=>{gesture();return ipcRenderer.invoke('editor:export',input)},
  openLink:async url=>{gesture();return ipcRenderer.invoke('editor:link',url)},
  subscribe(respond) {
    if(subscribed)throw new Error('Already connected')
    subscribed=true
    ipcRenderer.on('editor:request',(_event,key:string,item:EditorRequest)=>{
      void Promise.resolve().then(()=>respond(item)).then(
        reply=>ipcRenderer.send('editor:reply',key,reply),
        ()=>ipcRenderer.send('editor:reply',key,null))
    })
  },
}
contextBridge.exposeInMainWorld('editorHost',api)
