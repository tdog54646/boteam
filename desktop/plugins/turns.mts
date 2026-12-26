import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { PluginLaunch, PluginOffer } from '../../shared/contracts/plugins.mts'
import type { Submission } from '../../shared/chat-commands.mts'
import type { AgentApprove, HostTool } from '../adapters/types.mts'
import type { EnqueueOptions, QueuedTurn, TurnAttempt } from '../workspace-types.mts'
import { redact } from '../native.mts'
import { dismissRequest } from '../turns/requests.mts'
import type { Page } from './actions.mts'
import { authorizeLaunch, launchFields, type PluginRuntime } from './runtime.mts'
import { digest, digestString, versionNumber } from './manifest.mts'
import { pluginSubject, scopeSchema } from './policy.mts'

const error=()=>new Error('本轮插件工具未获授权或已变化，请重新选择后发送。')
const selection=z.strictObject({id:z.uuid(),version:versionNumber,name:z.string().max(48),ref:z.uuid()})
const request=z.strictObject({
  launch:z.strictObject({...launchFields,scope:scopeSchema}),
  selection,stamp:digestString,expires:z.number().int(),epoch:z.uuid(),
})
type Request=z.infer<typeof request>
export const pluginQuery=z.strictObject({query:z.string().min(1).max(400).refine(value=>
  !!value.trim() && value.isWellFormed() && redact(value)===value && !/[\p{Cc}\p{Cf}]/u.test(value))})
const schema={type:'object',properties:{query:{type:'string',minLength:1,maxLength:400}},required:['query'],additionalProperties:false}
export function allowsTurnTool(mode:{permission?:string|null;planMode?:boolean}) {
  return !mode.planMode && !['read-only','ask','plan'].includes(mode.permission??'')
}

