import { authorizationLink } from './adapters/login-link.mts'
import { cloudAccount, type ActiveTerminal } from '../shared/provider-accounts.mts'
import type { WorkspaceResources } from './workspace-resources.mts'
import { forgetProviderAccount, rememberProviderAccount } from './provider-accounts.mts'
import { accountStatus, detectedFields } from './account-fields.mts'
import { hasKey, isRecord, storedJson } from '../shared/guards.mts'
import type { Detection } from './adapters/types.mts'
import { errorCode, errorMessage } from './errors.mts'
import type { BrowserWindow } from 'electron'
import type { CommandArgs } from '../shared/ipc.mts'
import type { Database } from './database.mts'
import type { StoredAccount } from './rows.mts'
import type { WorkspaceOptions } from './workspace-types.mts'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { join, dirname, basename, isAbsolute, resolve, sep } from 'node:path'
import { homedir } from 'node:os'
import { redact } from './native.mts'
import { agentsById } from '../shared/agent-catalog.mts'
import { isClaudeGateway, isSystemAccount, nativeLoginMessage } from '../shared/auth-errors.mts'

type AccountContext = Pick<WorkspaceResources, 'db' | 'lifetime' | 'closed' | 'notify'> & {
  agyConnections?: Pick<import('./antigravity-connections.mts').AntigravityConnections,'prepare'|'save'>
  busyAccount(id: string): boolean
  invalidateCatalogs(id: string): void
}

interface Candidate extends Detection {
  provider: string
  source: string
  appInstalled?: boolean
  cliInstalled?: boolean
  existingAccountId?: string
  binding?: {identity: string; source: string}
  canReuseBinding?: boolean
}
interface Login {
  accountId?: string
  controller: AbortController
  requestId?: string
  owner?: BrowserWindow
  done: Promise<void>
  link?: string
}
type Metadata = Omit<Detection, 'bin'> & {source: string; bin?: string | null; appInstalled?: boolean}

const savedFields = detectedFields.required({source:true})
function metadata(record: Metadata) {
  const info: Record<string, string | boolean> = {}
  for (const key of Object.keys(savedFields.shape)) {
    if (!hasKey(record,key)) continue
    const value = record[key]
    if (value != null) info[key] = typeof value === 'boolean' ? value : redact(value).slice(0,8192)
  }
  return savedFields.parse(info)
}

// Resolve existing parents as well: a default config path may not exist yet.
async function canonical(path: string): Promise<string> {
  try { return await realpath(path) } catch (error) {
    if (errorCode(error) !== 'ENOENT' || dirname(path) === path) throw error
    return join(await canonical(dirname(path)), basename(path))
  }
}

export class Accounts {
  readonly workspace: AccountContext
  readonly db: Database
  readonly root: string
  readonly appDirectories: string[]
  readonly locate: WorkspaceOptions['locate']
  readonly discoverySources: (provider: string) => (string | undefined)[] | Promise<(string | undefined)[]>
  readonly adapters: WorkspaceOptions['adapters']
  readonly openUrl: WorkspaceOptions['openUrl']
  readonly candidates: Map<string, Candidate>
  readonly updating: Set<string>
  // Terminal chats have no Bot membership. Hold their actual login until PTY exit
  // even if another window changes the default for new launches.
  readonly terminals = new Set<ActiveTerminal & {
    restart?: (accountId:string|null,force:boolean)=>Promise<void>
  }>()
  readonly logins: Map<string, Login>
  writes: Promise<unknown>

