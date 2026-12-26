import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { PluginGrant, PluginInstall, PluginPreview, PluginSource } from '../../shared/contracts/plugins.mts'
import { PluginServices } from './services.mts'
import { registryPackage } from './signed-index.mts'
import { PluginTurns } from './turns.mts'
import { PluginRuntime } from './runtime.mts'
import { PluginActions, type Page } from './actions.mts'
import { capabilities, checkGrant, entityId, pluginServices, scopeSchema, serviceBinding, type PluginContext } from './policy.mts'
import { digestString, identifier, localize, parsePlugin, type ParsedPlugin } from './manifest.mts'
import { builtinFile, change, idSchema, operationId, PluginStore } from './store.mts'

type Pending = {
  file:ParsedPlugin; document?:number; source:PluginSource; expires:number; target?:PluginInstall; token:string
}
const language=z.enum(['zh','en']).optional()
export const pickRequest=z.strictObject({builtin:identifier.optional(),registry:registryPackage.optional(),target:idSchema.optional(),checkOnly:z.boolean().optional(),language})
  .refine(p=>!(p.builtin && p.registry))
export const exportRequest=z.strictObject({id:idSchema.optional(),builtin:identifier.optional(),previewId:idSchema.optional(),language})
  .refine(p=>[p.id,p.builtin,p.previewId].filter(Boolean).length===1)
const review=z.strictObject({...change,digest:digestString,scope:scopeSchema.optional(),capabilities,
  bindings:z.array(serviceBinding).max(64).optional(),language,trustCode:z.boolean().optional()})
const outOfDate=()=>new Error('请重新预览插件并确认当前版本及授权。')

export class PluginHost {
  readonly store:PluginStore
  readonly actions:PluginActions
  readonly runtime:PluginRuntime
  readonly turns:PluginTurns
  readonly remote:PluginServices
  #pending=new WeakMap<Page,{preview?:Pending}>()
  constructor(ctx:PluginContext) {
    this.store=new PluginStore(ctx)
    this.runtime=new PluginRuntime(this.store)
    this.remote=new PluginServices(this.runtime)
    this.turns=new PluginTurns(this.runtime)
    this.actions=new PluginActions(this.store,this.turns)
    this.store.changed=settingsId=>this.runtime.refresh(settingsId)
    if (this.store.supported) this.store.pruneAudit()
  }

  get registries(){return this.store.registries}
  clear() {
    this.#pending=new WeakMap()
    this.actions.clear()
    this.runtime.clear()
  }
  forget(page:Page) {
    this.#pending.delete(page)
    this.actions.forget(page)
    this.runtime.closeView(page)
  }
  invalidateAccount(accountId:string) {
    if (!this.store.supported) return
    if (this.store.db.run('DELETE FROM plugin_grants WHERE accountId=?',accountId).changes) {
      this.store.db.afterCommit(()=>this.runtime.refresh())
      this.store.ctx.notify()
    }
  }
  services(input:unknown) {
    this.store.assertLive()
    return pluginServices(this.store.ctx,z.strictObject({botId:entityId}).parse(input).botId)
  }

