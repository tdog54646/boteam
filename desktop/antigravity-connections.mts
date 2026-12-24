import { z } from 'zod'
import { cloudAccount, type AntigravityAccess } from '../shared/provider-accounts.mts'
import { hasKey, isRecord, storedJson } from '../shared/guards.mts'
import { rememberProviderAccount } from './provider-accounts.mts'
import { deviceStorage } from './device-credentials.mts'
import type { AgentAdapter, AccountRequest } from './adapters/types.mts'
import type { Database } from './database.mts'
import type { WorkspaceOptions } from './workspace-types.mts'

const label=z.string().trim().min(1).max(80).regex(/^[^\x00-\x1f]+$/)
const project=z.string().trim().regex(/^(?:[a-z][a-z0-9-]{4,28}[a-z0-9]|\d{6,20})$/)
const location=z.string().trim().regex(/^[a-z][a-z0-9-]{1,61}$/)
const key=z.string().min(1).max(8192).regex(/^[\x21-\x7e]+$/)
const schema=z.discriminatedUnion('method',[
  z.object({method:z.literal('oauth-business'),project,location,label}).strict(),
  z.object({method:z.literal('agent-platform'),project:project.optional(),location:location.optional(),label}).strict(),
  z.object({method:z.literal('gemini-api-key'),key:key.optional(),useEnvironment:z.boolean().optional(),label}).strict(),
])
const invalid=()=>new Error('请检查 Antigravity 登录方式、项目、区域或密钥。')
type Row={accountId:string;config:string;sealed:Uint8Array|null}

// The profile and method are bound together. No account object, catalog or
// renderer snapshot ever contains a Gemini key. Only the chosen CLI receives it.
export class AntigravityConnections {
  readonly db:Database
  readonly storage:WorkspaceOptions['safeStorage']
  constructor(db:Database,storage:WorkspaceOptions['safeStorage']) {
    this.db=db
    this.storage=storage
    db.db.exec('CREATE TABLE IF NOT EXISTS antigravity_connections('+
      'accountId TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,config TEXT NOT NULL,sealed BLOB)')
  }
  prepare(id:string,input:unknown) {
    const cloud:AntigravityAccess|undefined=schema.safeParse(input).data
    if (!cloud) throw invalid()
    if (cloud.method==='agent-platform') {
      const selected=cloud.project || process.env.GOOGLE_CLOUD_PROJECT || process.env.GCLOUD_PROJECT
      const region=cloud.location || process.env.GOOGLE_CLOUD_LOCATION || 'global'
      if (!project.safeParse(selected).success || !location.safeParse(region).success)
        throw new Error('请提供 Google Cloud 项目 ID 和有效的区域。')
      cloud.project=selected
      cloud.location=region
    }
    const {key:secret,...publicFields}=cloud
    const config=JSON.stringify(publicFields)
    let sealed:Buffer|null=null
    if (cloud.method==='gemini-api-key') {
      if (!!cloud.useEnvironment===!!secret) throw invalid()
      if (secret) {
        if (cloud.label.includes(secret)) throw invalid()
        sealed=deviceStorage(this.storage,s=>s.encryptString(JSON.stringify({id,config,secret})))
      }
    }
    const row={accountId:id,config,sealed}
    return {row,access:this.access(row)}
  }
  access({accountId,config,sealed}:Row):AntigravityAccess {
    const value=schema.safeParse(storedJson(config)).data
    if (!value) throw invalid()
    if (value.method!=='gemini-api-key') return value
    let secret:unknown
    if (sealed) {
      const info=deviceStorage(this.storage,s=>storedJson(s.decryptString(Buffer.from(sealed))))
      if (!isRecord(info) || info.id!==accountId || info.config!==config) throw invalid()
      secret=info.secret
    } else if (value.useEnvironment) secret=process.env.GEMINI_API_KEY
    if (typeof secret!=='string' || !key.safeParse(secret).success) throw new Error('未找到可用的 Gemini API 密钥。')
    return {...value,key:secret}
  }
  save(row:Row,access:AntigravityAccess,bin:string,source:string,update:boolean) {
    const {accountId:id,config,sealed}=row
    const info=JSON.stringify({status:'ready',source,sourceKind:access.method,bin,managed:true,loginState:'signed-in',
      organization:access.project?[access.project,access.location].filter(Boolean).join(' · '):undefined})
    this.db.transaction(()=>{
      if (update) {
        if (!this.db.run("UPDATE accounts SET info=?,note=? WHERE id=? AND provider='antigravity' AND identity=?",
          info,access.label,id,'agy-cloud:'+id).changes) throw invalid()
      } else {
        this.db.run('INSERT INTO accounts(id,provider,identity,info,note) VALUES(?,?,?,?,?)',
          id,'antigravity','agy-cloud:'+id,info,access.label)
        rememberProviderAccount(this.db,'antigravity',id)
      }
      this.db.run('INSERT OR REPLACE INTO antigravity_connections(accountId,config,sealed) VALUES(?,?,?)',id,config,sealed)
    })
  }
  adapt(native:AgentAdapter) {
    const forward=<T extends AccountRequest,R>(args:T,launch:(input:T)=>Promise<R>)=>{
      if (!cloudAccount(args.account)) return launch(args)
      const account=this.db.account(args.account.id)
      const row=this.db.get<Row>('SELECT * FROM antigravity_connections WHERE accountId=?',account.id)
      if (!row || !account.managed || account.identity!=='agy-cloud:'+account.id ||
          account.identity!==args.account.identity || account.source!==args.account.source) throw invalid()
      const cloud=this.access(row)
      if (cloud.method!==account.sourceKind) throw invalid()
      return launch({...args,account:{...account,cloud}})
    }
    const methods={
      run:args=>forward(args,input=>native.run(input)),
      terminal:args=>forward(args,input=>native.terminal!(input)),
      options:args=>forward(args,input=>native.options!(input)),
      composerActions:args=>forward(args,input=>native.composerActions!(input)),
      followupSuggestion:args=>forward(args,input=>native.followupSuggestion!(input)),
      answerPeerQuestion:args=>forward(args,input=>native.answerPeerQuestion!(input)),
      subscription:async args=>cloudAccount(args.account)?null:native.subscription!(args),
      quota:async args=>cloudAccount(args.account)?null:native.quota!(args),
    } satisfies Partial<AgentAdapter>
    return new Proxy(native,{get(target,name,receiver) {
      const value:unknown=Reflect.get(target,name,receiver)
      return typeof value==='function' && hasKey(methods,name) ? methods[name] : value
    }})
  }
}
