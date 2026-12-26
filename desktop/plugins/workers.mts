import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { authorizeLaunch, type Authority, type PluginRuntime } from './runtime.mts'
import type { PluginEvent } from '../../shared/contracts/plugins.mts'

export type SpawnWorker=(receive:(value:unknown)=>void,exit:()=>void)=>{send:(wire:string)=>void;stop:()=>void}
type Job={
  id:string; wire:string; verify?:()=>void; alarm?:NodeJS.Timeout
  resolve:(value:unknown)=>void; reject:(e:Error)=>void; detach:()=>void
}
type ProcessState={
  key:string; access:Authority; port:ReturnType<SpawnWorker>; pending:Map<string,Job>; queue:Job[]
  running:boolean; closed:boolean; timer?:NodeJS.Timeout; done:ReturnType<typeof Promise.withResolvers<void>>
}
const response=z.discriminatedUnion('kind',[
  z.strictObject({kind:z.literal('ready'),protocol:z.literal(2),digest:z.string()}),
  z.strictObject({kind:z.literal('result'),id:z.uuid(),value:z.unknown().optional(),error:z.boolean().optional()}),
])
const unavailable=()=>new Error('插件进程已停止、未就绪或授权已过期。')

// This is a lifecycle boundary for explicitly trusted code, never an OS sandbox.
export class PluginWorkers {
  readonly runtime:PluginRuntime
  readonly #spawn:SpawnWorker
  readonly #states=new Map<string,ProcessState>()
  readonly #closing=new Map<string,ProcessState>()
  readonly #crashes=new Map<string,number[]>()
  #sequence=0
  #generation=0
  #closed=false
  readonly #refresh=()=>this.refresh()
  constructor(runtime:PluginRuntime,spawn:SpawnWorker) {
    this.runtime=runtime
    this.#spawn=spawn
    runtime.workerTool=(access,query,signal,verify)=>this.tool(access,query,signal,verify)
    runtime.workerCall=(access,action,input,signal)=>this.call(access,action,input,signal)
    runtime.onClear.add(()=>{
      this.#generation++
      for (const state of this.#states.values()) this.#end(state,false)
    })
    runtime.observe=(access,kind,status)=>this.observe(access,kind,status)
    runtime.shutdown=()=>this.shutdown()
  }
  #live(access:Authority) {
    if (this.#closed) throw unavailable()
    const now=authorizeLaunch(this.runtime.store,access.launch)
    if (!now.spec.worker || now.row.digest!==access.row.digest || now.partition!==access.partition) throw unavailable()
  }
  refresh() {
    for (const state of this.#states.values()) {
      try {this.#live(state.access)} catch {this.#end(state,false)}
    }
  }
  #start(access:Authority):ProcessState {
    const key=access.row.id+':'+access.partition
    const state=this.#states.get(key)
    if (state) {
      if (state.access.row.revision!==access.row.revision) throw unavailable()
      return state
    }
    if (this.#closing.has(key) || this.#states.size>=16 || !access.spec.worker) throw unavailable()
    const {store}=this.runtime
    store.audit(access.row.id,access.manifest.version,'worker')
    const port=this.#spawn(raw=>this.#receive(item,raw),()=>{
      this.#closing.delete(key)
      item.done.resolve()
      if (!item.closed) this.#end(item,true,true)
    })
    const item:ProcessState={key,access,port,queue:[],pending:new Map(),running:false,closed:false,
      done:Promise.withResolvers<void>()}
    this.#states.set(key,item)
    this.runtime.onRefresh.add(this.#refresh)
    item.timer=setTimeout(()=>this.#end(item,true),5000)
    try {port.send(JSON.stringify({kind:'start',protocol:2,digest:access.row.digest,script:access.spec.worker.script}))}
    catch {this.#end(item,true);throw unavailable()}
    return item
  }
  #receive(state:ProcessState,raw:unknown) {
    if (state.closed) return
    try {
      this.#live(state.access)
      if (typeof raw!=='string' || Buffer.byteLength(raw)>65536) throw unavailable()
      const data=response.parse(JSON.parse(raw))
      if (data.kind==='ready') {
        if (state.running || data.digest!==state.access.row.digest) throw unavailable()
        state.running=true
        clearTimeout(state.timer)
        this.#flush(state)
        return
      }
      const job=state.pending.get(data.id)
      if (!job) return
      clearTimeout(job.alarm)
      state.pending.delete(job.id)
      job.detach()
      if (data.error) job.reject(new Error('插件进程未能完成请求。'))
      else job.resolve(data.value)
      this.#flush(state)
    } catch {this.#end(state,true)}
  }
  #flush(state:ProcessState) {
    while (state.running && !state.closed && state.pending.size<8 && state.queue.length) {
      const job=state.queue.shift()!
      try {job.verify?.()} catch {job.detach();job.reject(unavailable());continue}
      state.pending.set(job.id,job)
      job.alarm=setTimeout(()=>this.#end(state,true),10000)
      try {this.#live(state.access);state.port.send(job.wire)}
      catch {this.#end(state,false)}
    }
  }
  #end(state:ProcessState,failure:boolean,exited=false) {
    if (state.closed) return
    state.closed=true
    clearTimeout(state.timer)
    this.#states.delete(state.key)
    if (!this.#states.size) this.runtime.onRefresh.delete(this.#refresh)
    for (const job of [...state.pending.values(),...state.queue]) {
      clearTimeout(job.alarm)
      job.detach()
      job.reject(unavailable())
    }
    state.pending.clear()
    state.queue.length=0
    if (!exited) {
      this.#closing.set(state.key,state)
      state.port.stop()
    }
    const {store}=this.runtime
    if (failure && !store.ctx.lifetime.aborted) {
      const {id,digest,revision}=state.access.row
      const key=id+':'+digest
      const times=(this.#crashes.get(key)??[]).filter(t=>t>Date.now()-300000)
      times.push(Date.now())
      if (times.length<3) {this.#crashes.set(key,times);return}
      this.#crashes.delete(key)
      try {store.quarantine(id,revision)} catch {store.blocked.add(id);this.refresh()}
    }
  }
  async #send(access:Authority,kind:'event'|'call'|'tool',action:string,input:unknown,signal?:AbortSignal,verify?:()=>void) {
    const generation=this.#generation
    const validate=()=>{
      if (signal?.aborted || generation!==this.#generation) throw unavailable()
      this.#live(access)
      verify?.()
    }
    validate()
    const id=randomUUID()
    const wire=JSON.stringify({id,kind,action,input})
    if (Buffer.byteLength(wire)>65536) throw new Error('插件进程消息过大。')
    const stopping=this.#closing.get(access.row.id+':'+access.partition)
    if (stopping) {
      let timer:NodeJS.Timeout|undefined
      try {
        await Promise.race([stopping.done.promise,new Promise<never>((_,reject)=>{
          timer=setTimeout(()=>reject(unavailable()),2500)
        })])
      } finally {clearTimeout(timer)}
      validate()
    }
    const state=this.#start(access)
    if (state.queue.length>=64) throw new Error('插件进程忙，请稍后重试。')
    return new Promise<unknown>((resolve,reject)=>{
      const cancel=()=>{
        const index=state.queue.indexOf(job)
        if (index>=0) state.queue.splice(index,1)
        // Keep an in-flight job counted until the worker acknowledges or times
        // out, even if its caller is gone. Never reuse its eventual reply.
        else if (state.pending.has(id)) {
          try {state.port.send(JSON.stringify({kind:'cancel',id}))} catch {this.#end(state,false)}
        }
        reject(unavailable())
      }
      const job:Job={id,wire,resolve,reject,verify:validate,detach:()=>signal?.removeEventListener('abort',cancel)}
      state.queue.push(job)
      signal?.addEventListener('abort',cancel,{once:true})
      this.#flush(state)
    })
  }
  call(access:Authority,action:string,input:unknown,signal?:AbortSignal) {
    return this.#send(access,'call',action,input,signal)
  }
  tool(access:Authority,query:string,signal:AbortSignal,verify:()=>void) {
    if (access.spec.tool?.backend!=='worker') throw unavailable()
    this.#live(access)
    const notes=access.spec.features.includes('storage.local') ? this.runtime.localData(access).value : undefined
    return this.#send(access,'tool',access.spec.tool.name,{query,notes},signal,verify)
  }
  observe(access:Authority,event:PluginEvent,status?:'completed'|'failed') {
    if (!access.spec.worker?.events.includes(event)) return
    void this.#send(access,'event',event,{sequence:++this.#sequence,status}).catch(()=>{})
  }
  async shutdown() {
    this.#closed=true
    for (const state of this.#states.values()) this.#end(state,false)
    if (!this.#closing.size) return
    let timer:NodeJS.Timeout|undefined
    try {
      await Promise.race([Promise.all([...this.#closing.values()].map(s=>s.done.promise)),
        new Promise<void>(resolve=>{timer=setTimeout(resolve,3000)})])
    } finally {clearTimeout(timer)}
  }
}
