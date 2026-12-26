import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { PluginConnection } from '../../shared/contracts/plugins.mts'
import { deviceStorage } from '../device-credentials.mts'
import { digestString } from './manifest.mts'
import { withSearchTool } from './mcp.mts'
import { pluginUrl } from './network.mts'
import { pluginSubject, scopeSchema } from './policy.mts'
import { authorizeLaunch, launchFields, type Authority, type PluginRuntime } from './runtime.mts'
import { pluginQuery } from './turns.mts'

const launch={...launchFields,scope:scopeSchema,language:z.enum(['en','zh']).optional()}
const secret=z.string().max(4096).regex(/^[A-Za-z0-9._~+\/-]*=*$/)
const command=z.discriminatedUnion('operation',[
  z.strictObject({...launch,operation:z.literal('status')}),
  z.strictObject({...launch,operation:z.literal('connect'),url:z.string().max(1024),token:secret.optional(),expected:z.uuid().nullable()}),
  z.strictObject({...launch,operation:z.literal('disconnect'),expected:z.uuid()}),
])
const stored=z.strictObject({revision:z.uuid(),descriptor:digestString,destination:z.string().max(1024),credential:z.instanceof(Uint8Array).nullable()})
const unavailable=()=>new Error('插件检索服务已更改或未获授权，请重新关联。')
type Confirm=(data:{destination:string;bot:string;name:string;description?:string;disconnect?:boolean;authenticated:boolean})=>Promise<boolean>

export class PluginServices {
  readonly runtime:PluginRuntime
  constructor(runtime:PluginRuntime) {
    this.runtime=runtime
    runtime.remote=this
  }

  #read(access:Authority) {
    const {store}=this.runtime
    const {spec,launch,row,partition}=access
    const current=authorizeLaunch(store,launch)
    if(current.partition!==partition || row.digest!==current.row.digest || spec.tool?.backend!=='https' ||
      !launch.scope?.chatId)throw unavailable()
    const grantId=store.db.get<{id:string}>(`SELECT id FROM plugin_grants WHERE installId=? AND digest=? AND botId=? AND chatId=?`,
      row.id,row.digest,launch.scope.botId,launch.scope.chatId)?.id
    if(!grantId)throw unavailable()
    const result=store.db.get('SELECT revision,destination,credential,descriptor FROM plugin_services WHERE grantId=?',grantId)
    const service=result?stored.parse(result):undefined
    if(service && pluginUrl(service.destination)!==service.destination)throw unavailable()
    return {grantId,service,name:spec.tool.name}
  }
  binding(access:Authority):PluginConnection|undefined {
    const {service}=this.#read(access)
    return service && {revision:service.revision,destination:service.destination,authenticated:!!service.credential}
  }
  async configure(input:unknown,confirm:Confirm,live:()=>void):Promise<PluginConnection|null> {
    const p=command.parse(input)
    const {store}=this.runtime
    const {ctx,db}=store
    const access=authorizeLaunch(store,{id:p.id,revision:p.revision,scope:p.scope})
    const {grantId,name,service}=this.#read(access)
    if(p.operation==='status')return this.binding(access)??null
    const bot=pluginSubject(ctx,p.scope).name
    const verify=()=>{
      live()
      const current=this.#read(access)
      if(current.grantId!==grantId || (current.service?.revision??null)!==p.expected)throw unavailable()
    }
    verify()
    const save=(apply:()=>void)=>db.transaction(()=>{
      verify()
      apply()
      store.audit(p.id,access.manifest.version,'configure')
      store.publish()
    })
    if(p.operation==='disconnect'){
      if(!service || !await confirm({bot,name,destination:service.destination,authenticated:!!service.credential,disconnect:true}))return null
      save(()=>db.run('DELETE FROM plugin_services WHERE grantId=?',grantId))
      return null
    }
    const url=pluginUrl(p.url),token=p.token??''
    const detail={bot,name,destination:url,authenticated:!!token}
    if(!await confirm(detail))return null
    verify()
    const revision=randomUUID()
    const credential=token?deviceStorage(ctx.safeStorage,s=>s.encryptString(JSON.stringify({grantId,revision,url,token}))):null
    const {hash,description}=await withSearchTool({url,token,name,send:ctx.serviceRequest,signal:ctx.lifetime,verify},
      async ({hash,description})=>({hash,description}))
    verify()
    if(!await confirm({...detail,description}))return null
    save(()=>db.run('INSERT OR REPLACE INTO plugin_services(grantId,revision,destination,descriptor,credential) VALUES(?,?,?,?,?)',
      grantId,revision,url,hash,credential))
    return this.binding(access)??null
  }
  async search(access:Authority,revision:string,query:string,signal:AbortSignal) {
    const {ctx}=this.runtime.store
    const {grantId,service,name}=this.#read(access)
    const verify=()=>{
      signal.throwIfAborted()
      if(this.#read(access).service?.revision!==revision)throw unavailable()
    }
    if(!service || service.revision!==revision || !pluginQuery.safeParse({query}).success)throw unavailable()
    const url=service.destination
    const blob=service.credential
    const token=blob?deviceStorage(ctx.safeStorage,s=>{
      const content=JSON.parse(s.decryptString(Buffer.from(blob)))
      return z.strictObject({grantId:z.literal(grantId),revision:z.literal(revision),url:z.literal(url),token:secret}).parse(content).token
    }):''
    return withSearchTool({url,token,name,send:ctx.serviceRequest,signal:AbortSignal.any([signal,ctx.lifetime]),verify},
      async ({hash,search})=>{
        if(hash!==service.descriptor)throw unavailable()
        verify()
        return search(query)
      })
  }
}
