import type { WorkspaceResources } from './workspace-resources.mts'
import type { CommandArgs, GatewayInput } from '../shared/ipc.mts'
import { hasKey, isRecord } from '../shared/guards.mts'
import type { AccountRequest, AgentAdapter, AgentModel, GatewayConnection, QuotaReport, QuotaWindow } from './adapters/types.mts'
import type { Database } from './database.mts'
import type { StoredAccount } from './rows.mts'
import type { WorkspaceOptions } from './workspace-types.mts'
import type { Accounts } from './accounts.mts'
import { randomUUID } from 'node:crypto'
import { isClaudeGateway } from '../shared/auth-errors.mts'
import { quotaWindow } from '../services/claude-gateway/rate-limits.mts'

type GatewayContext = Pick<WorkspaceResources, 'db' | 'lifetime' | 'notify'> & {
  accounts: Pick<Accounts, 'serialize' | 'locateSystem' | 'privateDir' | 'release' | 'remove'>
  busyAccount(id: string): boolean
  invalidateCatalogs(id: string): void
}

type Connection = Pick<GatewayConnection,'url' | 'key'>

export function normalizeGatewayUrl(value: unknown) {
  let url
  try {
    if (typeof value !== 'string' || value.length > 2048) throw new Error()
    url = new URL(value.trim())
  } catch { throw new Error('请输入有效的 Claude 网关地址。') }
  const loopback = url.hostname === 'localhost' || url.hostname === '[::1]' || /^127(?:\.\d+){3}$/.test(url.hostname)
  if (url.username || url.password || url.search || url.hash ||
      (url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')))
    throw new Error('网关地址须使用 HTTPS 或本机回环 HTTP，且不能包含账号、查询参数或片段。')
  return url.origin + url.pathname.replace(/\/+$/,'').replace(/\/v1$/,'')
}

async function readJson(response: Response, limit: number): Promise<unknown> {
  if (!response.body) throw new Error('网关返回空响应。')
  const chunks: Uint8Array[] = []
  let size=0
  for await (const chunk of response.body) {
    size += chunk.length
    if (size > limit) throw new Error()
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

async function readCatalog(response: Response, key: string) {
  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    if ([401,403].includes(response.status)) throw new Error('网关拒绝了设备密钥，请检查密钥及访问权限。')
    throw new Error('读取网关模型目录失败（HTTP '+response.status+'）。')
  }
  let body
  try {
    body=await readJson(response,1024*1024)
  } catch { throw new Error('网关模型目录返回的数据无效或过大。') }
  if (!isRecord(body) || !Array.isArray(body.data) || !body.data.length || body.has_more || body.data.length>2048)
    throw new Error('网关需要返回完整的可用模型目录。')
  const models: AgentModel[] = [], ids = new Set<string>()
  for (const entry of body.data) {
    if (!isRecord(entry)) throw new Error('网关模型目录包含无效或重复的模型标识。')
    const id=entry.id
    if (typeof id!=='string' || !/^[a-zA-Z0-9][a-zA-Z0-9._:/[\]-]{0,255}$/.test(id) || ids.has(id) || id.includes(key))
      throw new Error('网关模型目录包含无效或重复的模型标识。')
    ids.add(id)
    const label=typeof entry.display_name==='string' && entry.display_name.length<=250 &&
      !/[\u0000-\u001f]/.test(entry.display_name) && !entry.display_name.includes(key) ? entry.display_name.trim() : ''
    models.push({id,label:label || id,efforts:[]})
  }
  return models
}

export class ClaudeGatewayConnections {
  readonly ws: GatewayContext
  readonly db: Database
  readonly storage: WorkspaceOptions['safeStorage']
  readonly fetch: typeof fetch

  constructor(workspace: GatewayContext,{safeStorage, gatewayFetch=globalThis.fetch}: Pick<WorkspaceOptions, 'safeStorage' | 'gatewayFetch'>) {
    this.ws=workspace
    this.db=workspace.db
    this.storage=safeStorage
    this.fetch=gatewayFetch
    this.db.db.exec('CREATE TABLE IF NOT EXISTS claude_gateway_credentials(accountId TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE, sealed BLOB NOT NULL)')
  }
  stored(id: string) {
    const account = this.db.account(id)
    if (!isClaudeGateway(account) || account.identity!=='gateway:'+id) throw new Error('请选择有效的 Claude 网关连接。')
    return account
  }
  storageOperation<T>(fn: (storage: NonNullable<WorkspaceOptions['safeStorage']>) => T): T {
    try {
      if (!this.storage?.isEncryptionAvailable() ||
        (process.platform==='linux' && this.storage.getSelectedStorageBackend?.()==='basic_text')) throw new Error()
      return fn(this.storage)
    } catch { throw new Error('请解锁系统钥匙串或密钥环后，再使用 Claude 网关设备密钥。') }
  }
  keyFor(account: StoredAccount) {
    const row=this.db.get<{ sealed: Uint8Array }>('SELECT sealed FROM claude_gateway_credentials WHERE accountId=?',account.id)
    if (!row) throw new Error('请在远程 Claude 连接中重新填写设备密钥。')
    const stored: unknown = this.storageOperation(storage=>JSON.parse(storage.decryptString(Buffer.from(row.sealed))))
    if (!isRecord(stored) || typeof stored.key !== 'string' || stored.id!==account.id || stored.url!==normalizeGatewayUrl(account.gatewayUrl))
      throw new Error('网关设备密钥与连接地址不匹配，请重新配置。')
    return stored.key
  }
  resolveInput({id,url,key}: GatewayInput) {
    if (id!=null && (typeof id!=='string' || !id)) throw new Error('无效的网关连接。')
    const account=id ? this.stored(id) : null
    const base=normalizeGatewayUrl(url ?? account?.gatewayUrl)
    if (account?.gatewayUrl && base!==account.gatewayUrl)
      throw new Error('已有连接的服务器地址不能更换，请为新地址创建单独连接。')
    const device=(key==null || key==='') && account ? this.keyFor(account) : key
    if (typeof device!=='string' || !/^[\x21-\x7e]{1,512}$/.test(device)) throw new Error('请填写有效的设备密钥。')
    return {account,url:base,key:device}
  }
  async request({url,key}: Connection, path: string, signal?: AbortSignal) {
    try {
      return await this.fetch(url+path,{headers:{Authorization:'Bearer '+key,'anthropic-version':'2023-06-01'},
        redirect:'error',signal:AbortSignal.any([this.ws.lifetime.signal,...(signal?[signal]:[]),AbortSignal.timeout(10_000)])})
    } catch {
      this.ws.lifetime.signal.throwIfAborted()
      signal?.throwIfAborted()
      throw new Error('无法连接 Claude 网关，请检查地址、网络或 SSH 隧道。')
    }
  }
  async catalog(connection: Connection, signal?: AbortSignal) {
    return readCatalog(await this.request(connection,'/v1/models',signal),connection.key)
  }
  async quota(connection: Connection, model: string | undefined, signal: AbortSignal): Promise<QuotaReport | null> {
    const res=await this.request(connection,'/boteam/usage?model='+encodeURIComponent(model ?? ''),signal)
    if (!res.ok) {
      await res.body?.cancel().catch(() => {})
      if ([404,501].includes(res.status)) return null
      if ([401,403].includes(res.status)) throw new Error('网关拒绝了设备密钥，请检查密钥及访问权限。')
      throw new Error('读取远程 Claude 订阅额度失败（HTTP '+res.status+'）。')
    }
    let body: unknown
    try { body = await readJson(res,16*1024) } catch { return null }
    const quota = isRecord(body) && body.quota
    if (!isRecord(quota) || (quota.scope !== 'model' && quota.scope !== 'account') || !Array.isArray(quota.windows) ||
        quota.windows.length > 2 || (quota.scope === 'model' && quota.model !== model)) return null
    const windows: QuotaWindow[] = []
    for (const item of quota.windows) {
      if (!isRecord(item) || (item.minutes !== 300 && item.minutes !== 10080) || windows.some(w => w.minutes === item.minutes)) continue
      const window = quotaWindow(item.minutes,item.remainingPercent,item.resetsAt)
      if (window) windows.push(item.shared === true && quota.scope === 'model' && window.minutes === 300
        ? {...window, shared:true} : window)
    }
    return windows.length ? {scope:quota.scope, ...(quota.scope === 'model' && {model}), windows} : null
  }
  async test(input: GatewayInput) {
    return {models:await this.catalog(this.resolveInput(input))}
  }
  save(input: CommandArgs<'claudeGatewaySave'>) {
    return this.ws.accounts.serialize(async () => {
      const {account,url,key}=this.resolveInput(input)
      const name=typeof input.name==='string'?input.name.trim():''
      if (!name || name.length>100 || /[\u0000-\u001f]/.test(name)) throw new Error('请填写不超过 100 字的网关名称。')
      const models=await this.catalog({url,key})
      const model=input.model || models[0]?.id
      if (!model || !models.some(m=>m.id===model)) throw new Error('请选择该网关目录中可用的模型。')
      const {bin}=await this.ws.accounts.locateSystem('claude')
      if (!bin) throw new Error('请先安装本机 Claude Code CLI。')
      const id=account?.id || randomUUID()
      const sealed=this.storageOperation(storage=>storage.encryptString(JSON.stringify({id,url,key})))
      const source=account?.source || await this.ws.accounts.privateDir()
      try {
        this.ws.lifetime.signal.throwIfAborted()
        if (account && this.ws.busyAccount(id)) throw new Error('请先停止使用此网关连接的任务。')
        const info=JSON.stringify({name,gatewayUrl:url,source,bin,model,managed:false,status:'ready',loginState:'gateway'})
        this.db.transaction(()=>{
          if (account) this.db.run('UPDATE accounts SET info=? WHERE id=?',info,id)
          else this.db.run('INSERT INTO accounts(id,provider,identity,info) VALUES(?,?,?,?)',id,'claude','gateway:'+id,info)
          this.db.run('INSERT INTO claude_gateway_credentials(accountId,sealed) VALUES(?,?) ON CONFLICT(accountId) DO UPDATE SET sealed=excluded.sealed',id,sealed)
        })
      } catch (error) {
        if (!account?.source) await this.ws.accounts.release(source)
        throw error
      }
      this.ws.invalidateCatalogs(id)
      this.ws.notify()
      return {id}
    })
  }
  async remove({id}: CommandArgs<'claudeGatewayRemove'>) {
    this.stored(id)
    await this.ws.accounts.remove({id})
    return true
  }
  adapt(native: AgentAdapter) {
    const credentials = (id: string) => {
      const account = this.stored(id)
      const url = normalizeGatewayUrl(account.gatewayUrl)
      const key = this.keyFor(account)
      const readQuota: NonNullable<GatewayConnection['readQuota']> = (model, signal) =>
        this.quota({url,key},model || account.model,signal)
      return {account,url,key,readQuota}
    }
    const forward = async <T extends AccountRequest, R>(args: T,
      mode: 'run' | 'terminal' | 'composer' | 'catalog', call: (arg: T) => Promise<R>) => {
      if (!isClaudeGateway(args.account)) return call(args)
      const {account,url,key,readQuota} = credentials(args.account.id)
      const models = await this.catalog({url,key},args.signal)
      const local = mode === 'catalog' ? null : await this.ws.accounts.locateSystem('claude')
      const gateway: GatewayConnection = {
        url, key, models,
        ...(local?.source && {nativeSource:local.source,pluginCache:process.env.CLAUDE_CODE_PLUGIN_CACHE_DIR}),
        ...(mode === 'run' && {readQuota}),
      }
      return call({...args,account:{...account,...(mode === 'terminal' && {bin:args.account.bin}),gateway}})
    }
    const methods = {
      run: args => forward(args,'run',a => native.run(a)),
      terminal: args => forward(args,'terminal',a => native.terminal!(a)),
      composerActions: args => forward(args,'composer',a => native.composerActions!(a)),
      options: args => forward(args,'catalog',a => native.options!(a)),
      followupSuggestion: args => forward(args,'catalog',a => native.followupSuggestion!(a)),
      answerPeerQuestion: args => forward(args,'catalog',a => native.answerPeerQuestion!(a)),
      quota: async args => isClaudeGateway(args.account)
        ? credentials(args.account.id).readQuota(args.model,args.signal)
        : native.quota!(args),
      subscription: async args => isClaudeGateway(args.account) ? null : native.subscription!(args),
    } satisfies Partial<AgentAdapter>
    // The host's adapter remains the source of truth for native capabilities.
    // Late additions or replacements, including those made through the workspace,
    // must be visible to other callers and to a workspace reopened with that adapter.
    return new Proxy(native, {
      get(target,name,receiver) {
        const value: unknown = Reflect.get(target,name,receiver)
        return typeof value === 'function' && hasKey(methods,name) ? methods[name] : value
      },
    })
  }
}