  constructor(workspace: AccountContext,
    options: Pick<WorkspaceOptions, 'root' | 'adapters' | 'locate' | 'discoverySources' | 'openUrl'>) {
    this.workspace = workspace
    this.db = workspace.db
    this.root = join(options.root, 'profiles')
    const appData = process.platform === 'darwin' ? join(homedir(), 'Library', 'Application Support')
      : process.platform === 'win32' ? (process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'))
      : (process.env.XDG_CONFIG_HOME || join(homedir(), '.config'))
    this.appDirectories = [...new Set([resolve(options.root), join(appData, 'BoTeam')])]
    this.locate = options.locate
    this.discoverySources = options.discoverySources || (() => [undefined])
    this.adapters = options.adapters
    this.openUrl = options.openUrl
    this.candidates = new Map()
    this.updating = new Set()
    this.logins = new Map()
    this.writes = Promise.resolve()
  }
  adapter(provider: string) {
    const adapter = Object.hasOwn(this.adapters, provider) && this.adapters[provider]
    if (!adapter) throw new Error('无法识别此原生工具。')
    return adapter
  }
  locateSystem(provider: string) {
    return this.locate(provider, undefined, {systemDefault:true})
  }
  async current(account: StoredAccount) {
    if (!isSystemAccount(account)) return account
    const id = await this.systemDefault(account.provider, account)
    return this.db.account(id)
  }
  async systemDefault(provider: string, existing?: StoredAccount) {
    const agent = agentsById[provider]
    const adapter = this.adapter(provider)
    const signal = this.workspace.lifetime.signal
    const paths = await this.locateSystem(provider)
    if (!paths.bin) throw new Error('请先安装 ' + (agent?.label || provider) + ' 的本机 CLI。')
    // A system default points to the host's current CLI, even when the CLI changes
    // login. Keep it distinct from immutable, user-selected subscription identities.
    if (existing?.status === 'ready' && existing.bin === paths.bin && existing.source === paths.source)
      return existing.id
    const state = await adapter.inspectNative?.({ ...paths, bin: paths.bin, signal })
    signal.throwIfAborted()
    if (state === 'signed-out') throw new Error(nativeLoginMessage(provider))
    return this.serialize(() => {
      signal.throwIfAborted()
      const identity = 'native:' + provider
      const known = this.db.get<{ id: string; info: string }>('SELECT id,info FROM accounts WHERE provider=? AND identity=?', provider, identity)
      if (existing && known?.id !== existing.id) throw new Error('账号绑定已经变更。')
      const previousInfo = storedJson(known?.info)
      const info: Record<string, unknown> = { ...(isRecord(previousInfo) && previousInfo), source:paths.source, bin:paths.bin,
        managed:false, status:'ready', loginState:'native' }
      delete info.reason
      const record = JSON.stringify(info)
      if (known?.info === record) return known.id
      // A removed system binding may still own ordinary native threads. Reuse its
      // ID on rediscovery so those threads remain associated with their original account.
      const previous = known ? undefined : this.db.get<{ accountId: string }>(`SELECT t.accountId FROM threads t JOIN agent_sessions s ON s.chatId=t.chatId
        WHERE s.provider=? AND t.botId=? AND NOT EXISTS(SELECT 1 FROM accounts a WHERE a.id=t.accountId)
        ORDER BY t.rowid DESC LIMIT 1`,provider,'agent:' + provider)
      const id = known?.id || previous?.accountId || randomUUID()
      if (known) {
        this.db.run('UPDATE accounts SET info=? WHERE id=?',record,id)
        this.workspace.invalidateCatalogs(id)
      } else this.db.run('INSERT INTO accounts(id,provider,identity,info) VALUES(?,?,?,?)',id,provider,identity,record)
      this.workspace.notify()
      return id
    })
  }
  async probe(provider: string, source: string | undefined, managed = false, signal = this.workspace.lifetime.signal): Promise<Candidate> {
    const adapter = this.adapter(provider)
    if (source && (typeof source !== 'string' || !isAbsolute(source)))
      throw new Error('请选择本机配置目录。')
    const paths = await this.locate(provider, source)
    if (provider === 'antigravity' && !managed) await this.externalLocation(paths.source)
    let result: Detection
    try {
      result = await adapter.detect({ ...paths, managed, signal,
        ...(provider === 'antigravity' && !managed && { checkExternalSource: path => this.externalLocation(path) }),
      })
    } catch (error) {
      if (errorCode(error) === 'INTERNAL_PROFILE') throw error
      signal?.throwIfAborted()
      result = {
        status: paths.bin ? 'blocked' : 'missing',
        reason: '无法读取原生登录状态。请检查工具版本和配置目录。',
      }
    }
    if (!accountStatus.safeParse(result.status).success) throw new Error('原生工具返回了未知的登录状态。')
    return {
      ...metadata({ ...paths, ...result }),
      ...(typeof result.configFound === 'boolean' && { configFound: result.configFound }),
      ...(typeof result.requiresAuthorization === 'boolean' && { requiresAuthorization: result.requiresAuthorization }),
      ...(typeof paths.cliInstalled === 'boolean' && { cliInstalled: paths.cliInstalled }),
      provider,
      identity: result.identity ? redact(result.identity) : null,
    }
  }
  async detect({ provider, source }: CommandArgs<'detect'> = {}) {
    const keys = provider ? [provider] : Object.keys(this.adapters)
      .filter(key => !source || agentsById[key]?.managedLogin !== false)
    const entries = await Promise.all(keys.map(async key => {
      if (key === 'antigravity') return this.detectAntigravity(source)
      return Promise.all((source ? [source] : await this.discoverySources(key)).map(dir => this.probe(key, dir)))
    }))
    return entries.flat().map((record) => {
      const candidateId = randomUUID()
      this.candidates.set(candidateId, record)
      if (this.candidates.size > 500) this.candidates.delete(this.candidates.keys().next().value!)
      const { binding, ...visible } = record
      return { candidateId, ...visible }
    })
  }
  matchingAntigravityAccount(external: Candidate) {
    const email = external.email?.toLowerCase()
    if (!email) return
    const accounts = this.db.all<{id:string; identity:string; source:string; managed:number}>(`SELECT id,identity,source,managed FROM account_details
      WHERE provider='antigravity' AND lower(email)=?`, email)
    const verified = accounts.find(row => row.managed && this.ownsProfile(row.source) &&
      row.identity === 'google:' + email)
    if (verified) return verified
    const legacy = accounts.filter(row => !row.managed && row.identity.startsWith('source:'))
    return legacy.find(row => row.source === external.source || row.identity === external.identity) ||
      (legacy.length === 1 ? legacy[0] : undefined)
  }
  async externalLocation(source: string) {
    if (typeof source !== 'string' || !isAbsolute(source)) throw new Error('请选择本机原生配置目录。')
    const [dir, internal] = await Promise.all([canonical(resolve(source)), Promise.all(this.appDirectories.map(canonical))])
    const comparable = (path: string) => ['darwin', 'win32'].includes(process.platform) ? path.toLowerCase() : path
    const checked = comparable(dir)
    if (internal.map(comparable).some(root => checked === root || checked.startsWith(root + sep))) {
      const error = new Error('请选择 Antigravity 桌面端或 agy 的原生配置目录。')
      Object.assign(error, {code: 'INTERNAL_PROFILE'})
      throw error
    }
    return dir
  }
  async detectAntigravity(source?: string) {
    if (source && (typeof source !== 'string' || !isAbsolute(source))) throw new Error('请选择本机配置目录。')
    const dirs = source ? [source] : await this.discoverySources('antigravity')
    const probes = await Promise.all(dirs.map(async dir => {
      try { return await this.probe('antigravity', dir) } catch (error) {
        if (source || errorCode(error) !== 'INTERNAL_PROFILE') throw error
        return null
      }
    }))
    const seen = new Set()
    const rows = []
    for (const external of probes.filter(probe => probe !== null)) {
      const dir = await this.externalLocation(external.source)
      if (seen.has(dir)) continue
      seen.add(dir)
      const saved = this.matchingAntigravityAccount(external)
      const canAuthorize = external.requiresAuthorization ??
        Boolean(external.bin && external.status === 'blocked' && external.identity?.startsWith('source:'))
      const canReuseBinding = Boolean(canAuthorize && saved?.managed && external.loginState !== 'signed-out')
      rows.push({ ...external, canReuseBinding, requiresAuthorization: canAuthorize && !canReuseBinding,
        ...(saved && { existingAccountId: saved.id, binding: { identity:saved.identity, source:saved.source } }),
      })
    }
    return rows
  }
  async recheckExternal(candidate: Candidate, signal = this.workspace.lifetime.signal) {
    const current = await this.probe('antigravity', candidate.source, false, signal)
    if (!current.bin || current.status === 'missing' || (candidate.configFound && !current.configFound) ||
        current.identity !== candidate.identity ||
        current.email?.toLowerCase() !== candidate.email?.toLowerCase() ||
        (current.loginState === 'signed-out' && candidate.loginState !== 'signed-out') ||
        (current.status === 'blocked' && current.requiresAuthorization === false))
      throw new Error('外部 Antigravity 配置或登录身份已变化，请重新检测。')
    return current
  }
  candidateAccount(candidate?: Candidate | null) {
    if (!candidate?.existingAccountId) return null
    const current = this.db.account(candidate.existingAccountId)
    if (current.provider !== candidate.provider || current.identity !== candidate.binding?.identity ||
        current.source !== candidate.binding.source)
      throw new Error('账号绑定已变化，请重新检测。')
    return current
  }
  async privateDir() {
    await mkdir(this.root, { recursive: true, mode: 0o700 })
    return mkdtemp(join(this.root, 'profile-'))
  }
  ownsProfile(path?: string | null): path is string {
    return !!path && dirname(resolve(path)) === this.root && /^profile-[a-zA-Z0-9]{6}$/.test(basename(path))
  }
  async release(path?: string | null) {
    // Only generated direct children are ours. Native client configuration is never deleted.
    if (this.ownsProfile(path)) {
      const inUse = this.db.all<{ info: string }>('SELECT info FROM accounts').some(({ info }) => {
        const data = storedJson(info)
        // An unreadable binding is not proof that its directory can be deleted.
        return !isRecord(data) || data.source === path || data.credentialSource === path
      })
      if (!inUse) await rm(path, { recursive: true, force: true })
    }
  }
  serialize<T>(fn: () => T | Promise<T>) {
    const op = this.writes.then(fn)
    this.writes = op.catch(() => {})
    return op
  }
  async adopt(candidate: Candidate, existingId?: string, signal = this.workspace.lifetime.signal) {
    if (this.workspace.closed) throw new Error('工作台已关闭。')
    signal.throwIfAborted()
    if (!candidate.identity || !['ready', 'blocked'].includes(candidate.status))
      throw new Error('请在原生工具完成登录并重新检测。')
    const known = this.db.get<{ id: string }>(
      'SELECT id FROM accounts WHERE provider=? AND identity=?',
      candidate.provider,
      candidate.identity,
    )
    const target = existingId ? this.db.account(existingId) : null
    const firstVerifiedLogin =
      target?.status === 'blocked' && target.identity.startsWith('source:') && !known
    if (
      firstVerifiedLogin && target.provider === 'antigravity' && target.email &&
      target.email.toLowerCase() !== candidate.email?.toLowerCase()
    ) throw new Error('Google 登录邮箱与此 Antigravity 来源显示的邮箱不符。请使用原账号重新授权，或单独添加新账号。')
    if (target && known?.id !== existingId && !firstVerifiedLogin)
      throw new Error('本次登录的身份与绑定账号不符，原绑定已保留。')
    const existing = target || (known ? this.db.account(known.id) : null)
    if (candidate.provider === 'antigravity' && !candidate.managed && candidate.status === 'blocked' &&
        existing?.email && existing.email.toLowerCase() !== candidate.email?.toLowerCase())
      throw new Error('同一来源的上次登录邮箱已变更。请直接授权并导入所选 Google 账号。')
    if (existing && this.workspace.busyAccount(existing.id))
      throw new Error('账号仍有待处理任务，请结束任务后更新绑定。')
    const id = existing?.id || randomUUID()
    if (existing) this.updating.add(id)
    let profile
    try {
      const externalAgy = candidate.provider === 'antigravity' && !candidate.managed && candidate.status === 'ready'
      const reusable = !externalAgy && !firstVerifiedLogin && existing?.source
      profile = reusable ? existing.source : await this.privateDir()
      const threadIds = this.db
        .all<{ threadId: string }>('SELECT threadId FROM threads WHERE accountId=?', id)
        .map((r) => r.threadId)
      const prepared = await this.adapter(candidate.provider).prepare({
        candidate: { ...candidate, identity: candidate.identity, signal },
        profile,
        existing: firstVerifiedLogin ? null : existing,
        isLogin: candidate.managed === true,
        threadIds,
      })
      if (this.workspace.closed) throw new Error('工作台已关闭。')
      signal.throwIfAborted()
      if (prepared.identity && prepared.identity !== candidate.identity)
        throw new Error('导入期间账号身份已变化，请重新检测。')
      if (externalAgy && (!prepared.managed || prepared.source !== profile || prepared.status !== 'ready' ||
          prepared.identity !== candidate.identity))
        throw new Error('未能在独立 agy 配置中核验该订阅，导入已停止。')
      const origin = candidate.managed && candidate.provider === 'antigravity'
        ? (candidate.origin || existing?.origin || candidate.source) : candidate.source
      const info = metadata({ ...candidate, ...prepared, origin })
      if (candidate.provider === 'antigravity' && existing?.managed && existing.identity === candidate.identity) {
        if (!info.cwd && existing.cwd) info.cwd = existing.cwd
        if (!info.model && existing.model) info.model = existing.model
        if (prepared.source === existing.source && !info.credentialSource && existing.credentialSource)
          info.credentialSource = existing.credentialSource
      }
      const identity = candidate.identity
      if (existing)
        this.db.run(
          'UPDATE accounts SET identity=?,info=? WHERE id=?',
          candidate.identity,
          JSON.stringify(info),
          id,
        )
      else this.db.transaction(() => {
        this.db.run('INSERT INTO accounts(id,provider,identity,info) VALUES(?,?,?,?)',
          id, candidate.provider, identity, JSON.stringify(info))
        rememberProviderAccount(this.db,candidate.provider,id)
      })
      if (existing) {
        this.workspace.invalidateCatalogs(id)
        await this.release(existing.source)
        if (existing.managed) await this.release(existing.credentialSource)
      }
      await this.release(profile)
      this.workspace.notify()
      return id
    } catch (e) {
      await this.release(profile)
      throw e
    } finally {
      this.updating.delete(id)
    }
  }
  async import({ candidateIds }: CommandArgs<'import'>) {
    if (!Array.isArray(candidateIds) || !candidateIds.length)
      throw new Error('请先选择要导入的账号。')
    const ids = []
    const errors = []
    for (const key of new Set(candidateIds)) {
      const candidate = this.candidates.get(key)
      if (!candidate) {
        errors.push('检测记录已失效，请重新检测。')
        continue
      }
      try {
        ids.push(await this.serialize(async () => {
          const bound = this.candidateAccount(candidate)
          if (candidate.provider !== 'antigravity') return this.adopt(candidate, bound?.id)
          const direct = candidate.status === 'ready'
          if (!direct && !candidate.canReuseBinding) throw new Error('请先通过 Google 官方授权绑定此订阅。')
          const external = await this.recheckExternal(candidate)
          if (direct && external.status !== 'ready') throw new Error('原生登录状态已变化，请重新检测。')
          if (bound?.managed && this.ownsProfile(bound.source)) {
            const verified = await this.probe('antigravity', bound.source, true)
            if (verified.status === 'ready' && verified.identity === bound.identity &&
                verified.email?.toLowerCase() === external.email?.toLowerCase() &&
                (!direct || (verified.identity === external.identity && verified.plan && verified.plan === external.plan))) {
              return this.adopt({ ...verified, managed:true, origin:external.source, sourceKind:external.sourceKind,
                ...(external.model && {model:external.model}), ...(external.cwd && {cwd:external.cwd}),
              }, bound.id)
            }
          }
          if (direct) return this.adopt(external, bound?.id)
          throw new Error('现有绑定无法核验此 Google 账号，请重新授权。')
        }))
      } catch (e) {
        errors.push(redact(errorMessage(e)))
      }
    }
    if (errors.length)
      throw new Error((ids.length ? `已导入 ${ids.length} 个账号。` : '') + errors.join(' '))
    return [...new Set(ids)]
  }
  async login({ provider, accountId, candidateId, requestId, fresh = false, cloud }: CommandArgs<'login'>, owner?: BrowserWindow) {
    const candidate = candidateId ? this.candidates.get(candidateId) : null
    if (candidateId && (!candidate || candidate.provider !== 'antigravity'))
      throw new Error('检测记录已失效，请重新检测。')
    if (candidate && !candidate.requiresAuthorization && !candidate.canReuseBinding)
      throw new Error('此原生配置不支持通过此入口授权，请重新检测。')
    if (candidate && ((provider && provider !== candidate.provider) ||
        (accountId && accountId !== candidate.existingAccountId))) throw new Error('所选账号与检测记录不符。')
    if (requestId != null && (typeof requestId !== 'string' || !/^[\w-]{1,128}$/.test(requestId) ||
        [...this.logins.values()].some(login => login.requestId === requestId))) throw new Error('登录请求无效。')
    const current = candidate ? this.candidateAccount(candidate) : accountId ? this.db.account(accountId) : null
    if (isClaudeGateway(current)) throw new Error('请在远程 Claude 连接中更新设备密钥。')
    const key = current?.provider || candidate?.provider || provider
    if (!key) throw new Error('无法识别此原生工具。')
    const billing = cloud!==undefined || cloudAccount(current)
    if (billing && (!cloud || candidate || key!=='antigravity' || provider && provider!==key ||
        current && (!cloudAccount(current) || cloud.method!==current.sourceKind))) throw new Error('请使用原账户的登录方式进行授权。')
    const adapter = this.adapter(key)
    if (isSystemAccount(current)) throw new Error(nativeLoginMessage(key))
    if (typeof adapter.login !== 'function')
      throw new Error('此智能体通过本机 CLI 登录，请打开其终端并使用原生登录命令。')
    const previous = this.logins.get(key)
    if (previous && !previous.controller.signal.aborted) throw new Error('该工具已有正在进行的授权，请先取消该次授权。')
    const abort = new AbortController()
    const { promise: done, resolve: finish } = Promise.withResolvers<void>()
    const login:Login = { controller: abort, accountId: current?.id, requestId, owner, done }
    const offerLink=(url:string)=>{
      if (!billing && owner && requestId && this.logins.get(key)===login && !abort.signal.aborted) {
        const verified=authorizationLink(key,url)
        if (verified) login.link=verified
      }
    }
    const openUrl=async(url:string)=>{
      abort.signal.throwIfAborted()
      offerLink(url)
      try { await this.openUrl(url) }
      catch (error) {
        if (!login.link || login.link!==authorizationLink(key,url)) throw error
        // The caller can still copy the verified link if no default browser opened.
      }
    }
    this.logins.set(key, login)
    let source, verified = false, timedOut = false
    const newScope = candidate
      ? 'source-' + createHash('sha256').update(JSON.stringify([candidate.source, candidate.email])).digest('hex')
      : 'new'
    const stageKey = !billing && typeof adapter.hasStagedLogin === 'function'
      ? 'pending-login/' + key + '/' + (current?.id || newScope)
      : null
    const timeout = setTimeout(() => {
      timedOut = true
      abort.abort()
    }, (stageKey ? 30 : 5) * 60_000)
    try {
      // Reserve the new UI request immediately, but let the old CLI release its
      // callback listener and finish cleaning its staged profile before starting.
      if (previous) await previous.done
      abort.signal.throwIfAborted()
      if (candidate) await this.recheckExternal(candidate, abort.signal)
      if (stageKey) {
        const saved = this.db.get<{ value: string | null }>('SELECT value FROM settings WHERE key=?', stageKey)?.value
        if (this.ownsProfile(saved)) {
          if (!fresh && await adapter.hasStagedLogin?.({ source: saved })) source = saved
          else await this.release(saved)
        }
      }
      source ||= await this.privateDir()
      if (stageKey) this.db.run('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)', stageKey, source)
      const paths = await this.locate(key, source)
      abort.signal.throwIfAborted()
      if (!paths.bin) throw new Error('请先安装 ' + (agentsById[key]?.label || key) + ' 的本机 CLI。')
      if (billing) {
        const connections=this.workspace.agyConnections
        if (!connections) throw new Error('此设备暂不支持添加云连接。')
        const id=current?.id || randomUUID()
        const {access,row}=connections.prepare(id,cloud)
        const bin=paths.bin
        const folder=source
        if (current && (this.workspace.busyAccount(id) || [...this.terminals].some(t=>t.accountId===id)))
          throw new Error('请先停止使用此账户的任务和终端。')
        if (current) this.updating.add(id)
        try {
          try {
            await adapter.login({...paths,bin,cloud:access,openUrl:this.openUrl,signal:abort.signal,
              ...(current?.source && {previous:{source:current.source,threads:this.db.all<{threadId:string}>(
                'SELECT threadId FROM threads WHERE accountId=?',id).map(r=>r.threadId)}})})
          } catch {
            throw new Error('Antigravity 未能确认此登录。请检查 agy 版本、凭据和项目权限。')
          }
          return await this.serialize(async()=>{
            abort.signal.throwIfAborted()
            this.workspace.lifetime.signal.throwIfAborted()
            if (current && (this.db.account(id).source!==current.source || this.workspace.busyAccount(id) ||
                [...this.terminals].some(t=>t.accountId===id))) throw new Error('账户正在使用或已更改，请重新授权。')
            connections.save(row,access,bin,folder,!!current)
            this.workspace.invalidateCatalogs(id)
            this.workspace.notify()
            if (current) await this.release(current.source)
            return id
          })
        } finally {this.updating.delete(id)}
      }
      await adapter.login({ ...paths, bin: paths.bin, openUrl, offerLink, signal: abort.signal })
      delete login.link
      abort.signal.throwIfAborted()
      const record = await this.probe(key, source, true, abort.signal)
      abort.signal.throwIfAborted()
      record.managed = true
      if (record.status !== 'ready')
        throw new Error(record.reason || '官方授权完成后仍无法核实账号。')
      verified = true
      if (candidate?.email && record.email?.toLowerCase() !== candidate.email.toLowerCase())
        throw new Error('Google 登录邮箱与所选 Antigravity 账号不符，请选择对应账号重新授权。')
      if (candidate) {
        const external = await this.recheckExternal(candidate, abort.signal)
        record.origin = external.source
        if (external.sourceKind) record.sourceKind = external.sourceKind
        if (external.model) record.model = external.model
        if (external.cwd) record.cwd = external.cwd
      }
      return await this.serialize(() => {
        this.candidateAccount(candidate)
        return this.adopt(record, current?.id, abort.signal)
      })
    } catch (error) {
      const message = timedOut ? '原生登录窗口已超时。' : abort.signal.aborted ? '已取消本次授权。' : redact(errorMessage(error))
      if (stageKey && source && !verified && await adapter.hasStagedLogin?.({ source })) {
        source = null // The native grant can be resumed after closing the window or restarting BoTeam.
        throw new Error(message + ' 已保留本次 Google 授权，可继续完成原生设置。')
      }
      if (timedOut) throw new Error(message + ' 请重新开始授权。')
      if (requestId && abort.signal.aborted) throw new Error(message)
      throw error
    } finally {
      clearTimeout(timeout)
      try {
        if (source) {
          if (stageKey) this.db.run('DELETE FROM settings WHERE key=? AND value=?', stageKey, source)
          await this.release(source)
        }
      } finally {
        if (this.logins.get(key) === login) this.logins.delete(key)
        finish()
      }
    }
  }
  async loginLink({requestId,action}: CommandArgs<'loginLink'>, owner:BrowserWindow, copy:(text:string)=>Promise<boolean>) {
    if (!owner || owner.isDestroyed() || typeof requestId!=='string' || !requestId) return false
    const entry=[...this.logins.values()].find(l=>l.requestId===requestId && l.owner===owner)
    if (!entry?.link || entry.controller.signal.aborted) return false
    try {
      if (action==='copy') return await copy(entry.link)
      if (action==='open') {await this.openUrl(entry.link); return true}
      return action==='ready'
    } catch { return false }
  }

  cancelLogin({ requestId }: CommandArgs<'cancelLogin'>, owner?: BrowserWindow) {
    if (typeof requestId !== 'string' || !requestId) return false
    const login = [...this.logins.values()].find(entry => entry.requestId === requestId && entry.owner === owner)
    if (!login) return false
    login.controller.abort()
    return true
  }
  cancelAllLogins(owner?: BrowserWindow) {
    for (const login of this.logins.values()) if (!owner || login.owner === owner) login.controller.abort()
  }
  async remove({ id, onlyUnbound }: CommandArgs<'removeAccount'>) {
    return this.serialize(async () => {
      const account = this.db.account(id)
      if (onlyUnbound && this.db.get(`SELECT 1 FROM tasks t LEFT JOIN threads s ON s.chatId=t.chatId AND s.botId=t.botId
          WHERE (t.status='quota' AND t.accountId=?) OR (s.accountId=? AND t.status IN ('running','approval')) LIMIT 1`,id,id))
        throw new Error('请先结束使用此账户的任务或额度等待。')
      if (onlyUnbound && this.db.get('SELECT 1 FROM bots WHERE accountId=? AND archived=0 LIMIT 1',id))
        throw new Error('请先在「我的 Bot」中更换绑定的账户或归档 Bot。')
      if (isClaudeGateway(account) && this.db.get('SELECT 1 FROM bots WHERE accountId=? AND archived=0 LIMIT 1',id))
        throw new Error('有 Bot 正在使用此网关，请先更换其模型来源或归档该 Bot。')
      if (this.logins.get(account.provider)?.accountId === id) throw new Error('请先完成或关闭此账号的原生登录。')
      if ([...this.terminals].some(t => t.accountId === id)) throw new Error('请先关闭正在使用此账户的终端。')
      if (this.workspace.busyAccount(id)) throw new Error('请先停止该账号正在执行或排队的任务。')
      const stageKey = 'pending-login/' + account.provider + '/' + id
      const staged = this.db.get<{ value: string | null }>('SELECT value FROM settings WHERE key=?', stageKey)?.value
      this.db.transaction(() => {
        this.db.run('UPDATE bots SET archived=1 WHERE accountId=?', id)
        forgetProviderAccount(this.db,account.provider,id)
        this.db.run('DELETE FROM accounts WHERE id=?', id)
        this.db.run('DELETE FROM settings WHERE key=?', stageKey)
      })
      this.workspace.invalidateCatalogs(id)
      if (staged) await this.release(staged)
      await this.release(account.source)
      if (account.managed) await this.release(account.credentialSource)
      this.workspace.notify()
    })
  }
}
