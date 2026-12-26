// Kept deliberately separate from the workbench preload. No paths, IPC primitives or generic host commands.
const {contextBridge,ipcRenderer}:typeof import('electron')=require('electron')
let pending=0
async function call(method:string,payload?:unknown) {
  if (++pending>8) {pending--;throw new Error('Panel is busy')}
  try {
    const wire=JSON.stringify({method,payload})
    const max=method==='file.save'? 3*1024*1024: 65536
    if (wire.length>max || new TextEncoder().encode(wire).length>max) throw new Error('Payload too large')
    return await ipcRenderer.invoke('plugin:call',wire)
  } finally {pending--}
}
function gesture(method:string,payload?:unknown) {
  if (!document.hasFocus() || !navigator.userActivation?.isActive) return Promise.reject(new Error('Click a button to select a file'))
  return call(method,payload)
}
contextBridge.exposeInMainWorld('plugin', {
  info:()=>call('info'),
  read:()=>call('storage.read'),
  write:(revision:number,value:string)=>call('storage.write',{revision,value}),
  initialFile:()=>call('file.initial'),
  openFile:(type:'text'|'image'='text')=>gesture('file.open',{type}),
  saveFile:(name:string,data:string)=>gesture('file.save',{name,data}),
  counts:()=>call('items.readCounts'),
  search:(query:string)=>gesture('tool.use',{query}),
  worker:(action:string,input?:unknown)=>call('worker.run',{action,input}),
  close:()=>call('close'),
})