  async pick(page:Page,input:unknown,content?:Uint8Array):Promise<PluginPreview> {
    const p=pickRequest.parse(input)
    // Mark the pick before awaiting the catalog so clearing or replacing it always wins.
    const request:{preview?:Pending}={}
    this.#pending.set(page,request)
    const document=page.documentRevision
    const remote=p.registry ? await this.registries.download(p.registry) : undefined
    const file=p.builtin ? await builtinFile(p.builtin) : remote?.file ?? (content && parsePlugin(content))
    this.store.assertLive()
    if (!file || this.#pending.get(page)!==request || document!==page.documentRevision || ((p.builtin || p.registry) && content)) throw outOfDate()
    const source=p.builtin ? 'builtin' : p.registry?.source??'local'
    let target
    if (!p.checkOnly) {
      const existing=this.store.db.get<{id:string}>('SELECT id FROM plugin_installs WHERE pluginId=? AND source=?',file.manifest.id,source)
      if (p.target) {
        const row=this.store.row(p.target)
        if (existing?.id!==p.target) throw new Error('请选择同一来源、同一标识的插件更新。')
        target=this.store.info(row)
        this.store.checkUpdate(row,file)
      } else if (existing && this.store.row(existing.id).digest!==file.digest)
        throw new Error('已有同名插件，请从插件详情选择更新。')
    }
    const expires=Date.now()+300000
    const previewId=randomUUID()
    if (!p.checkOnly) request.preview={file,source,target,document,expires,token:previewId}
    return {previewId,digest:file.digest,manifest:file.manifest,expires,source,target,...(remote && {release:remote.release})}
  }
  install(page:Page,input:unknown) {
    const p=z.strictObject({previewId:idSchema,digest:digestString,operationId}).parse(input)
    return this.store.mutate(p,'install',()=>{
      const preview=this.#pending.get(page)?.preview
      if (!preview || preview.token!==p.previewId || preview.document!==page.documentRevision ||
        preview.file.digest!==p.digest || preview.expires<=Date.now() || this.store.ctx.safeMode) throw outOfDate()
      this.#pending.delete(page)
      const {file,source,target}=preview
      this.registries.check(source,file,true)
      const existing=this.store.db.get<{id:string}>('SELECT id FROM plugin_installs WHERE pluginId=? AND source=?',file.manifest.id,source)
      if (!target && existing) {
        const row=this.store.row(existing.id)
        if (row.digest!==file.digest) throw outOfDate()
        return {result:this.store.info(row),action:'install'}
      }
      return {result:this.store.install(file,source,target),action:target?'stage':'install'}
    })
  }

  prepareReview(input:unknown) {
    const p=review.parse(input)
    const row=this.store.row(p.id,p.revision)
    if (row.quarantined || this.store.blocked.has(row.id) || this.store.ctx.safeMode) throw outOfDate()
    const file=this.store.version(row,p.digest)
    this.registries.check(row.source,file)
    const {manifest}=file
    const grant:PluginGrant|undefined=p.scope ? {scope:p.scope,capabilities:p.capabilities,bindings:p.bindings??[]} : undefined
    const spec=manifest.runtime
    if (!!spec?.worker!==!!p.trustCode) throw outOfDate()
    if ((manifest.execution==='declarative' || spec?.scope==='private')!==!!grant ||
        (!grant && (p.bindings?.length || p.capabilities.length!==manifest.capabilities.length ||
          !manifest.capabilities.every(c=>p.capabilities.includes(c.id))))) throw outOfDate()
    const subject=grant && checkGrant(this.store.ctx,manifest,grant)
    const action=row.digest===p.digest ? 'enable' : row.candidate===p.digest?'update':'rollback'
    const title=localize(manifest.name,p.language)
    const expires=Date.now()+300000
    return {subject,title,manifest,action,source:row.source,grant,capabilities:p.capabilities,language:p.language,commit:()=>
      this.store.mutate(p,'review',()=>{
        const current=this.store.row(p.id,p.revision)
        if (Date.now()>=expires || current.quarantined || this.store.blocked.has(row.id) || this.store.ctx.safeMode ||
            current.digest!==row.digest || this.store.version(current,p.digest).digest!==file.digest) throw outOfDate()
        const now=grant && checkGrant(this.store.ctx,manifest,grant)
        if (JSON.stringify(now)!==JSON.stringify(subject)) throw outOfDate()
        return {result:this.store.activate(current,file,grant,now),action}
      })}
  }
  prepareRemoval(input:unknown) {
    const p=z.strictObject({...change,language}).parse(input)
    const row=this.store.row(p.id,p.revision)
    const expires=Date.now()+300000
    return {pluginId:row.pluginId,source:row.source,language:p.language,commit:()=>{
      if (Date.now()>=expires) throw outOfDate()
      return this.store.remove(p)
    }}
  }
  async exportFile(input:unknown,page?:Page) {
    const p=exportRequest.parse(input)
    let file:ParsedPlugin
    if(p.previewId) {
      const preview=page && this.#pending.get(page)?.preview
      if(!preview || preview.document!==page?.documentRevision || preview.token!==p.previewId || preview.expires<=Date.now())throw outOfDate()
      this.registries.check(preview.source,preview.file,true)
      file=preview.file
    } else if(p.builtin)file=await builtinFile(p.builtin)
    else{
      const row=this.store.row(p.id!)
      if(this.registries.blocked(row.source,row.pluginId,row.digest))throw outOfDate()
      file=this.store.version(row)
    }
    this.store.assertLive()
    return {bytes:file.bytes,name:file.manifest.id+'.boteam-plugin.json'}
  }
}
