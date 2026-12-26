import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { PluginActionName, PluginChange, PluginGrant, PluginInstall, PluginListing, PluginManifest,
  PluginReceipt, PluginSource, PluginValue } from '../../shared/contracts/plugins.mts'
import { storedJson } from '../../shared/guards.mts'
import { PluginRegistries } from './registries.mts'
import { registryId } from './signed-index.mts'
import { basicInfo, summary, compareVersions, digest, digestString, identifier, parsePlugin, valueFor, versionNumber, type ParsedPlugin } from './manifest.mts'
import { type PluginContext, readGrants, scopeSchema } from './policy.mts'
import { createPluginSchema, pluginRevision, withdrawnEditor } from './schema.mts'

export const idSchema = z.uuid()
export const operationId = z.uuid()
export const revision=z.number().int().min(1)
export const change = {id:idSchema,revision,operationId}
const version=z.strictObject({version:versionNumber,digest:digestString})
const receipt=z.strictObject({
  id:idSchema, revision, digest:digestString, version:versionNumber, enabled:z.boolean(), quarantined:z.boolean(),
  blockedReason:z.string().max(320).optional(),
  candidate:version.optional(),previous:version.optional(), removed:z.boolean().optional(),suspensionPending:z.boolean().optional(),
})
const sourceSchema=z.union([z.enum(['builtin','local']),registryId])
const auditAction=z.enum(['install','stage','enable','update','rollback','disable','revoke','configure','remove','insert','counts','check','open','worker','tool','quarantine','recover'])
const rowSchema=z.strictObject({
  id:idSchema,source:sourceSchema,pluginId:identifier,digest:digestString,revision,
  enabled:z.union([z.literal(0),z.literal(1)]),quarantined:z.union([z.literal(0),z.literal(1)]),
  candidate:digestString.nullable(),previous:digestString.nullable(),
})
export type InstallRow = z.infer<typeof rowSchema>
const noLongerCurrent=()=>new Error('插件已变化或请求已过期，请刷新后重试。')
const day=86400000

// Read the bundled catalog only when the user opens the plugin page.
export async function builtinFile(id:string) {
  const {allBuiltins}=await import('./bundles.mts')
  const m=allBuiltins.find(item=>item.id===id)
  if (!m) throw new Error('未找到此内置插件。')
  return parsePlugin(Buffer.from(JSON.stringify(m,null,2)+'\n'))
}

export class PluginStore {
  changed?:(settingsId?:string)=>void
  readonly ctx:PluginContext
  readonly supported:boolean
  readonly registries:PluginRegistries
  readonly blocked=new Set<string>()
  readonly db:PluginContext['db']
  constructor(ctx:PluginContext) {
    this.ctx=ctx
    this.db=ctx.db
    this.supported=createPluginSchema(ctx.db)
    this.registries=new PluginRegistries(ctx,()=>this.publish())
  }