// Preview references are scoped to the sending document and are consumed by a
// unique constraint in the message transaction. An aborted batch can be retried.
export class PluginTurns {
  readonly runtime:PluginRuntime
  #refs=new WeakMap<Page,Map<string,{document?:number;data:Request}>>()
  #epoch=randomUUID()
  constructor(runtime:PluginRuntime) {
    this.runtime=runtime
    runtime.onClear.add(()=>{this.#epoch=randomUUID();this.#refs=new WeakMap()})
  }
  forget(page:Page){this.#refs.delete(page)}
  #inspect(launch:PluginLaunch) {
    const {runtime}=this
    const {store}=runtime
    const {scope}=launch
    if(!scope?.chatId)throw error()
    const access=authorizeLaunch(store,launch)
    const tool=access.spec.tool
    const owner=pluginSubject(store.ctx,scope)
    if(!tool || owner.kind!=='private' || !['codex','claude'].includes(owner.provider) ||
        !store.ctx.supportsTurnTool?.(owner.provider,scope) ||
        store.db.get("SELECT 1 FROM tasks WHERE chatId=? AND json_extract(runSettings,'$.guestMention')=1 LIMIT 1",scope.chatId))throw error()
    const remote=tool.backend==='https'?runtime.remote?.binding(access):undefined
    if(tool.backend==='https'?!remote:!runtime.workerTool)throw error()
    const local=tool.backend==='worker' && access.spec.features.includes('storage.local') ? runtime.localData(access).revision : null
    const stamp=digest(JSON.stringify([owner.binding,owner.generation,access.partition,access.row.digest,
      access.row.revision,remote?.revision,local]))
    return {access,owner,tool,stamp,remote}
  }
  offer(page:Page,launch:PluginLaunch):PluginOffer|undefined {
    try {
      if(!launch.scope?.chatId || launch.scope.chatId!==page.viewedChatId)return
      const {access,stamp,tool,remote}=this.#inspect(launch)
      let refs=this.#refs.get(page)
      if(!refs)this.#refs.set(page,refs=new Map())
      const now=Date.now()
      for(const [ref,entry] of refs)if(entry.data.expires<=now)refs.delete(ref)
      if(refs.size>=1024)return
      const selection={id:launch.id,version:access.manifest.version,name:tool.name,ref:randomUUID()}
      const expires=now+300000
      refs.set(selection.ref,{document:page.documentRevision,
        data:{epoch:this.#epoch,selection,expires,launch:{...launch,scope:launch.scope},stamp}})
      return {selection,expires,description:tool.description,destination:remote?.destination??null}
    }catch{return}
  }
  #validate(data:Request,task:QueuedTurn) {
    const {selection,launch}=data
    const current=this.#inspect(launch)
    if(data.epoch!==this.#epoch || data.stamp!==current.stamp || Date.now()>=data.expires ||
      selection.name!==current.tool.name || selection.id!==launch.id || selection.version!==current.access.manifest.version ||
      task.chatId!==launch.scope.chatId || task.bot.id!==launch.scope.botId || task.account.id!==current.owner.accountId ||
      task.account.identity!==current.owner.identity || task.account.provider!==current.owner.provider ||
      task.bot.ordinary || task.guest || task.sharedDirect || task.origin || task.groupCutoff!=null || task.channelInvitation || task.dispatchIntent ||
      task.slashCommand || task.extensionIds?.length || task.goalObjective || task.quotaResume || !allowsTurnTool(task))throw error()
    return current
  }
  record(input:Submission,opts:EnqueueOptions,tasks:QueuedTurn[]) {
    const page=opts.pluginPage
    const [task]=tasks
    if(!page || !task || tasks.length!==1 || opts.delivery || opts.first || opts.origin || opts.slash || opts.goalObjective ||
      opts.itemComment || opts.edit || opts.sideChat || input.slash || input.mentionedBotIds?.length ||
      input.chatId!==page.viewedChatId || !task.requiresPlugin)throw error()
    const selected=z.array(selection).length(1).parse(input.pluginSelections)[0]!
    const refs=this.#refs.get(page),entry=refs?.get(selected.ref)
    if(!entry || entry.document!==page.documentRevision || JSON.stringify(entry.data.selection)!==JSON.stringify(selected))throw error()
    const {data}=entry
    this.#validate(data,task)
    const {db}=this.runtime.store
    const stored={...data,expires:Date.now()+30*60*1000}
    if(!db.run('INSERT OR IGNORE INTO plugin_task_requests(taskId,ref,request) VALUES(?,?,?)',
      task.id,selected.ref,JSON.stringify(stored)).changes)throw error()
    db.afterCommit(()=>refs?.delete(selected.ref))
  }

  open(attempt:TurnAttempt,approve:AgentApprove) {
    const {task,state}=attempt
    const {runtime}=this
    const {store}=runtime
    const {db}=store
    if(!store.supported){
      if(task.requiresPlugin)throw error()
      return
    }
    const row=db.get<{request:string;attempted:number;required:number}>(`SELECT r.request,r.attempted,
      json_extract(t.runSettings,'$.requiresPlugin') AS required FROM tasks t
      LEFT JOIN plugin_task_requests r ON r.taskId=t.id WHERE t.id=? AND t.status='running'`,task.id)
    if(!task.requiresPlugin && !row?.required && !row?.request)return
    if(!task.requiresPlugin || row?.required!==1 || row.attempted!==0 || !row.request)throw error()
    const data=request.parse(JSON.parse(row.request))
    const {access,tool,remote}=this.#validate(data,task)
    if(!db.run('UPDATE plugin_task_requests SET attempted=1 WHERE taskId=? AND attempted=0',task.id).changes)throw error()
    const revoked=new AbortController()
    const signal=AbortSignal.any([state.controller.signal,store.ctx.lifetime,revoked.signal])
    function revoke(){
      if(revoked.signal.aborted)return
      state.nativeActive=false
      dismissRequest(state)
      revoked.abort(error())
    }
    const live=(verified=false)=>{
      if(signal.aborted || !attempt.isActive() || !state.nativeActive)throw error()
      this.#validate(data,task)
      if(verified && (!state.verified || !db.get(`SELECT 1 FROM tasks WHERE id=? AND botId=? AND accountId=?
        AND chatId=? AND status='running' AND verifiedKey=?`,task.id,task.bot.id,task.account.id,task.chatId,task.account.identity)))throw error()
    }
    const refresh=()=>{try{live()}catch{revoke()}}
    runtime.onRefresh.add(refresh)
    runtime.onClear.add(revoke)
    const timer=setTimeout(revoke,Math.max(1,data.expires-Date.now()))
    const close=()=>{
      clearTimeout(timer)
      runtime.onRefresh.delete(refresh)
      runtime.onClear.delete(revoke)
      revoked.abort(error())
    }
    let busy=false
    const host:HostTool={
      definition:{name:'plugin_'+tool.name,description:tool.description,inputSchema:schema},
      async call(input){
        live(true)
        const parsed=pluginQuery.safeParse(input)
        if(!parsed.success || busy)throw new Error('请提供单个不含凭据的检索词，等待上一次调用结束。')
        const {query}=parsed.data
        const destination=remote?.destination??'本机受信进程'
        const detail=[task.bot.name+' · '+access.manifest.id+' '+access.manifest.version,
          tool.name+' → '+destination,JSON.stringify({query}),'仅允许这一次查询。检索结果将提供给当前智能体。'].join('\n')
        if(redact(detail)!==detail)throw error()
        busy=true
        try {
          if(!await approve({title:'允许本轮插件检索？',detail}))throw new Error('未获本次调用许可。')
          live(true)
          store.audit(access.row.id,access.manifest.version,'tool')
          const result=await (remote ?
            runtime.remote!.search(access,remote.revision,query,signal) :
            runtime.workerTool!(access,query,signal,()=>live(true)))
          live(true)
          if(result===undefined || Buffer.byteLength(JSON.stringify(result))>32768)throw error()
          return result
        }finally{busy=false}
      },
    }
    return {host,signal,close,live}
  }
}
