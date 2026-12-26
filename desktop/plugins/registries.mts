import { z } from 'zod'
import type { PluginListing, PluginRegistry, PluginSource, RegistryPackage, RegistrySource } from '../../shared/contracts/plugins.mts'
import type { PluginContext } from './policy.mts'
import { compareVersions, digest, digestString, maxBytes, type ParsedPlugin } from './manifest.mts'
import { maxIndex,registryId,registrySource,verifiedFile,verifyIndex,type ReleaseEntry,type SignedCatalog } from './signed-index.mts'
import { pluginBytes, pluginFetch, pluginUrl } from './network.mts'

const rowSchema=z.strictObject({
  source:registryId,publicKey:z.string().max(96),location:z.string().max(1024).nullable(),publisher:z.string().max(80),
  sequence:z.number().int().positive(),issuedAt:z.number().int(),expires:z.number().int(),checkedAt:z.number().int(),
  checksum:digestString,content:z.instanceof(Uint8Array).nullable(),
})
type SourceRow=z.infer<typeof rowSchema>
const stale=()=>new Error('订阅源已变化、过期或未通过校验，请核对并刷新。')
const publicInfo=({publisher,notes,minimum,size,digest,expires}:NonNullable<PluginListing['release']>)=>
  ({publisher,notes,minimum,size,digest,expires})
const sourceRelease=(row:SourceRow,release:ReleaseEntry)=>publicInfo({...release,publisher:row.publisher,expires:row.expires})
export function isRegistry(source:PluginSource):source is RegistrySource {
  return source.startsWith('registry:')
}

