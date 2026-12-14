import { isSystemAccount } from '../shared/auth-errors.mts'
import type { ActorScope } from '../shared/chat-commands.mts'
import type { ModelCatalog } from '../shared/renderer-models.mts'
import type { AgentAdapter, AgentScope, ComposerActions } from './adapters/types.mts'
import type { StoredAccount } from './rows.mts'

interface CatalogScope extends AgentScope {
  account: StoredAccount
  bot: AgentScope['bot'] & {planMode?: boolean}
}

interface CatalogAccess {
  signal: AbortSignal
  account(accountId: string): StoredAccount
  binding(input: ActorScope): StoredAccount
  current(account: StoredAccount): Promise<StoredAccount>
  adapter(provider: string): AgentAdapter
  context(input: ActorScope): CatalogScope
  verify(input: ActorScope): Promise<AgentScope>
  saveDefault(accountId: string, model: string): void
}

export interface ModelEntry {
  key: string
  pending?: Promise<ModelCatalog> | null
  options?: ModelCatalog | null
}
export interface ActionEntry {
  key: string
  pending: Promise<ComposerActions> | null
  result: ComposerActions | null
}

export function catalogKey(account: StoredAccount) {
  return JSON.stringify([account.id, account.provider, account.identity, account.status, account.bin,
    account.source, account.credentialSource, account.managed, account.plan,
    account.provider === 'antigravity' ? account.model : null])
}
export function actionCatalogKey(scope: CatalogScope) {
  return JSON.stringify([catalogKey(scope.account), scope.cwd, scope.threadId,
    scope.bot.model || scope.account.model, scope.bot.effort, scope.permission, scope.bot.planMode || false])
}

// Publish the in-flight promise before entering an adapter. Some adapters
// synchronously start another lookup, even before returning their promise.
function loadOnce<T>(entry: {pending?: Promise<T> | null}, read: () => Promise<T>, onFinish?: () => void) {
  if (entry.pending) return entry.pending
  // All readers await the same promise. An extra await for the first one
  // would let a later permission write overtake its original lookup.
  const result = Promise.withResolvers<T>()
  entry.pending = result.promise.finally(() => {
    entry.pending = null
    onFinish?.()
  })
  try { result.resolve(read()) } catch (error) { result.reject(error) }
  return entry.pending
}

export class NativeCatalogs {
  private readonly access: CatalogAccess
  readonly models = new Map<string, ModelEntry>()
  readonly actions = new Map<string, Map<string, ActionEntry>>()

  constructor(access: CatalogAccess) {
    this.access = access
  }

  invalidate(accountId: string) {
    this.models.delete(accountId)
    this.actions.delete(accountId)
  }

  async botOptions(accountId: string, refresh = false) {
    this.access.signal.throwIfAborted()
    let account = this.access.account(accountId)
    if (isSystemAccount(account)) account = await this.access.current(account)
    this.access.signal.throwIfAborted()
    if (account.status !== 'ready')
      return { models: [], reason: account.reason || '请先核实此账号的原生登录。' }
    const adapter = this.access.adapter(account.provider)
    if (!adapter.options) return { models: [], reason: '此版本的原生工具未提供模型选项。' }
    const key = catalogKey(account)
    let entry = this.models.get(accountId)
    if (entry?.key !== key) {
      entry = { key, options: null, pending: null }
      this.models.set(accountId, entry)
    }
    if (!refresh && entry.options) return { ...entry.options, cached: true }
    const load = adapter.options.bind(adapter)
    return loadOnce(entry, async () => {
      const options = await load({ account, signal: this.access.signal })
      if (this.access.signal.aborted) throw new Error('工作台已关闭。')
      const current = this.access.account(account.id)
      if (this.models.get(account.id) !== entry || catalogKey(current) !== entry.key)
        throw new Error('账号配置已变化，请重新读取原生选项。')
      if (account.provider === 'codex' && typeof options.defaultModel === 'string' &&
          options.models?.some(model => model.id === options.defaultModel) &&
          options.defaultModel !== current.model)
        this.access.saveDefault(account.id, options.defaultModel)
      entry.options = options
      return options
    })
  }

  async composerActions(p: ActorScope & {refresh?: boolean}) {
    this.access.signal.throwIfAborted()
    const binding = this.access.binding(p)
    if (isSystemAccount(binding)) await this.access.current(binding)
    this.access.signal.throwIfAborted()
    const scope = this.access.context(p)
    const adapter = this.access.adapter(scope.account.provider)
    if (!adapter.composerActions) {
      await this.access.verify(p)
      return { plan: Boolean(adapter.permissionModes?.includes('plan')), goal: false, autoReview: false, extensions: [], slashCommands: [] }
    }
    const accountId = scope.account.id
    let catalogs = this.actions.get(accountId)
    if (!catalogs) {
      catalogs = new Map()
      this.actions.set(accountId, catalogs)
    }
    const slot = JSON.stringify([p.chatId || null, p.draft?.id || null, p.botId, p.catalogProject ? scope.cwd : null])
    const key = actionCatalogKey(scope)
    let entry = catalogs.get(slot)
    if (entry?.key !== key) entry = { key, result: null, pending: null }
    catalogs.delete(slot)
    catalogs.set(slot, entry)
    if (p.refresh !== true && entry.result) return { ...entry.result, cached: true }
    const assertCurrent = () => {
      this.access.signal.throwIfAborted()
      if (catalogs !== this.actions.get(accountId) || catalogs.get(slot) !== entry ||
          actionCatalogKey(this.access.context(p)) !== key)
        throw new Error('账号或会话设置已变化，请重新读取原生命令。')
    }
    return loadOnce(entry, async () => {
      const verified = await this.access.verify(p)
      assertCurrent()
      if (!adapter.composerActions) throw new Error('此工具未提供原生命令。')
      const result = await adapter.composerActions(verified)
      assertCurrent()
      entry.result = result
      return result
    }, () => {
      // Keep recent chats and drafts reusable without retaining every visited scope.
      for (const [oldSlot, old] of catalogs) {
        if (catalogs.size <= 64) break
        if (!old.pending) catalogs.delete(oldSlot)
      }
    })
  }
}
