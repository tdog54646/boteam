import type { EditorContent } from './editor-files.mts'
import type { DocumentState, EditorBridge, EditorOptions } from './editor-protocol.mts'

declare const editorHost:EditorBridge

type Codec={
  decode:(content:EditorContent)=>unknown
  encode:(value:unknown)=>EditorContent
  merge?:(base:unknown,outside:unknown,mine:unknown)=>unknown
}
type Listener=(value?:unknown)=>unknown

// Serialized into the packaged editor's own JavaScript realm before its entry
// script. Keep the codec, DOM nodes, libraries and callbacks in that realm.
// Only document bytes and the explicit bridge messages cross the boundary.
export function editorClient(options:EditorOptions) {
  const host=editorHost
  const listeners=new Map<string,Set<Listener>>()
  function on(event:string,listener:Listener) {
    const set=listeners.get(event)??new Set<Listener>()
    listeners.set(event,set)
    set.add(listener)
    return {dispose(){set.delete(listener)}}
  }
  async function emit(event:string,value?:unknown) {
    for(const fn of [...(listeners.get(event)??[])])await fn(value)
  }
  const root=document.documentElement
  root.lang=options.language==='zh'?'zh-CN':'en'
  const theme=(dark:boolean)=>{
    root.classList.toggle('dark',dark)
    root.classList.toggle('light',!dark)
    root.style.colorScheme=dark?'dark':'light'
    const colors={
      background:['#ffffff','#171717'],foreground:['#171717','#fafafa'],muted:['#f5f5f5','#262626'],
      'muted-foreground':['#737373','#a3a3a3'],accent:['#f5f5f5','#343434'],'accent-foreground':['#171717','#fafafa'],
      border:['#e5e5e5','#393939'],input:['#e5e5e5','#404040'],primary:['#171717','#fafafa'],
      'primary-foreground':['#fafafa','#171717'],ring:['#a3a3a3','#737373'],destructive:['#dc2626','#f87171'],
      popover:['#fff','#222'],'popover-foreground':['#171717','#fafafa'],card:['#fff','#202020'],
      'card-foreground':['#171717','#fafafa'],
    }
    for(const [key,values] of Object.entries(colors))root.style.setProperty('--orca-'+key,values[dark?1:0]!)
  }
  theme(options.dark)

  // A fresh storage area per frame. Mirror just the editors' declared keys
  // through the install-scoped store, including writes from another window.
  const keys=/^orca-excalidraw-(?:theme|library(?:-unreadable)?|picture-look)$/
  const put=Storage.prototype.setItem,remove=Storage.prototype.removeItem
  const storage=(key:string,value:string|null)=>{
    if(!keys.test(key))return
    if(value===null)remove.call(localStorage,key)
    else put.call(localStorage,key,value)
  }
  const initial=host.start().then(start=>{
    for(const [key,value] of Object.entries(start.storage)) storage(key,value)
    Storage.prototype.setItem=function(key:string,value:string){
      put.call(this,key,value)
      if(this===localStorage && keys.test(key))host.update({kind:'storage',key,value})
    }
    Storage.prototype.removeItem=function(key:string){
      remove.call(this,key)
      if(this===localStorage && keys.test(key))host.update({kind:'storage',key,value:null})
    }
    return start
  })
  function ownContent(content:EditorContent):EditorContent {
    if(content.kind==='text')return content
    // Give the editor a copy with its own realm’s ArrayBuffer prototype.
    return {...content,bytes:new Uint8Array(content.bytes).slice().buffer}
  }
  let base:unknown,value:unknown,pending:unknown,view:unknown,doc:DocumentState|undefined
  let codec:Codec|undefined,revision=0,saved=0,sent=-1,disposed=false
  const dirty=()=>revision!==saved
  let notified=false
  const notify=()=>{
    if(notified===dirty())return
    notified=dirty()
    host.update({kind:'dirty',dirty:notified})
  }
  async function session(handler:Codec) {
    const start=await initial
    if(codec)throw new Error('Document already open')
    codec=handler
    view=start.view
    doc={version:start.version,content:ownContent(start.content),readOnly:start.readOnly}
    base=value=handler.decode(doc.content)
    return {
      get value(){return value},
      get readOnly(){return doc?.readOnly??true},
      change(next:unknown) {
        if(disposed || doc?.readOnly)return
        value=next
        revision++
        notify()
      },
      // Flush updates the document buffer without saving it to disk.
      async flush(){if(disposed)throw new Error('Document closed')},
      onReplace:(callback:Listener)=>on('replace',callback),
      dispose(){disposed=true;listeners.clear()},
    }
  }
  const api={
    locale:root.lang,on,
    host:{has:(name:string)=>name==='files.saveAs'?options.exportFiles:name==='shell.openExternal' && options.links},
    document:{
      session,
      onDidChange(callback:Listener) {
        const sub=on('document',callback)
        if(doc)callback(doc)
        return sub
      },
      getViewState:()=>view??null,
      setViewState(next:unknown){view=next;host.update({kind:'view',value:next})},
    },
    files:options.exportFiles?{saveAs:host.exportFile}:{},
    shell:options.links?{openExternal:host.openLink}:{},
  }
  Object.defineProperty(window,'orca',{value:api})
  host.subscribe(async request=>{
    const result=()=>({dirty:dirty(),revision})
    if(request.kind==='storage'){
      const {key,value:next}=request
      const oldValue=localStorage.getItem(key)
      storage(key,next)
      window.dispatchEvent(new StorageEvent('storage',{key,oldValue,newValue:next,storageArea:localStorage}))
    }else if(request.kind==='theme'){
      theme(request.dark)
      await emit('theme',request.dark?'dark':'light')
    }else if(codec && doc && !disposed){
      if(request.kind==='saved') {
        if(request.revision===sent){
          base=pending
          pending=undefined
          saved=sent
          notify()
        }
      }else{
        await emit('editor.flush')
        if(request.kind==='outside'){
          const outside={...request.doc,content:ownContent(request.doc.content)}
          const latest=codec.decode(outside.content)
          if(dirty() && (!codec.merge || latest && typeof latest==='object' && 'error' in latest))
            throw new Error('Cannot merge the file')
          value=dirty() && codec.merge?codec.merge(base,latest,value):latest
          base=latest
          doc=outside
          await emit('document',doc)
          await emit('replace',value)
        }else if(request.kind==='snapshot' && dirty()){
          if(value && typeof value==='object' && (('pending' in value && value.pending) || ('stale' in value && value.stale)))
            throw new Error('Edits have not been resolved')
          const content=codec.encode(value)
          sent=revision
          pending=value
          return {...result(),content}
        }
      }
    }
    return result()
  })
}