// The last signed index and the observed history have different lifetimes.
// Removing a source must not reset its anti-rollback or revocation records.
export class PluginRegistries {
  readonly ctx:PluginContext
  readonly publish:()=>void
  readonly #cache=new Map<string,{checksum:string;index:SignedCatalog}>()
  constructor(ctx:PluginContext,publish:()=>void) {
    this.ctx=ctx
    this.publish=publish
  }
  get db(){return this.ctx.db}
  #active(){
    this.ctx.lifetime.throwIfAborted()
    if(this.ctx.safeMode || !this.db.get('SELECT 1 FROM plugin_state WHERE id=1 AND schemaVersion=1'))throw stale()
  }
  async fetch(location:string) {
    this.#active()
    const response=await pluginFetch(this.ctx.serviceRequest)(location,{signal:this.ctx.lifetime})
    return pluginBytes(response,maxIndex)
  }
  #row(source:RegistrySource) {
    const data=this.db.get('SELECT * FROM plugin_registries WHERE source=?',source)
    return data?rowSchema.parse(data):undefined
  }
  #read(row:SourceRow) {
    if(!row.content || row.checksum!==digest(row.content) || registrySource(row.publicKey)!==row.source ||
      (row.location!==null && pluginUrl(row.location)!==row.location))throw stale()
    const cached=this.#cache.get(row.source)
    const index=cached?.checksum===row.checksum?cached.index:verifyIndex(row.publicKey,row.content)
    if(index.publisher!==row.publisher || index.sequence!==row.sequence || index.expires!==row.expires || index.issuedAt!==row.issuedAt)throw stale()
    this.#cache.set(row.source,{index,checksum:row.checksum})
    return index
  }
  current(source:RegistrySource,sequence:number){
    this.#active()
    const row=this.#row(source)
    if(!row?.content || row.sequence!==sequence)throw stale()
    return row
  }
  #all(){
    return this.db.all('SELECT * FROM plugin_registries WHERE content IS NOT NULL ORDER BY publisher').flatMap(input=>{
      const row=rowSchema.safeParse(input)
      return row.success?[row.data]:[]
    })
  }
  list():PluginRegistry[] {
    this.#active()
    return this.#all().map(row=>{
      const {source,location,publisher,sequence,expires,checkedAt}=row
      const info={source,location,publisher,sequence,expires,checkedAt}
      try{
        const index=this.#read(row)
        return {...info,count:index.plugins.length,revoked:index.revoked.length}
      }catch{return {...info,count:0,revoked:0,broken:true}}
    })
  }
  entries():PluginListing[] {
    if(this.ctx.safeMode)return []
    return this.#all().flatMap(row=>{
      try {
        const {source}=row
        return this.#read(row).plugins.filter(entry=>!this.#revoked(source,entry.digest)).map(entry=>
          ({...entry.summary,source,release:sourceRelease(row,entry)}))
      }catch{return []}
    })
  }

  #revoked(source:RegistrySource,hash:string) {
    const revoked=this.db.get('SELECT reason FROM plugin_revocations WHERE source=? AND digest=?',source,hash)
    return revoked ? String(revoked.reason || '已撤销').slice(0,320):undefined
  }
  blocked(source:PluginSource,id:string,hash:string) {
    if(!isRegistry(source))return
    const reason=this.#revoked(source,hash)
    if(reason)return reason
    if(!this.db.get(`SELECT 1 FROM plugin_releases h JOIN plugin_registries r ON r.source=h.source
      WHERE h.source=? AND h.pluginId=? AND h.digest=? AND r.content IS NOT NULL`,source,id,hash))
      return '订阅源已移除或缺少版本记录。'
    return undefined
  }
  #stop(source:RegistrySource,hash?:string){
    const filter=hash?'source=? AND digest=?':'source=?',params=hash?[source,hash]:[source]
    this.db.run('UPDATE plugin_installs SET enabled=0,revision=revision+1 WHERE '+filter,...params)
    this.db.run('DELETE FROM plugin_grants WHERE installId IN (SELECT id FROM plugin_installs WHERE '+filter+')',...params)
  }
  remove(source:RegistrySource,sequence:number){
    this.#active()
    this.db.transaction(()=>{
      this.current(source,sequence)
      this.#stop(source)
      this.db.run('UPDATE plugin_registries SET content=NULL WHERE source=?',source)
      this.#cache.delete(source)
      this.publish()
    })
  }

  apply({key,location,bytes,expected}:{key:string;location:string|null;bytes:Uint8Array;expected?:number}){
    this.#active()
    const source=registrySource(key),index=verifyIndex(key,bytes),checksum=digest(bytes)
    if(location!==null && location!==pluginUrl(location))throw stale()
    const now=Date.now()
    if(index.expires<=now || index.issuedAt>now+300000)throw stale()
    if(!location && index.plugins.some(p=>!p.data))throw new Error('离线索引必须内嵌完整插件包。')
    const {publisher,sequence,issuedAt,expires}=index
    this.db.transaction(()=>{
      const last=this.#row(source)
      if(expected!==undefined && (!last?.content || last.sequence!==expected))throw stale()
      if(last && (last.publicKey!==key || last.publisher!==publisher || (last.content && last.location!==location) ||
        sequence<last.sequence || issuedAt<last.issuedAt || (sequence===last.sequence && checksum!==last.checksum)))throw stale()
      if(!last?.content && this.db.required<{n:number}>('SELECT COUNT(*) AS n FROM plugin_registries WHERE content IS NOT NULL').n>=8)
        throw new Error('最多订阅 8 个插件源。')
      this.db.run(`INSERT INTO plugin_registries VALUES(?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(source) DO UPDATE SET location=excluded.location,sequence=excluded.sequence,issuedAt=excluded.issuedAt,
        expires=excluded.expires,checkedAt=excluded.checkedAt,checksum=excluded.checksum,content=excluded.content`,
        source,key,location,publisher,sequence,issuedAt,expires,now,checksum,bytes)
      for(const entry of index.plugins){
        const {id,version}=entry.summary
        const previous=this.db.all<{version:string;digest:string}>('SELECT version,digest FROM plugin_releases WHERE source=? AND pluginId=?',source,id)
        if(previous.some(v=>compareVersions(v.version,version)>0 || (v.version===version && v.digest!==entry.digest)))
          throw new Error('此订阅源试图降级插件或替换已发布的版本。')
        this.db.run('INSERT OR IGNORE INTO plugin_releases VALUES(?,?,?,?)',source,id,version,entry.digest)
      }
      for(const {digest:hash,reason} of index.revoked){
        if(this.db.run('INSERT OR IGNORE INTO plugin_revocations VALUES(?,?,?)',source,hash,reason).changes)
          this.#stop(source,hash)
      }
      this.#cache.set(source,{checksum,index})
      this.publish()
    })
  }

  #lookup({source,id}:RegistryPackage) {
    this.#active()
    const row=this.#row(source)
    if(!row?.content || row.expires<=Date.now())throw stale()
    const item=this.#read(row).plugins.find(p=>p.summary.id===id)
    if(!item || this.blocked(source,id,item.digest))throw stale()
    return {row,item}
  }
  check(source:PluginSource,file:ParsedPlugin,installing=false) {
    if(!isRegistry(source))return
    this.#active()
    const {id}=file.manifest
    if(this.blocked(source,id,file.digest))throw stale()
    const row=this.#row(source)
    if(!row || row.expires<=Date.now())throw stale()
    this.#read(row)
    if(installing && this.#lookup({source,id}).item.digest!==file.digest)throw stale()
  }
  async download(input:RegistryPackage) {
    const {row,item}=this.#lookup(input)
    let bytes:Uint8Array
    if(item.data)bytes=Buffer.from(item.data,'base64')
    else{
      if(!row.location)throw stale()
      const url=new URL(item.digest+'.boteam-plugin.json',row.location)
      const response=await pluginFetch(this.ctx.serviceRequest)(url.href,{signal:this.ctx.lifetime})
      bytes=await pluginBytes(response,maxBytes)
    }
    const file=verifiedFile(item,bytes)
    if(this.#lookup(input).row.checksum!==row.checksum)throw stale()
    return {file,release:sourceRelease(row,item)}
  }
}
