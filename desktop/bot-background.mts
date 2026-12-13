export type MaintenanceTrigger = 'auto' | 'manual' | 'recheck'
export interface TidyRequest { trigger: MaintenanceTrigger, at: number }
interface TidyJob extends TidyRequest, PromiseWithResolvers<void> {
  run(request: TidyRequest): Promise<void>
}

// Some third-party adapters ignore cancellation. Never hold up app shutdown
// or the next setup attempt while waiting for their promises to settle.
export async function bounded<T>(signal: AbortSignal, work: () => T | Promise<T>): Promise<T> {
  signal.throwIfAborted()
  let cancel!: () => void
  const stopped = new Promise<never>((_,reject)=>{
    cancel=()=>reject(signal.reason)
    signal.addEventListener('abort',cancel,{once:true})
  })
  try { return await Promise.race([work(),stopped]) }
  finally { signal.removeEventListener('abort',cancel) }
}

// Manual upkeep goes ahead of scheduled work. A waiting nightly job can
// become a manual run without creating another reader for the same Bot.
export class TidyQueue {
  waiting=new Map<string, TidyJob>()
  running=0
  closed=false
  schedule(id: string, trigger: MaintenanceTrigger, at: number, run: TidyJob['run']) {
    const job={trigger,at,run,...Promise.withResolvers<void>()}
    this.waiting.set(id,job)
    this.drain()
    return job.promise
  }
  promote(id: string, trigger: MaintenanceTrigger, at: number) {
    const job=this.waiting.get(id)
    if (job?.trigger==='auto' && trigger!=='auto') Object.assign(job,{trigger,at})
  }
  drain() {
    while (!this.closed && this.running<2 && this.waiting.size) {
      const [id,job]=[...this.waiting].find(([,entry])=>entry.trigger!=='auto') || this.waiting.entries().next().value!
      this.waiting.delete(id)
      this.running++
      job.run(job).then(job.resolve,job.reject).finally(()=>{
        this.running--
        this.drain()
      })
    }
  }
  close() {
    this.closed=true
    for (const job of this.waiting.values()) job.resolve()
    this.waiting.clear()
  }
}