  assertLive() {
    this.ctx.lifetime.throwIfAborted()
    if (!this.supported) throw new Error('此插件库需要更新版本的 BoTeam。')
  }
  row(id:string, expected?:number):InstallRow {
    this.assertLive()
    const parsed=rowSchema.safeParse(this.db.get(`SELECT * FROM plugin_installs WHERE id=? AND NOT (${withdrawnEditor})`,id))
    if (!parsed.success || (expected!==undefined && parsed.data.revision!==expected)) throw noLongerCurrent()
    return parsed.data
  }
  info(row:InstallRow):PluginInstall {
    const get=(hash:string)=>{
      const data=this.db.get('SELECT version FROM plugin_versions WHERE installId=? AND digest=?',row.id,hash)
      return {version:versionNumber.parse(data?.version),digest:hash}
    }
    const blockedReason=this.registries.blocked(row.source,row.pluginId,row.digest)
    return {id:row.id,revision:row.revision,...(blockedReason && {blockedReason}),enabled:!blockedReason && row.enabled===1 && !row.quarantined && !this.ctx.safeMode && !this.blocked.has(row.id),
      ...(this.blocked.has(row.id) && {suspensionPending:true}),
      quarantined:!!row.quarantined,...get(row.digest),...(row.candidate && {candidate:get(row.candidate)}),
      ...(row.previous && {previous:get(row.previous)})}
  }
  version(row:InstallRow, hash=row.digest) {
    if (![row.digest,row.candidate,row.previous].includes(hash)) throw noLongerCurrent()
    const data=this.db.get('SELECT version,content FROM plugin_versions WHERE installId=? AND digest=?',row.id,hash)
    try {
      if (!(data?.content instanceof Uint8Array)) throw noLongerCurrent()
      const file=parsePlugin(data.content)
      if (file.digest!==hash || file.manifest.id!==row.pluginId || file.manifest.version!==data.version) throw noLongerCurrent()
      return file
    } catch {
      if (hash===row.digest && !row.quarantined && !this.db.db.isTransaction) this.db.transaction(()=>{
        this.db.run('UPDATE plugin_installs SET quarantined=1,enabled=0,revision=revision+1 WHERE id=?',row.id)
        this.db.run('DELETE FROM plugin_grants WHERE installId=?',row.id)
        this.publish()
      })
      throw new Error('插件版本校验失败。请移除损坏的版本或重新安装。')
    }
  }
  async list(input:unknown) {
    const {offset=0}=z.strictObject({offset:z.number().int().min(0).max(10000).optional()}).parse(input)
    const {allBuiltins}=await import('./bundles.mts')
    this.assertLive()
    const entries:PluginListing[]=allBuiltins.map(m=>({...basicInfo(m),source:'builtin'}))
    entries.push(...this.registries.entries())
    for (const data of this.db.all(`SELECT * FROM plugin_installs WHERE NOT (${withdrawnEditor}) ORDER BY rowid DESC`)) {
      const parsed=rowSchema.safeParse(data)
      if (!parsed.success) continue
      const row=parsed.data
      const catalog=entries.find(entry=>entry.id===row.pluginId && entry.source===row.source)
      try {
        const install=this.info(row)
        if (catalog) {
          catalog.install=install
          catalog.update=compareVersions(catalog.version,install.version)>0
          if (catalog.update) {
            const data=this.db.get<{summary:string}>('SELECT summary FROM plugin_versions WHERE installId=? AND digest=?',row.id,row.digest)
            const active=summary.parse(storedJson(data?.summary))
            if(active.id!==row.pluginId)throw noLongerCurrent()
            // Opening a panel always uses the installed version, even before an update is reviewed.
            catalog.scope=active.scope
            catalog.openWith=active.openWith
            catalog.navigation=active.navigation
            catalog.editor=active.editor
            catalog.execution=active.execution
          }
        } else {
          const data=this.db.get<{summary:string}>('SELECT summary FROM plugin_versions WHERE installId=? AND digest=?',row.id,row.digest)
          const info=summary.parse(storedJson(data?.summary))
          if (info.id!==row.pluginId) throw noLongerCurrent()
          entries.push({...info,install,source:row.source,...(row.source==='builtin' && {retired:true})})
        }
      } catch {
        const install={id:row.id,revision:row.revision,digest:row.digest,version:'0.0.0',enabled:false,quarantined:true}
        if (catalog) catalog.install=install
        else entries.push({id:row.pluginId,name:row.pluginId,author:'',category:'reference',execution:'data',description:'',
          version:install.version,install,source:row.source,...(row.source==='builtin' && {retired:true})})
      }
    }
    return {entries:entries.slice(offset,offset+50),revision:pluginRevision(this.db),total:entries.length,safeMode:this.ctx.safeMode}
  }
  settings(id:string, manifest:PluginManifest) {
    const result:Record<string,PluginValue>={}
    const stored=new Map(this.db.all<{key:string;value:string}>('SELECT key,value FROM plugin_settings WHERE installId=?',id)
      .map(row=>[row.key,storedJson(row.value)]))
    for (const entry of manifest.settings) {
      try {result[entry.id]=valueFor(entry,stored.get(entry.id))}
      catch {result[entry.id]=entry.default}
    }
    return result
  }
  detail(input:unknown) {
    const {id,digest}=z.strictObject({id:idSchema,digest:digestString.optional()}).parse(input)
    const row=this.row(id)
    const {manifest}=this.version(row,digest)
    return {install:this.info(row),source:row.source,manifest,grants:readGrants(this.ctx,id,row.digest),settings:this.settings(id,manifest)}
  }
  publish(settingsId?:string) {
    this.db.run('UPDATE plugin_state SET revision=revision+1 WHERE id=1')
    this.db.afterCommit(()=>this.changed?.(settingsId))
    this.ctx.notify()
  }
  activity(input:unknown) {
    const {id,offset=0}=z.strictObject({id:idSchema,offset:z.number().int().nonnegative().optional()}).parse(input)
    this.row(id)
    return z.array(z.object({time:z.number().int(),version:versionNumber,action:auditAction})).parse(
      this.db.all('SELECT time,version,action FROM plugin_audit WHERE installId=? AND time>=? ORDER BY time DESC,rowid DESC LIMIT 50 OFFSET ?',
        id,Date.now()-30*day,offset))
  }
  audit(id:string,version:string,action:PluginActionName,request?:{operationId:string; hash:string; result:PluginReceipt}) {
    this.db.run('INSERT INTO plugin_audit(operationId,installId,action,version,time,requestHash,receipt) VALUES(?,?,?,?,?,?,?)',
      request?.operationId??randomUUID(),id,action,version,Date.now(),request?.hash??null,request ? JSON.stringify(request.result) : null)
  }
  pruneAudit() {
    this.db.run('DELETE FROM plugin_audit WHERE time<?',Date.now()-30*day)
    this.db.run('UPDATE plugin_audit SET receipt=NULL WHERE time<? AND receipt IS NOT NULL',Date.now()-day)
  }
  receipt(input:unknown,hash?:string) {
    this.assertLive()
    const {operationId:id}=z.strictObject({operationId}).parse(input)
    const old=this.db.get<{requestHash:string;receipt:string|null;time:number}>(
      'SELECT requestHash,receipt,time FROM plugin_audit WHERE operationId=?',id)
    if (!old) return null
    if (hash && (old.requestHash!==hash || !old.receipt || old.time<Date.now()-day)) throw noLongerCurrent()
    return old.receipt && old.time>=Date.now()-day ? receipt.parse(storedJson(old.receipt)) : null
  }
  mutate(input:{operationId:string},kind:string,run:(beginRevocation:(id:string)=>void)=>{result:PluginReceipt; action:PluginActionName}) {
    const hash=digest(JSON.stringify([kind,input]))
    const old=this.receipt({operationId:input.operationId},hash)
    if (old) return old
    let stopping:string|undefined
    try {
      return this.db.transaction(()=>{
        const {result,action}=run(id=>{stopping=id})
        this.audit(result.id,result.version,action,{operationId:input.operationId,hash,result})
        this.pruneAudit()
        if (stopping && (action==='disable' || action==='remove')) {
          this.db.afterCommit(()=>this.blocked.delete(result.id))
          delete result.suspensionPending
        }
        this.publish(action==='configure'?result.id:undefined)
        return result
      })
    } catch (error) {
      if (!stopping) throw error
      // A rolled-back revocation must not leave its actions usable in this process.
      this.blocked.add(stopping)
      try { this.publish() } catch { this.ctx.notify() }
      throw new Error('插件已临时停用，但未能保存撤权。请在退出前重试停用或卸载。',{cause:error})
    }
  }
  checkUpdate(row:InstallRow, file:ParsedPlugin) {
    if (row.quarantined || compareVersions(file.manifest.version,this.info(row).version)<=0)
      throw new Error('更新版本必须高于已安装的版本。')
    if (this.db.get('SELECT 1 FROM plugin_versions WHERE installId=? AND version=? AND digest<>?',
      row.id,file.manifest.version,file.digest))
      throw new Error('此版本号已有其他内容。请检查来源或使用新的版本号。')
  }
  install(file:ParsedPlugin, source:PluginSource, target?:PluginInstall) {
    this.registries.check(source,file,true)
    const {manifest,digest:hash,bytes}=file
    const existing=this.db.get<{id:string}>('SELECT id FROM plugin_installs WHERE source=? AND pluginId=?',source,manifest.id)
    if (target) {
      const row=this.row(target.id,target.revision)
      if (existing?.id!==row.id || row.source!==source) throw noLongerCurrent()
      this.checkUpdate(row,file)
      if (row.candidate && row.candidate!==hash) this.db.run('DELETE FROM plugin_versions WHERE installId=? AND digest=?',row.id,row.candidate)
      this.db.run('UPDATE plugin_installs SET candidate=?,revision=revision+1 WHERE id=?',hash,row.id)
    } else {
      if (existing) throw noLongerCurrent()
      if (this.db.required<{n:number}>(`SELECT count(*) AS n FROM plugin_installs WHERE NOT (${withdrawnEditor})`).n>=128) throw new Error('最多安装 128 个插件。')
    }
    const id=target?.id??randomUUID()
    if (!target) this.db.run('INSERT INTO plugin_installs(id,source,pluginId,digest) VALUES(?,?,?,?)',id,source,manifest.id,hash)
    this.db.run('INSERT OR IGNORE INTO plugin_versions(installId,digest,version,summary,content) VALUES(?,?,?,?,?)',
      id,hash,manifest.version,JSON.stringify(basicInfo(manifest)),bytes)
    return this.info(this.row(id))
  }
  activate(row:InstallRow,file:ParsedPlugin,grant?:PluginGrant,subject?:{accountId:string;binding:string}) {
    const {id}=row
    this.registries.check(row.source,file)
    if (!file.manifest.runtime?.navigation) this.db.run('DELETE FROM plugin_pins WHERE installId=?',id)
    if (row.digest!==file.digest) {
      this.db.run('DELETE FROM plugin_grants WHERE installId=?',id)
      this.db.run('DELETE FROM plugin_versions WHERE installId=? AND digest NOT IN (?,?)',id,row.digest,file.digest)
      this.db.run('UPDATE plugin_installs SET previous=digest,digest=?,candidate=NULL WHERE id=?',file.digest,id)
      const settings=this.settings(id,file.manifest)
      this.db.run('DELETE FROM plugin_settings WHERE installId=?',id)
      for (const [key,value] of Object.entries(settings))
        this.db.run('INSERT INTO plugin_settings VALUES(?,?,?)',id,key,JSON.stringify(value))
    }
    if (grant && subject) {
      const grantId=randomUUID()
      const {botId,chatId}=grant.scope
      this.db.run('DELETE FROM plugin_grants WHERE installId=? AND botId=? AND chatId=?',id,botId,chatId??'')
      this.db.run('INSERT INTO plugin_grants VALUES(?,?,?,?,?,?,?,?,?)',grantId,id,file.digest,botId,chatId??'',subject.accountId,
        subject.binding,JSON.stringify(grant.capabilities),Date.now())
      for (const b of grant.bindings) this.db.run('INSERT INTO plugin_bindings VALUES(?,?,?,?)',grantId,b.ref,b.name,b.revision)
    }
    this.db.run('UPDATE plugin_installs SET enabled=1,revision=revision+1 WHERE id=?',id)
    if (file.manifest.runtime?.worker)
      this.db.run('INSERT OR REPLACE INTO plugin_code_approvals VALUES(?,?)',id,file.digest)
    return this.info(this.row(id))
  }
  disable(input:unknown) {
    const p=z.strictObject({...change,scope:scopeSchema.optional()}).parse(input)
    return this.mutate(p,'disable',beginRevocation=>{
      this.row(p.id,p.revision)
      const grant=p.scope && this.db.get<{id:string}>(
        'SELECT id FROM plugin_grants WHERE installId=? AND botId=? AND chatId=?',p.id,p.scope.botId,p.scope.chatId??'')
      if (p.scope && !grant) throw noLongerCurrent()
      beginRevocation(p.id)
      if (grant) this.db.run('DELETE FROM plugin_grants WHERE id=?',grant.id)
      else this.db.run('DELETE FROM plugin_grants WHERE installId=?',p.id)
      this.db.run(`UPDATE plugin_installs SET revision=revision+1, enabled=CASE WHEN ? AND EXISTS(
        SELECT 1 FROM plugin_grants WHERE installId=?) THEN enabled ELSE 0 END WHERE id=?`,p.scope?1:0,p.id,p.id)
      return {result:this.info(this.row(p.id)),action:p.scope?'revoke':'disable'}
    })
  }
  configure(input:unknown) {
    const p=z.strictObject({...change,key:identifier,value:z.union([z.boolean(),z.string().max(240)])}).parse(input)
    return this.mutate(p,'configure',()=>{
      const row=this.row(p.id,p.revision)
      const setting=this.version(row).manifest.settings.find(setting=>setting.id===p.key)
      if (!setting) throw noLongerCurrent()
      this.db.run('INSERT OR REPLACE INTO plugin_settings VALUES(?,?,?)',row.id,p.key,JSON.stringify(valueFor(setting,p.value)))
      this.db.run('UPDATE plugin_installs SET revision=revision+1 WHERE id=?',row.id)
      return {result:this.info(this.row(row.id)),action:'configure'}
    })
  }
  quarantine(id:string,expected:number) {
    const row=this.row(id,expected)
    this.db.transaction(()=>{
      this.db.run('UPDATE plugin_installs SET quarantined=1,enabled=0,revision=revision+1 WHERE id=?',id)
      this.db.run('DELETE FROM plugin_grants WHERE installId=?',id)
      this.audit(id,this.info(row).version,'quarantine')
      this.publish()
    })
  }
  recover(input:unknown) {
    const p=z.strictObject(change).parse(input)
    return this.mutate(p,'recover',()=>{
      const row=this.row(p.id,p.revision)
      if (!row.quarantined || this.ctx.safeMode || !this.version(row).manifest.runtime?.worker) throw noLongerCurrent()
      this.db.run('UPDATE plugin_installs SET quarantined=0,enabled=0,revision=revision+1 WHERE id=?',p.id)
      return {action:'recover',result:this.info(this.row(p.id))}
    })
  }
  remove(p:PluginChange) {
    return this.mutate(p,'remove',beginRevocation=>{
      const row=this.row(p.id,p.revision)
      beginRevocation(p.id)
      const version=versionNumber.safeParse(this.db.get('SELECT version FROM plugin_versions WHERE installId=? AND digest=?',p.id,row.digest)?.version)
      this.db.run('DELETE FROM plugin_installs WHERE id=?',p.id)
      return {action:'remove',result:{id:p.id,revision:p.revision+1,digest:row.digest,version:version.data??'0.0.0',
        enabled:false,quarantined:false,removed:true}}
    })
  }
}
