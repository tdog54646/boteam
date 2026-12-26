// This process runs ONLY user-approved native code. compileFunction is a loader, not a sandbox.
const {compileFunction}:typeof import('node:vm')=require('node:vm')
type Handler=(action:string,input:unknown,signal:AbortSignal)=>unknown
interface WorkerModule {call?:Handler; tool?:Handler; observe?:Handler}
const pending=new Map<string,AbortController>()
const port=process.parentPort
if (!port) throw new Error('Missing utility process port')
let loaded:WorkerModule|undefined
port.on('message',async event=>{
  if (typeof event.data!=='string') return
  const packet=JSON.parse(event.data)
  if (packet.kind==='stop') process.exit(0)
  if (!loaded) {
    if (packet.kind!=='start' || packet.protocol!==2 || typeof packet.script!=='string') process.exit(1)
    const api:WorkerModule={}
    compileFunction('"use strict";\n'+packet.script,['exports'],{filename:'approved-plugin.js'})(api)
    loaded=api
    port.postMessage(JSON.stringify({kind:'ready',protocol:2,digest:packet.digest}))
    return
  }
  if (packet.kind==='cancel') {
    pending.get(packet.id)?.abort()
    return
  }
  const controller=new AbortController()
  pending.set(packet.id,controller)
  try {
    const handler=packet.kind==='call' ? loaded.call : packet.kind==='event' ? loaded.observe : loaded.tool
    if (typeof handler!=='function') throw new Error('Missing handler')
    const value=await handler(packet.action,packet.input,controller.signal)
    controller.signal.throwIfAborted()
    const response=JSON.stringify({kind:'result',id:packet.id,value})
    if (Buffer.byteLength(response)>65536) throw new Error('Result too large')
    port.postMessage(response)
  } catch {port.postMessage(JSON.stringify({kind:'result',id:packet.id,error:true}))}
  finally {pending.delete(packet.id)}
})
