import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { WebContents } from 'electron'
import type { EditorReply, EditorRequest, EditorStart, EditorUpdate } from './editor-protocol.mts'
import { maxDocument } from './editor-files.mts'

const replySchema=z.strictObject({
  dirty:z.boolean(),revision:z.number().int().nonnegative(),
  content:z.discriminatedUnion('kind',[
    z.strictObject({kind:z.literal('text'),text:z.string().max(maxDocument)}),
    z.strictObject({kind:z.literal('bytes'),bytes:z.instanceof(ArrayBuffer).refine(data=>data.byteLength<=maxDocument)}),
  ]).optional(),
})
const storageKey=z.enum(['orca-excalidraw-theme','orca-excalidraw-library',
  'orca-excalidraw-library-unreadable','orca-excalidraw-picture-look'])
export const storageValue=z.string().max(5*1024*1024)
export const storedPreference=z.object({key:storageKey,value:storageValue})
const updateSchema=z.discriminatedUnion('kind',[
  z.strictObject({kind:z.literal('dirty'),dirty:z.boolean()}),
  z.strictObject({kind:z.literal('storage'),key:storageKey,value:storageValue.nullable()}),
  z.strictObject({kind:z.literal('view'),value:z.strictObject({scrollX:z.number(),scrollY:z.number(),zoom:z.number().positive()})}),
])

interface Callbacks {
  live:()=>string
  start:()=>EditorStart
  update:(item:EditorUpdate)=>void
  exportFile:(input:unknown)=>Promise<unknown>
  openLink:(url:string)=>Promise<unknown>
}

// A reply is bound to one outstanding request in the current document, not just
// its webContents. Navigating, revoking or closing rejects all old requests.
export function editorChannel(guest:WebContents,callbacks:Callbacks) {
  type Pending={accept:(value:unknown)=>void;cancel:()=>void}
  const pending=new Map<string,Pending>()
  let initialized=false
  const reset=()=>{
    initialized=false
    for(const entry of pending.values())entry.cancel()
    pending.clear()
  }
  function request(item:EditorRequest) {
    callbacks.live()
    if(!initialized || pending.size>=12)return Promise.reject(new Error('Editor unavailable'))
    return new Promise<EditorReply>((resolve,reject)=>{
      const key=randomUUID()
      const timer=setTimeout(cancel,15000)
      function cleanup(){pending.delete(key);clearTimeout(timer)}
      function cancel(){cleanup();reject(new Error('Editor did not acknowledge the document'))}
      pending.set(key,{cancel,accept(value){
        cleanup()
        const parsed=replySchema.safeParse(value)
        if(!parsed.success || item.kind!=='snapshot' && parsed.data.content)return cancel()
        resolve(parsed.data)
      }})
      try {guest.send('editor:request',key,item)} catch {cancel()}
    })
  }
  function accepts(event:Electron.IpcMainEvent|Electron.IpcMainInvokeEvent) {
    try {
      const url=callbacks.live()
      return event.sender===guest && event.senderFrame===guest.mainFrame && guest.mainFrame.url===url
    } catch {return false}
  }
  guest.ipc.handle('editor:start',event=>{
    if(!accepts(event) || initialized)throw new Error('Editor unavailable')
    initialized=true
    try {return callbacks.start()} catch {throw new Error('Document unavailable')}
  })
  guest.ipc.on('editor:update',(event,value:unknown)=>{
    if(!initialized || !accepts(event))return
    const data=updateSchema.safeParse(value)
    if(data.success)callbacks.update(data.data)
  })
  guest.ipc.on('editor:reply',(event,key:unknown,value:unknown)=>{
    if(typeof key==='string' && accepts(event))pending.get(key)?.accept(value)
  })
  guest.ipc.handle('editor:export',async(event,input:unknown)=>{
    if(!initialized || !accepts(event))throw new Error('Editor unavailable')
    try {return await callbacks.exportFile(input)} catch {throw new Error('Export failed')}
  })
  guest.ipc.handle('editor:link',async(event,url:unknown)=>{
    if(!initialized || !accepts(event) || typeof url!=='string' || url.length>4096)return {opened:false}
    try {return await callbacks.openLink(url)} catch {return {opened:false}}
  })
  return {request,reset,ready:()=>initialized}
}
