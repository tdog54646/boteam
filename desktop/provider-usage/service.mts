import { deviceStorage } from '../device-credentials.mts'
import { z } from 'zod'
import { usageDirectory, type UsageInfo, type UsageInput, type UsageProvider } from '../../shared/provider-usage.mts'
import type { Database } from '../database.mts'
import type { Accounts } from '../accounts.mts'
import type { WorkspaceOptions } from '../workspace-types.mts'
import { cliUsage, copilotUsage } from './local.mts'
import { connectionFor, ExpiredGrant, invalidConnection, queryUsage, type Connection } from './requests.mts'

type Context = {db:Database;accounts:Pick<Accounts,'locateSystem'>;lifetime:AbortController}
type Pending = {controller:AbortController;result:Promise<UsageInfo>}
type RecordRow = {auth:Connection['auth'];region:Connection['region'] | null;workspace:string|null;sealed:Uint8Array}
const provider = z.enum(usageDirectory.map(entry=>entry.id))
const save = z.object({action:z.literal('save'),provider,auth:z.enum(['key','cookie','local','environment']),
  secret:z.string().min(1).max(16_384).optional(),region:z.enum(['global','cn']).optional(),
  workspace:z.string().min(1).max(120).optional()}).strict()
const operation=z.union([save,z.object({action:z.enum(['refresh','clear']),provider}).strict()])
function validate(raw:unknown):UsageInput {
  const input=operation.safeParse(raw).data
  if (!input) throw invalidConnection()
  if (input.action!=='save') return input
  const item=usageDirectory.find(item=>item.id===input.provider)!
  if (!item.auth.some(auth=>auth===input.auth)) throw invalidConnection()
  return connectionFor(input)
}

export class ProviderUsage {
  readonly ws:Context
  readonly storage:WorkspaceOptions['safeStorage']
  readonly request:typeof fetch
  readonly pending=new Map<UsageProvider,Pending>()
  readonly last=new Map<UsageProvider,UsageInfo>()

  constructor(ws:Context,{safeStorage,usageFetch=globalThis.fetch}:Pick<WorkspaceOptions,'safeStorage'|'usageFetch'>) {
    this.ws=ws
    this.storage=safeStorage
    this.request=usageFetch
    // A device-only table, intentionally outside of the settings export allowlist.
    ws.db.db.exec('CREATE TABLE IF NOT EXISTS provider_usage_credentials('+
      'provider TEXT PRIMARY KEY,auth TEXT NOT NULL,region TEXT,workspace TEXT,sealed BLOB NOT NULL)')
  }

  secure<T>(fn:(storage:NonNullable<WorkspaceOptions['safeStorage']>)=>T):T {
    return deviceStorage(this.storage,fn)
  }

  record(id:UsageProvider) {
    return this.ws.db.get<RecordRow>('SELECT auth,region,workspace,sealed FROM provider_usage_credentials WHERE provider=?',id)
  }

  metadata(id:UsageProvider,record=this.record(id)):UsageInfo {
    const item=usageDirectory.find(item=>item.id===id)!
    const data:UsageInfo={provider:id,status:'unconfigured',windows:[]}
    if (item.auth[0]==='cli') data.auth='cli'
    else if (record) {
      data.auth=record.auth
      data.region=record.region ?? undefined
      data.workspace=record.workspace ?? undefined
      data.status='unavailable'
    }
    return data
  }

  list():UsageInfo[] {
    return usageDirectory.map(({id})=>{
      const item=this.last.get(id)
      if (!item || !item.updatedAt || Date.now()-item.updatedAt>300_000 ||
          item.windows.some(window=>window.resetsAt && window.resetsAt<Date.now())) return this.metadata(id)
      return item
    })
  }

  async handle(payload:UsageInput):Promise<UsageInfo> {
    const input=validate(payload)
    const id=input.provider
    this.ws.lifetime.signal.throwIfAborted()
    const active=this.pending.get(id)
    if (active && input.action==='refresh') return active.result
    active?.controller.abort()
    this.pending.delete(id)
    if (input.action==='clear') {
      this.ws.db.run('DELETE FROM provider_usage_credentials WHERE provider=?',id)
      this.last.delete(id)
      return this.metadata(id)
    }
    const controller=new AbortController()
    const signal=AbortSignal.any([controller.signal,this.ws.lifetime.signal,AbortSignal.timeout(18_000)])
    const result=this.read(input,signal)
    this.pending.set(id,{controller,result})
    try {
      const reading=await result
      if (!controller.signal.aborted) this.last.set(id,reading)
      return reading
    } finally {
      if (this.pending.get(id)?.controller===controller) this.pending.delete(id)
    }
  }

  async read(input:UsageInput,signal:AbortSignal):Promise<UsageInfo> {
    const id=input.provider
    const row=this.record(id)
    const item=this.metadata(id,row)
    const saving=input.action==='save'
    // Test encryption before sending a new key. Failed saves cannot displace a working key.
    const sealed=saving ? this.secure(storage=>storage.encryptString(JSON.stringify(input))) : null
    try {
      let report
      if (id==='copilot') {
        report=await copilotUsage(signal)
      } else if (id==='grok' || id==='muse') {
        const {bin}=await this.ws.accounts.locateSystem(id)
        if (!bin) return {...item,status:'missing'}
        report=await cliUsage(id,bin,signal)
      } else {
        if (!saving && !row) return item
        const connection=saving ? input : this.secure(storage=>validate(JSON.parse(storage.decryptString(Buffer.from(row!.sealed)))))
        if (connection.action!=='save' || connection.provider!==id ||
            !saving && (row?.auth!==connection.auth || (row.region ?? undefined)!==connection.region ||
              (row.workspace ?? undefined)!==connection.workspace)) throw invalidConnection()
        report=await queryUsage(connection,this.request,signal)
      }
      signal.throwIfAborted()
      if (!report) {
        if (saving) throw invalidConnection()
        return {...item,status:'unavailable'}
      }
      if (saving && sealed) {
        this.ws.db.run('INSERT OR REPLACE INTO provider_usage_credentials(provider,auth,region,workspace,sealed) VALUES(?,?,?,?,?)',
          id,input.auth,input.region ?? null,input.workspace ?? null,sealed)
      }
      return {...(saving?this.metadata(id):item),status:'ready',updatedAt:Date.now(),...report}
    } catch(error) {
      if (saving) throw new Error(error instanceof ExpiredGrant ? '登录已过期或无权查询，请重新授权。'
        :'未能验证用量，请检查登录信息、工作区和网络。原有设置已保留。')
      return {...item,status:error instanceof ExpiredGrant?'expired':'error'}
    }
  }
}
