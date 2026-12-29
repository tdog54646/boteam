import { AntigravityConnections } from './antigravity-connections.mts'
import { ProviderUsage } from './provider-usage/service.mts'
import { prepareAccounts } from './account-startup.mts'
import { publishRelays, recoverRelays } from './group-relays.mts'
import { initCollaboration, stopCollaboration } from './collaboration.mts'
import { executeTurn, type LifecycleContext, type TurnServices } from './turns/execution.mts'
import { sendDraft, validateDraft } from './turns/drafts.mts'
import { TaskAwake } from './task-awake.mts'
import { TurnScheduler } from './turns/scheduler.mts'
import { TurnRequests } from './turns/requests.mts'
import { required } from './turns/message-input.mts'
import { enqueueMessages, prepareMessage } from './turns/submission.mts'
import { readTaskEvents } from '../shared/timeline-data.mts'
import { defaultGroupMode } from '../shared/initial-recipients.mts'
import type { ChatDraft, RunSettings, SubagentInfo, TaskEvent } from '../shared/renderer-models.mts'
import type { AgentAdapter, AgentApprove, AgentQuestion } from './adapters/types.mts'
import type {
  Actor, EnqueuedMessage, EnqueueOptions, ExternalOrigin, PendingApproval,
  QueuedTurn, RunningTurn, SlashInput, ThreadEdit, WindowContext, WorkspaceInit, WorkspaceOptions,
} from './workspace-types.mts'
import { errorCode } from './errors.mts'
import type { ActorScope, Submission, DraftSubmission, ChatCreation, ThreadGoalInput } from '../shared/chat-commands.mts'
import type { BotOperation, BotOperationResult, CommandArgs, CommandCall, ArgsFor } from '../shared/ipc.mts'
import type { BotRow, NativeThread, StoredAccount } from './rows.mts'
import { dispatchWorkspaceCommand, type WorkspaceCommand, type WorkspaceResult } from './workspace-commands.mts'
import { initSharedAutomation, stageSharedAutomation } from './bot-shared-automations.mts'
import { installShareSkills } from './bot-share-skills.mts'
import { avatarOf as initialBotAvatar } from '../shared/bot-avatar.mts'
import { BotAvatarGeneration } from './bot-avatar-generation.mts'
import { agentActor, composerTable, forkContextTable, goalTable } from './agent-sessions.mts'
import { agentsById } from '../shared/agent-catalog.mts'
import { chatPermission, surfacePermission } from '../shared/agent-preferences.mts'
import { readAgentSettings } from './agent-settings.mts'
import { randomUUID } from 'node:crypto'
import { ClaudeTerminalSync } from './claude-terminal-sync.mts'
import { mkdir, stat } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { Database, type ListingScope } from './database.mts'
import { ChatFollowupSuggestions } from './chat-followup-suggestions.mts'
import { WorkspacePanel } from './workspace-panel.mts'
import { workspaceSnapshot } from './workspace-snapshot.mts'
import { Channels } from './channels.mts'
import { BotPeers } from './bot-peers.mts'
import { BotComposioEvents } from './bot-composio-events.mts'
import { BotPeerGroups } from './bot-peer-groups.mts'
import { answerPeerQuestion } from './bot-peer-inbox.mts'
import { finishBotRecall, installBotRecall } from './bot-turn-recall.mts'
import { BotProfiles } from './bot-profiles.mts'
import { botOwnSkills } from './bot-own-skills.mts'
import { allowsTurnTool } from './plugins/turns.mts'
import { PluginHost } from './plugins/host.mts'
import { BotOwnTools } from './bot-own-tools.mts'
import { BotServices } from './bot-services.mts'
import { stageSharedServices } from './bot-shared-services.mts'
import { saveBotFiles } from './bot-files.mts'
import { botTemplate } from './bot-sharing.mts'
import { notifyTask } from './notifications.mts'
import { Schedules } from './schedules.mts'
import { NativeCatalogs, actionCatalogKey, catalogKey } from './native-catalogs.mts'
import { Accounts } from './accounts.mts'
import { ClaudeGatewayConnections } from './claude-gateway-connections.mts'
import { AccountSubscriptions } from './account-subscriptions.mts'
import { selectedAccount } from './provider-accounts.mts'
import { isClaudeGateway, isSystemAccount } from '../shared/auth-errors.mts'
import { redact } from './native.mts'
import { ComposerSettings, validateSelection } from './composer.mts'
import { AttachmentStore } from './attachments.mts'
import { protectedNativePaths } from './codex-permissions.mts'
import { commandName } from './adapters/native-slash.mts'
import { closeWorkspaceAcpSessions } from './adapters/acp-session-pool.mts'
import { ManagedWorkers } from './workers/runner.mts'
import { GroupReviews } from './group-reviews.mts'
import { UsageLimitRuns } from './usage-limit-runs.mts'
import { BotDelegations } from './bot-delegations.mts'
import { deliverItemCommentReply } from './bot-item-turns.mts'
import { initDeliveryRanges } from './delivery-ranges.mts'
import { initMemberWorktrees, memberWorktree, resolveMemberWorktree } from './member-worktrees.mts'
import { groupRunDirectory, leaseGroupCheckout } from './group-working-directory.mts'
import { forkConversation } from './chat-fork.mts'
import { requireSettledBotDelegations } from './chat-management.mts'
import { recordTaskEvent } from './task-events.mts'
import { agentSummary, saveAgentEntries } from './subagents.mts'
import { readAntigravityChildren, type ChildDispatch } from './adapters/antigravity-subagents.mts'
import { agentActivity } from './adapters/chat-activity.mts'
import { draftProjectCwd, chatProjectCwd, configureNewChatProject, inheritProject } from './projects.mts'

const active = "('queued','running','approval')"
type DispatchRow = Pick<ChildDispatch, 'agentId' | 'prompt'> & {
  taskId: string; taskStatus: string; accountId: string; events: string; threadId: string; home: string | null
}
const stamp = () => new Date().toISOString()
function draftActionSettings(input: RunSettings, bot: Actor, adapter: AgentAdapter, defaultPermission: string) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('草稿会话设置无效。')
  const model = input.model ?? bot.model, effort = input.effort ?? bot.effort
  if (typeof model !== 'string' || model.length > 500 || typeof effort !== 'string' || effort.length > 120)
    throw new Error('请选择原生工具列出的模型和思考强度。')
  const permission = input.permission ?? defaultPermission
  if (!(adapter.permissionModes || ['default']).includes(permission))
    throw new Error('此原生工具不支持所选权限模式。')
  if (input.planMode !== undefined && typeof input.planMode !== 'boolean') throw new Error('计划模式设置无效。')
  return { model, effort, permission, planMode: permission === 'plan' || input.planMode === true }
}
function slashName(name: unknown) {
  if (typeof name !== 'string' || name.length > 200 || !commandName.test(name))
    throw new Error('快捷命令名称无效。')
  return name
}
function directory(value: unknown) {
  if (!value) return ''
  if (typeof value !== 'string' || !isAbsolute(value) || value.includes('\0'))
    throw new Error('请选择有效的绝对工作目录。')
  return value
}

async function desktopOnly(): Promise<never> {
  throw new Error('该操作需要桌面应用支持。')
}

export class Workspace {
  readonly root: string
  readonly db: Database
  readonly notify: NonNullable<WorkspaceOptions['notify']>
  readonly notifyChats: NonNullable<WorkspaceOptions['notifyChats']>
  readonly notifySection: NonNullable<WorkspaceOptions['notifySection']>
  readonly showNotification: WorkspaceOptions['showNotification']
  readonly isChatVisible: WorkspaceOptions['isChatVisible']
  readonly closeWindowChatTerminals: WorkspaceOptions['closeWindowChatTerminals']
  readonly hasWindowChatTerminal: WorkspaceOptions['hasWindowChatTerminal']
  readonly pickDirectory: WorkspaceOptions['pickDirectory']
  readonly openProjectDirectory: WorkspaceOptions['openProjectDirectory']
  readonly revealProjectDirectory?: WorkspaceOptions['revealProjectDirectory']
  readonly pickFiles: WorkspaceOptions['pickFiles']
  readonly makeThumbnail: WorkspaceOptions['makeThumbnail']
  readonly openAntigravityInstall: WorkspaceOptions['openAntigravityInstall']
  readonly installAntigravityCli: WorkspaceOptions['installAntigravityCli']
  readonly claudeGateways: ClaudeGatewayConnections
  readonly agyConnections: AntigravityConnections
  readonly adapters: WorkspaceOptions['adapters']
  readonly panel: WorkspacePanel
  readonly accounts: Accounts
  readonly composer: ComposerSettings
  readonly followupSuggestions: ChatFollowupSuggestions
  readonly attachments: AttachmentStore
  readonly lifetime: AbortController
  readonly providerUsage: ProviderUsage
  readonly subscriptions: AccountSubscriptions
  readonly pendingAccounts: Set<Promise<unknown>>
  private readonly catalogs: NativeCatalogs
  get modelCatalogs() { return this.catalogs.models }
  get actionCatalogs() { return this.catalogs.actions }
  readonly bindingRevisions: Map<string, number>
  readonly threadEdits: Map<string, ThreadEdit>
  private readonly runTurn: (task: QueuedTurn) => Promise<void>
  readonly taskAwake?: TaskAwake
  private readonly scheduler: TurnScheduler
  private readonly requests: TurnRequests
  get lanes() { return this.scheduler.lanes }
  get running() { return this.scheduler.running }
  get queued() { return this.scheduler.queued }
  get taskRuns() { return this.scheduler.taskRuns }
  get nativeTurns() { return this.scheduler.nativeTurns }
  readonly subagentReads: Map<string, Promise<void>>
  closed: boolean
  readonly botDelegations: BotDelegations
  readonly schedules: Schedules
  readonly channels: Channels
  readonly avatarGeneration: BotAvatarGeneration
  readonly peers: BotPeers
  readonly botProfiles: BotProfiles
  readonly peerGroups: BotPeerGroups
  readonly plugins: PluginHost
  readonly botOwnTools: BotOwnTools
  readonly botServices: BotServices
  readonly composioEvents: BotComposioEvents
  readonly workers: ManagedWorkers
  readonly reviews: GroupReviews
  readonly usageLimits: UsageLimitRuns
  readonly claudeTerminalSync: ClaudeTerminalSync
  closing?: Promise<void>

  private starting?: Promise<void>
  get startup() { return this.starting }

  constructor(options: WorkspaceInit) {
    this.root = options.root
    this.db = new Database(this.root)
    this.notify = (...args) => this.db.afterCommit(() => {
      if (!args[0]) this.plugins?.runtime.sync()
      options.notify?.(...args)
    })
    // Older hosts expect only reply objects, or no arguments for a full read.
    this.notifySection = section => this.db.afterCommit(() => {
      this.plugins?.runtime.sync()
      if (options.notifySection) options.notifySection(section)
      else options.notify?.()
    })
    this.notifyChats = ids => this.db.afterCommit(() => {
      this.plugins?.runtime.sync()
      if (options.notifyChats) options.notifyChats(ids)
      else options.notify?.()
    })
    this.showNotification = options.showNotification
    this.isChatVisible = options.isChatVisible
    this.closeWindowChatTerminals = options.closeWindowChatTerminals
    this.hasWindowChatTerminal = options.hasWindowChatTerminal
    this.pickDirectory = options.pickDirectory ?? desktopOnly
    this.openProjectDirectory = options.openProjectDirectory ?? desktopOnly
    this.revealProjectDirectory = options.revealProjectDirectory
    this.pickFiles = options.pickFiles ?? desktopOnly
    this.makeThumbnail = options.makeThumbnail
    this.openAntigravityInstall = options.openAntigravityInstall ?? desktopOnly
    this.installAntigravityCli = options.installAntigravityCli ?? desktopOnly
    this.claudeGateways = new ClaudeGatewayConnections(this, options)
    this.agyConnections = new AntigravityConnections(this.db,options.safeStorage)
    this.adapters = {...options.adapters,
      ...(options.adapters.claude && {claude:this.claudeGateways.adapt(options.adapters.claude)}),
      ...(options.adapters.antigravity && {antigravity:this.agyConnections.adapt(options.adapters.antigravity)}),
    }
    this.panel = new WorkspacePanel(this)
    this.accounts = new Accounts(this, {
      root: this.root, adapters: this.adapters, discoverySources: options.discoverySources,
      locate: options.locate ?? desktopOnly, openUrl: options.openUrl ?? desktopOnly,
    })
    this.composer = new ComposerSettings(this)
    this.followupSuggestions = new ChatFollowupSuggestions(this)
    this.attachments = new AttachmentStore(this.root, this.db)
    this.lifetime = new AbortController()
    this.providerUsage = new ProviderUsage(this,options)
    this.subscriptions = new AccountSubscriptions(this)
    this.pendingAccounts = new Set()
    this.catalogs = new NativeCatalogs({
      signal: this.lifetime.signal,
      account: id => this.db.account(id),
      binding: input => this.db.account(this.scopeActor(input).accountId),
      current: account => this.accounts.current(account),
      adapter: provider => this.accounts.adapter(provider),
      context: input => this.nativeContext(input),
      verify: input => this.nativeScope(input),
      saveDefault: (id, model) => {
        this.db.run("UPDATE accounts SET info=json_set(info,'$.model',?) WHERE id=?", model, id)
        this.notify()
      },
    })
    this.bindingRevisions = new Map()
    this.threadEdits = new Map()
    initMemberWorktrees(this.db)
    this.subagentReads = new Map()
    this.closed = false
    initCollaboration(this.db)
    this.botDelegations = new BotDelegations(this)
    this.schedules = new Schedules(this)
    initSharedAutomation(this.db)
    this.channels = new Channels(this, { safeStorage: options.safeStorage, connectors: options.channelConnectors })
    this.avatarGeneration = new BotAvatarGeneration(this)
    this.peers = new BotPeers(this)
    this.botProfiles = new BotProfiles(this)
    installBotRecall(this.db)
    this.peerGroups = new BotPeerGroups(this)
    this.botOwnTools = new BotOwnTools(this.db)
    this.botServices = new BotServices(this,options)
    this.plugins = new PluginHost({
      db: this.db, profiles: this.botProfiles, tools: this.botOwnTools, lifetime: this.lifetime.signal,
      bindingRevision: id => this.bindingRevisions.get(id) ?? 0,
      safeStorage:options.safeStorage,serviceRequest:options.serviceRequest,
      supportsTurnTool: (provider,scope) => {
        const bot=this.bot(scope.botId)
        return this.adapters[provider]?.pluginTools===true && !isClaudeGateway(this.db.account(bot.accountId)) &&
          allowsTurnTool(this.composer.read(scope.chatId,bot))
      },
      notify: () => this.notifySection('plugins'), safeMode: !!options.pluginSafeMode,
    })
    this.composioEvents = new BotComposioEvents(this)
    this.reviews = new GroupReviews(this)
    this.workers = new ManagedWorkers(this)
    initDeliveryRanges(this.db)
    this.usageLimits = new UsageLimitRuns(this)
    this.scheduler = new TurnScheduler({
      db: this.db, usageLimits: this.usageLimits, notify: () => this.notify(),
      execute: task => this.execute(task),
      stopReview: id => this.reviews.stop(id),
      stopDelegation: id => this.botDelegations.stop(id),
    })
    if (options.power) this.taskAwake = new TaskAwake(this.db, options.power, () => this.notifySection('taskAwake'))
    this.requests = new TurnRequests({
      db: this.db, running: this.running, lifetime: this.lifetime.signal,
      event: (id, text) => this.event(id, text),
      notifyApproval: id => notifyTask(this, id, 'approval'),
      notifyQuestion: id => notifyTask(this, id, 'question'),
      notify: chatId => {
        this.taskAwake?.refresh()
        this.notifyChats([chatId])
      },
    })
    this.runTurn = this.createTurnRunner()
    this.claudeTerminalSync = new ClaudeTerminalSync(this)
    const discovery = prepareAccounts(this.db, options, this.lifetime.signal)
    if (discovery) {
      this.starting = discovery.then(() => {
        if (this.closed) return
        this.startServices()
        this.starting = undefined
        this.notify()
      })
    } else this.startServices()
  }

  // Constructors prepare local tables and read models. Anything that can
  // enqueue work, launch tools or receive external traffic starts here.
  private startServices() {
    this.schedules.arm()
    this.peers.startConfigured()
    this.botProfiles.maintenance.start()
    queueMicrotask(() => this.peerGroups.wake())
    this.botServices.start()
    this.composioEvents.start()
    this.claudeTerminalSync.recover()
    this.workers.recover()
    this.reviews.recover()
    this.botDelegations.recover()
    recoverRelays(this)
    this.usageLimits.refresh()
    this.channels.startConfigured()
  }
  private createTurnRunner() {
    const {db, root, accounts, reviews, botDelegations, composer, attachments, botProfiles} = this
    const lifetime = this.lifetime.signal
    const notify = (reply?: Parameters<typeof this.notify>[0], chatId?: string) =>
      !reply && chatId ? this.notifyChats([chatId]) : this.notify(reply)
    const event = (id: string, text: string, extra?: TaskEvent) => this.event(id, text, extra)
    const lifecycle: LifecycleContext = {
      db, lifetime, accounts, reviews, botDelegations, workers:this.workers, notify,
      running: this.running, usageLimits: this.usageLimits, composioEvents: this.composioEvents,
      answerPeer: (incoming, task, signal) => answerPeerQuestion(this, incoming, task, signal),
      notifyTask: (id, status) => {
        db.afterCommit(()=>this.plugins.runtime.finished(id,status))
        notifyTask(this, id, status)
      },
    }
    const services: TurnServices = {
      session: {
        db, root, reviews, botDelegations, composer, workers:this,
        botHome: id => botProfiles.home(id),
        ensureChatDirectory: (chatId, bot) => this.ensureChatDirectory(chatId, bot),
        groupDirectory: input => groupRunDirectory(this, input),
        leaseCheckout: (path, signal) => leaseGroupCheckout(this, path, signal),
        verifyWorktree: input => resolveMemberWorktree(this, input),
        claimNativeTurn: (chatId, botId, signal) => this.claimNativeTurn(chatId, botId, signal),
      },
      native: {
        db, root, lifetime, accounts, reviews, botDelegations, event, requests: this.requests, workers:this,
        notify: chatId => this.notifyChats([chatId]),
        taskAwake: this.taskAwake,
        pluginTurns:this.plugins.turns, currentBotAccount: id => this.chatBot(id).accountId,
        attachmentDirectory: attachments.dir,
        protections: (account, permission) => this.protections(account, permission),
      },
      bots: {
        db, lifetime, event, notify, botProfiles, composer, attachments,
        botOwnTools: this.botOwnTools, botServices: this.botServices,
        botAccount: id => this.bot(id).accountId,
        supportsPeerQuestions: provider => Boolean(this.adapters[provider]?.answerPeerQuestion),
        finishRecall: (id, thread, turn, completed) => finishBotRecall(botProfiles, id, thread, turn, completed),
        accountOperation: pending => this.accountOperation(pending),
      },
      replies: {
        db, lifetime, event, notify, composer,
        associateThread: (...args) => this.associateThread(...args),
        publishRelays: (task,seq,segments) => publishRelays(this,task,seq,segments),
        deliverItemReply: id => deliverItemCommentReply(this, id),
      },
    }
    return (task: QueuedTurn) => executeTurn(lifecycle, services, task)
  }
  agentPermission(provider: string, settings = readAgentSettings(this.db)) {
    return chatPermission(provider, settings, this.adapters[provider])
  }
  snapshot(scope?: ListingScope) {
    return workspaceSnapshot(this,scope)
  }
  invalidateCatalogs(accountId: string) {
    this.plugins.invalidateAccount(accountId)
    this.followupSuggestions.forgetAccount(accountId)
    this.catalogs.invalidate(accountId)
    this.db.run('DELETE FROM quota_usage WHERE accountId=?', accountId)
    this.bindingRevisions.set(accountId, (this.bindingRevisions.get(accountId) || 0) + 1)
  }
  hasBotTerminal(accountId: string,botId: string | null = null) {
    const chats = this.db.all<{ chatId: string }>(`SELECT m.chatId FROM agent_terminal_chats t JOIN members m ON t.chatId=m.chatId
      JOIN bots b ON b.id=m.botId WHERE b.accountId=? AND (? IS NULL OR b.id=?)`,accountId,botId,botId)
    return [...this.threadEdits.values()].some(edit => edit.terminalChatId && edit.accountId===accountId && (!botId || edit.botId===botId)) ||
      chats.some(({chatId}) => this.panel.terminals.hasLiveChat(chatId) || this.hasWindowChatTerminal?.(chatId))
  }
  busyAccount(id: string) {
    return (
      this.hasBotTerminal(id) ||
      [...this.accounts.terminals].some(terminal => terminal.accountId === id) ||
      [...this.threadEdits.values()].some(edit => edit.accountId === id) ||
      [...this.running.values()].some((state) => state.accountId === id) ||
      Boolean(this.db.get(`SELECT 1 FROM tasks WHERE accountId=? AND status IN ${active}`, id))
    )
  }
  bot(id: string | null | undefined, allowArchived = false) {
    if (!id) throw new Error('此 Bot 已移除。')
    const bot = this.db.get<BotRow>('SELECT * FROM bots WHERE id=?', id)
    if (!bot || (bot.archived && !allowArchived)) throw new Error('此 Bot 已移除。')
    return bot
  }
  chatBot(id: string, settings = readAgentSettings(this.db)) {
    const bot = this.bot(id)
    if (this.botProfiles.isPaused(id)) throw new Error('此 Bot 已暂停。')
    const {provider} = this.db.account(bot.accountId)
    if (settings.agents[provider]?.enabled === false) throw new Error('请先在设置中启用该智能体。')
    if (agentsById[provider]?.chat === false) throw new Error('此智能体仅支持 CLI 终端。')
    return bot
  }
  members(ids: string[]): [BotRow, ...BotRow[]] {
    if (!Array.isArray(ids) || !ids.length || ids.length > 100) throw new Error('请选择成员。')
    const [first, ...rest] = new Set(ids)
    if (first === undefined) throw new Error('请选择成员。')
    return [this.bot(first), ...rest.map(id => this.bot(id))]
  }
  scopeActor({chatId, draft, botId}: ActorScope, allowArchived = false) {
    if (chatId && draft) throw new Error('请选择草稿或已有会话。')
    if (draft) validateDraft(draft)
    const provider = chatId ? this.db.get<{ provider: string }>('SELECT provider FROM agent_sessions WHERE chatId=?',chatId)?.provider
      : draft?.kind === 'agent' ? draft.provider
      : !draft && typeof botId === 'string' && botId.startsWith('agent:') ? botId.slice(6) : null
    if (provider != null) return agentActor(this.db, provider, botId, draft?.accountId,chatId)
    return this.bot(botId, allowArchived)
  }
  conversationActors(chatId: string) {
    const ordinary = this.db.get<{ provider: string }>('SELECT provider FROM agent_sessions WHERE chatId=?', chatId)
    return ordinary ? [agentActor(this.db,ordinary.provider,null,null,chatId)] : this.db.all<BotRow>(
      'SELECT b.* FROM members m JOIN bots b ON b.id=m.botId WHERE m.chatId=? ORDER BY m.rowid', chatId)
  }
  async accountOperation<T>(result: T | Promise<T>) {
    const operation = Promise.resolve(result)
    this.pendingAccounts.add(operation)
    try {
      return await operation
    } finally {
      this.pendingAccounts.delete(operation)
    }
  }
  chatDirectory(chatId: string | null | undefined, bot: Actor, draft?: ChatDraft): string {
    if (draft) {
      validateDraft(draft)
      if (chatId || (bot.ordinary ? draft.kind !== 'agent' || draft.provider !== bot.provider
        : !Array.isArray(draft.members) || !draft.members.includes(bot.id)))
        throw new Error('该 Bot 不属于当前草稿。')
      if (draft.sideBotId) return this.botProfiles.home(bot.id)
    }
    const thread = !chatId ? undefined : this.db.get<{ cwd: string }>('SELECT cwd FROM threads WHERE chatId=? AND botId=?', chatId, bot.id)
    const fork = !chatId ? undefined : this.db.get<{ cwd: string }>(`SELECT cwd FROM ${forkContextTable(bot)} WHERE chatId=? AND botId=?`, chatId, bot.id)
    const tree = !chatId ? undefined : memberWorktree(this.db, chatId, bot.id)
    return thread?.cwd || (tree?.gitDir && tree.cwd) || fork?.cwd || (chatId && !bot.ordinary && this.botProfiles.ownedDirectory(chatId, bot.id)) || (draft ? draftProjectCwd(this.db, draft) : chatProjectCwd(this.db,chatId)) || bot.cwd ||
      this.db.get<{ cwd: string }>("SELECT cwd FROM account_details WHERE id=?", bot.accountId)?.cwd ||
      join(this.root, 'workspaces', chatId || draft?.id || '.catalog')
  }
  chatDirectories(chatId: string) {
    if (typeof chatId !== 'string' || !this.db.get('SELECT 1 FROM chats WHERE id=?', chatId))
      throw new Error('会话已不存在。')
    const directories = new Map<string, {botId:string; names:string[]; directory:string}>()
    const standalone = this.db.get<{ localProvider: string | null }>('SELECT localProvider FROM agent_terminal_chats WHERE chatId=?',chatId)?.localProvider
    if (standalone) return [{botId:null,names:[agentsById[standalone]?.label || standalone],directory:chatProjectCwd(this.db,chatId) || join(this.root,'workspaces',chatId)}]
    const members = this.conversationActors(chatId)
    for (const bot of members) {
      const cwd = this.chatDirectory(chatId, bot)
      if (typeof cwd !== 'string' || !isAbsolute(cwd) || cwd.includes('\0')) continue
      const directory = resolve(cwd)
      if (!directories.has(directory)) directories.set(directory, { botId: bot.id, names: [], directory })
      directories.get(directory)!.names.push(bot.name)
    }
    return [...directories.values()]
  }
  async ensureChatDirectory(chatId: string | null, bot: Actor, draft?: ChatDraft) {
    if (!bot.ordinary && chatId) this.botProfiles.ownedDirectory(chatId,bot.id)
    return this.ensureDirectory(this.chatDirectory(chatId, bot, draft), bot)
  }
  async ensureDirectory(cwd: string, bot: Actor) {
    const existing = await stat(cwd).catch(error => {
      if (errorCode(error) !== 'ENOENT') throw error
      return null
    })
    if (existing?.isDirectory()) return cwd
    // Only lazy-create a managed directory that has never hosted a bound
    // thread. A fork can share that directory with its source.
    if (!existing && dirname(cwd) === join(this.root, 'workspaces') && bot.cwd !== cwd &&
        !this.db.get('SELECT 1 FROM threads WHERE cwd=? LIMIT 1', cwd) &&
        !this.db.get("SELECT 1 FROM account_details WHERE id=? AND cwd=?", bot.accountId, cwd)) {
      await mkdir(cwd, { recursive: true, mode: 0o700 })
      return cwd
    }
    throw new Error('原生工作目录已不存在，请恢复目录或新建会话。')
  }
  nativeContext({ chatId, botId, draft, settings: draftSettings, catalogProject, catalogBotHome }: ActorScope) {
    const bot = chatId ? this.composer.member(chatId, botId) : this.scopeActor({botId,draft})
    botId = bot.id
    const account = this.db.account(bot.accountId)
    if (this.accounts.updating.has(account.id) || account.status !== 'ready')
      throw new Error(account.reason || '请先完成绑定账号的原生登录。')
    let thread = !chatId ? undefined : this.db.get<NativeThread>(
      'SELECT threadId,cwd,accountId FROM threads WHERE chatId=? AND botId=?', chatId, botId)
    if (thread && thread.accountId !== account.id) {
      if (!bot.ordinary) throw new Error('原生会话与绑定账号不符。')
      thread = undefined
    }
    if (catalogProject && (chatId || draft || !catalogProject.projectId))
      throw new Error('项目目录只能用于未绑定会话的设置查询。')
    if (catalogBotHome && (chatId || draft || catalogProject || bot.ordinary)) throw new Error('请选择独立 Bot 的工作区。')
    const cwd = catalogBotHome ? this.botProfiles.home(botId)
      : catalogProject ? draftProjectCwd(this.db, catalogProject) : this.chatDirectory(chatId, bot, draft)
    if (!cwd) throw new Error('请选择有效的工作目录。')
    const settings: Partial<ReturnType<ComposerSettings['read']>> = chatId ? this.composer.read(chatId, bot) : draft
      ? draftActionSettings(draftSettings === undefined ? {} : draftSettings, bot, this.accounts.adapter(account.provider), this.composer.defaultPermission(bot, draft.projectId)) : {}
    return {
      account, bot: { ...bot, ...settings }, chatId: chatId || draft?.id, cwd, threadId: thread?.threadId || null,
      permission: settings.permission || 'default', signal: this.lifetime.signal,
    }
  }
  async nativeScope(p: ActorScope) {
    const binding = this.db.account(this.scopeActor(p).accountId)
    if (isSystemAccount(binding)) await this.accounts.current(binding)
    const scope = this.nativeContext(p)
    await this.ensureDirectory(scope.cwd, scope.bot)
    if (!scope.bot.ordinary && (p.catalogBotHome || p.chatId && this.botProfiles.workspaceKind(p.chatId,scope.bot.id) === 'private'))
      await botOwnSkills(this.botProfiles.home(scope.bot.id))
    if (p.draft && p.settings && (Object.hasOwn(p.settings, 'model') || Object.hasOwn(p.settings, 'effort')) &&
        (scope.bot.model || scope.bot.effort)) {
      validateSelection(await this.botOptions(scope.account.id), scope.bot.model, scope.bot.effort)
    }
    this.lifetime.signal.throwIfAborted()
    return { ...scope, ...this.protections(scope.account, scope.permission) }
  }
  protections(account: StoredAccount, permission: string) {
    if (account.provider !== 'codex' || !['full','native'].includes(permission)) return {}
    return { protectedPaths: protectedNativePaths(this.root, this.db.accounts()) }
  }
  composerActions(p: CommandArgs<'composerActions'>) {
    return this.catalogs.composerActions(p)
  }
  async slashInfo(p: CommandArgs<'slashInfo'>) {
    const name = slashName(p.name)
    const accountId = this.scopeActor(p).accountId
    if (!accountId) throw new Error('账号已移除。')
    const revision = this.bindingRevisions.get(accountId)
    const scope = await this.nativeScope(p)
    const adapter = this.accounts.adapter(scope.account.provider)
    if (!adapter.slashInfo) throw new Error('此工具未提供该命令的状态面板。')
    const result = await adapter.slashInfo(scope, { name })
    if (revision !== this.bindingRevisions.get(accountId) || actionCatalogKey(scope) !== actionCatalogKey(this.nativeContext(p)))
      throw new Error('账号或工作目录已变化，请重新读取状态。')
    return { title: required(result.title, 200),
      lines: result.lines.slice(0, 300).map(line => redact(String(line)).slice(0, 1000)) }
  }
  async forkChat({ chatId, botId, throughMessageId }: CommandArgs<'forkChat'>) {
    if (botId === undefined) return forkConversation(this, chatId, { throughMessageId })
    if (throughMessageId !== undefined) throw new Error('按回复创建聊天分支时无需指定成员。')
    const bot = this.composer.member(chatId, botId)
    requireSettledBotDelegations(this,[chatId])
    const key = chatId + '/' + botId
    if (this.threadEdits.has(key) || this.lanes.has(key))
      throw new Error('此成员的原生会话正在处理任务，请稍后创建分支。')
    this.threadEdits.set(key, { chatId, botId, accountId: bot.accountId })
    try {
      const scope = await this.nativeScope({ chatId, botId })
      if (!scope.threadId) throw new Error('先与这个成员完成一次对话，再从原生会话创建分支。')
      const adapter = this.accounts.adapter(scope.account.provider)
      if (!adapter.forkChat) throw new Error('此原生工具未提供可用的聊天分支。')
      const id = randomUUID()
      const result = await adapter.forkChat(scope, { destinationChatId: id })
      try {
        this.lifetime.signal.throwIfAborted()
        if (result.threadId === scope.threadId) throw new Error('原生工具未返回独立的分支线程。')
        this.db.transaction(() => {
          this.db.run('INSERT INTO chats VALUES(?,?,?,?)', id, bot.ordinary ? 'agent' : 'direct', bot.name + ' · 分支', stamp())
          this.addMembers(id, [bot], chatId)
          this.associateThread(id, botId, scope.account.id, result.threadId, scope.cwd)
          this.db.run('INSERT INTO chat_forks VALUES(?,?)', id, chatId)
          inheritProject(this.db, chatId, id, scope.cwd)
          this.db.retainNativeAttachments(chatId, id, botId)
          this.db.run(`INSERT INTO ${composerTable(bot)}(chatId,botId,model,effort,permission,planMode)
            SELECT ?,botId,model,effort,permission,planMode FROM ${composerTable(bot)} WHERE chatId=? AND botId=?`,
            id, chatId, botId)
        })
      } catch (error) {
        await result.discard?.()
        throw error
      }
      this.notify()
      return id
    } finally {
      this.threadEdits.delete(key)
    }
  }
  async sendSlash(p: Submission) {
    const command = await this.prepareSlash(p)
    return this.send({ ...p, text: command.text, nativeActions: command.nativeActions }, undefined, command.slash)
  }
  async prepareSlash(p: Submission | DraftSubmission, draft?: ChatDraft) {
    if (p.annotations?.length) throw new Error('请先发送或移除注释，再执行快捷命令。')
    if (p.replyToMessageId != null) throw new Error('原生命令不能携带群消息引用。')
    const { slash, chatId } = p
    const recipients = p.recipients ?? (draft?.kind === 'agent' || (chatId && this.db.get('SELECT 1 FROM agent_sessions WHERE chatId=?',chatId))
      ? [this.scopeActor({chatId,draft}).id] : null)
    const name = slashName(slash?.name)
    if (!slash || (!chatId && !draft) || !Array.isArray(recipients) || recipients.length !== 1 || recipients[0] !== slash.botId)
      throw new Error('快捷命令每次只能发送给所选成员。')
    if (typeof slash.arguments !== 'string' || slash.arguments.length > 200_000 ||
        (p.nativeActions && Object.keys(p.nativeActions).length))
      throw new Error('快捷命令参数无效，请单独发送所选命令。')
    const args = redact(slash.arguments.trim())
    const catalog = await this.composerActions({ chatId, botId: slash.botId, draft,
      settings: draft && 'settings' in p ? p.settings?.[slash.botId] : undefined, refresh: true })
    this.lifetime.signal.throwIfAborted()
    const command = catalog.slashCommands?.find(item => item.name === name)
    if (!command || !['prompt', 'compact', 'review', 'extension'].includes(command.action))
      throw new Error('当前成员的原生工具未提供可发送的此项命令，请重新选择。')
    if (draft && command.action === 'compact') throw new Error('先在此会话中发送一条消息，再压缩上下文。')
    if (command.action === 'compact' && (args || p.attachmentIds?.length))
      throw new Error('此压缩命令不接受参数或附件。')
    if (command.action === 'review' && p.attachmentIds?.length)
      throw new Error('原生代码审查仅接受工作区改动或审查说明，请先移除附件。')
    if (command.action === 'extension' && !command.extensionId) throw new Error('原生扩展选择无效。')
    const nativeActions = command.action === 'extension' && command.extensionId
      ? { [slash.botId]: { extensionIds: [command.extensionId], labels: [command.title || '/' + name] } }
      : {}
    return { text: '/' + name + (args ? ' ' + args : ''), nativeActions, slash: { name, args, action: command.action } }
  }
  async threadGoal({ chatId, botId, action, objective, status = 'active', replyToMessageId }: ThreadGoalInput) {
    if (replyToMessageId != null) throw new Error('原生目标不能携带群消息引用。')
    const bot = this.composer.member(chatId, botId)
    botId = bot.id
    const account = this.db.account(bot.accountId)
    const adapter = this.accounts.adapter(account.provider)
    if (!adapter.threadGoal) throw new Error('此原生工具未提供会话目标。')
    if (!['get', 'set', 'clear'].includes(action) || !['active', 'paused'].includes(status))
      throw new Error('目标操作无效。')
    if (action === 'set') objective = required(objective, 12000)
    const key = chatId + '/' + botId
    const currentThread = this.db.get<{ threadId: string }>('SELECT threadId FROM threads WHERE chatId=? AND botId=?', chatId, botId)
    const pending = this.db.get<{ objective: string }>(`SELECT objective FROM ${goalTable(bot)} WHERE chatId=? AND botId=?`, chatId, botId)
    const forgetPending = () => {
      if (pending) this.db.run(`DELETE FROM ${goalTable(bot)} WHERE chatId=? AND botId=?`, chatId, botId)
    }
    if (pending && action === 'get')
      return { threadId: currentThread?.threadId ?? null, goal: { ...pending, status: 'paused' } }
    if (action === 'get' && !currentThread) return { threadId: null, goal: null }
    const edit = { accountId: account.id, botId, chatId }
    if (action !== 'get') {
      requireSettledBotDelegations(this,[chatId])
      if (this.threadEdits.has(key)) throw new Error('正在更新此成员的原生会话，请稍后重试。')
      this.threadEdits.set(key, edit)
    }
    try {
      if (action !== 'get') {
        const tasks = this.db.all<{id:string; goal:string | null}>(`SELECT id, json_extract(runSettings,'$.goalObjective') AS goal FROM tasks
          WHERE chatId=? AND botId=? AND status IN ${active}`, chatId, botId)
        if (pending && action === 'clear' && !tasks.some(task => task.goal)) {
          forgetPending()
          this.notify()
          return { threadId: currentThread?.threadId ?? null, goal: null }
        }
        if (tasks.some(task => !task.goal)) throw new Error('请先停止此成员的聊天任务或等待任务结束再更改目标。')
        for (const task of tasks) this.cancel(task.id)
        // A stopped process may still be pausing its native goal. Serialize its
        // cleanup with the next edit, even if the UI already shows interrupted.
        await this.lanes.get(key)
        this.lifetime.signal.throwIfAborted()
      }
      if (action === 'set' && status === 'active') {
        this.threadEdits.delete(key)
        const messageId = this.send({ chatId, recipients: [botId], text: '目标 · ' + objective }, objective)
        return { messageId, queued: true, threadId: currentThread?.threadId ?? null, goal: { objective, status } }
      }
      const scope = await this.nativeScope({ chatId, botId })
      if (action === 'clear' && !scope.threadId) {
        forgetPending()
        return { threadId: null, goal: null }
      }
      const associate = (id: string) => this.associateThread(chatId, botId, account.id, id, scope.cwd)
      const result = await adapter.threadGoal({ ...scope, action, objective, status, onSession: associate })
      if (action !== 'get' && result.threadId) associate(result.threadId)
      if (action !== 'get') forgetPending()
      this.notify()
      return result
    } finally {
      if (this.threadEdits.get(key) === edit) this.threadEdits.delete(key)
    }
  }
  associateThread(chatId: string, botId: string, accountId: string, id: string, cwd: string) {
    if (typeof id !== 'string' || !id || id.length > 512) throw new Error('原生会话关联无效。')
    const existing = this.db.get<{ threadId: string; accountId: string }>('SELECT threadId,accountId FROM threads WHERE chatId=? AND botId=?', chatId, botId)
    if (existing && (existing.threadId !== id || existing.accountId !== accountId))
      throw new Error('原生会话关联不符。')
    if (!existing) this.db.run('INSERT INTO threads VALUES(?,?,?,?,?)', chatId, botId, accountId, id, cwd)
  }
  async warmModelCatalogs() {
    if (this.starting) await this.starting
    if (this.closed) return
    const accounts = this.db.all<{ id: string }>("SELECT id FROM account_details WHERE status='ready' ORDER BY rowid")
    // Warm one account at a time. The active chat can request its account immediately.
    for (const { id } of accounts) {
      if (this.closed) return
      try { await this.botOptions(id) } catch { /* A foreground read can retry a failed startup probe. */ }
    }
  }
  botOptions(accountId: string, refresh = false) {
    return this.catalogs.botOptions(accountId, refresh)
  }
  async saveBot(p: CommandArgs<'createBot'> | CommandArgs<'editBot'>, editing: boolean, onCreated?: (id:string) => void) {
    const prev = editing ? this.bot('id' in p ? p.id : null) : null
    const template = !editing && p.template !== undefined ? botTemplate(p.template) : null
    const accountId = p.provider !== undefined ? await this.botProfiles.accountFor(p.provider) : p.accountId ?? prev?.accountId
    const account = this.db.account(accountId ?? null)
    const changed = prev && accountId !== prev.accountId
    if ((!prev || changed) && (agentsById[account.provider]?.chat === false ||
        readAgentSettings(this.db).agents[account.provider]?.enabled === false))
      throw new Error('请选择已启用且支持聊天的智能体。')
    const name = required(p.name ?? prev?.name)
    const id = prev?.id ?? randomUUID()
    const cwd = directory(p.cwd ?? prev?.cwd ?? account.cwd)
    const model = p.model ?? (changed ? '' : prev?.model) ?? ''
    const effort = p.effort ?? (changed ? '' : prev?.effort) ?? ''
    if (typeof model !== 'string' || typeof effort !== 'string')
      throw new Error('请选择原生工具列出的模型和思考强度。')
    if ((model || effort) && (!prev || changed || model !== prev.model || effort !== prev.effort)) {
      const catalog = await this.botOptions(account.id)
      validateSelection(catalog, model, effort)
    }
    if (prev && this.bot(id).accountId !== prev.accountId) throw new Error('Bot 智能体已在其他窗口更改，请重试。')
    this.db.account(account.id)
    this.db.transaction(() => {
      if (prev) {
        if (changed && this.hasBotTerminal(prev.accountId,id)) throw new Error('请先停止该 Bot 的终端，再更换连接。')
        if (changed) this.botProfiles.replaceBinding(id,account.id)
        this.db.run('UPDATE bots SET accountId=?,name=?,cwd=?,model=?,effort=? WHERE id=?',account.id,name,cwd,model,effort,id)
        this.db.run('UPDATE chats SET name=? WHERE id=(SELECT homeChatId FROM bot_profiles WHERE botId=?)',name,id)
      } else {
        this.db.run('INSERT INTO bots(id,accountId,name,cwd,model,effort) VALUES(?,?,?,?,?,?)',id,account.id,name,cwd,model,effort)
        this.botProfiles.row(id)
        if (template || p.provider !== undefined || p.access !== undefined || p.connectors !== undefined)
          this.botProfiles.configure({id,access:p.access ?? {mode:'owner',members:[]},connectors:p.connectors ?? []})
      }
      const home = this.botProfiles.home(id)
      const appearance=p.picture!==undefined ? {png:p.picture} : p.mascot ?? template?.appearance
      if (!prev && appearance) {
        if (p.mascot && !p.picture && typeof appearance.mascot!=='string') throw new Error('请选择有效的吉祥物。')
        const picture=appearance.mascot ? {avatar:'mascot:'+appearance.mascot,color:appearance.color,outfit:appearance.outfit} : {png:'png' in appearance ? appearance.png : undefined}
        this.botProfiles.pictures.set({id,...picture,revision:0,expected:initialBotAvatar({id})},()=>this.botProfiles.home(id))
      }
      if (template) {
        stageSharedServices(this.db,id,template)
        stageSharedAutomation(this,id,home,template)
      }
      if (template) saveBotFiles(home,{revision:this.botProfiles.files(id).revision,soul:'',memory:'',...template.files})
      if (!prev && template?.skills) installShareSkills(home,template.skills)
      if (!prev && !template && !onCreated) this.botProfiles.soulSetup.created(id)
      if (!prev) onCreated?.(id)
    })
    this.notify()
    return id
  }
  handle<const C extends [...CommandCall<BotOperation>, context?: Partial<WindowContext>]>(...call: C): Promise<BotOperationResult<C>>
  handle<K extends WorkspaceCommand>(method: K, ...args: [...ArgsFor<NoInfer<K>>, context?: Partial<WindowContext>]): Promise<WorkspaceResult<K>>
  handle<const C extends [...CommandCall<WorkspaceCommand>, context: Partial<WindowContext>]>(...call: C): Promise<WorkspaceResult<C[0]>>
  handle(method: WorkspaceCommand, payload: object = {}, context: Partial<WindowContext> = {}) {
    return dispatchWorkspaceCommand(this, [method, payload] as CommandCall<WorkspaceCommand>, context)
  }
  createLocalAgentTerminal(p: CommandArgs<'createLocalAgentTerminal'>) {
    const agent = agentsById[p.provider]
    const settings = readAgentSettings(this.db)
    if (!agent || settings.agents[agent.id]?.enabled === false) throw new Error('请选择已启用的智能体。')
    const id = randomUUID()
    this.db.transaction(() => {
      this.db.run('INSERT INTO chats VALUES(?,?,?,?)',id,'agent',agent.label,stamp())
      this.db.run('INSERT INTO agent_sessions VALUES(?,?)',id,agent.id)
      this.db.run('INSERT INTO agent_terminal_chats(chatId,permission,localProvider) VALUES(?,?,?)',
        id,surfacePermission(agent,settings,'terminal'),agent.id)
      configureNewChatProject(this.db,id,p)
    })
    this.notify()
    return id
  }
  removeBot(p: CommandArgs<'removeBot'>) {
    this.bot(p.id)
    if ([...this.threadEdits.values()].some(edit => edit.botId === p.id) ||
        this.db.get(`SELECT 1 FROM tasks WHERE botId=? AND status IN ${active}`, p.id))
      throw new Error('请先结束此 Bot 的任务。')
    this.db.transaction(() => {
      this.db.run('UPDATE bots SET archived=1 WHERE id=?', p.id)
      this.usageLimits.cancelRemovedBots()
      this.botProfiles.detachArchivedBots()
    })
    this.usageLimits.refresh()
    this.notify()
  }
  async editGroup(p: CommandArgs<'editGroup'>) {
    if (this.db.get<{ kind: string }>('SELECT kind FROM chats WHERE id=?', p.id)?.kind !== 'group')
      throw new Error('此会话不是群聊。')
    const remotes = await this.peerGroups.resolve(p.id, p.remoteBots, p.members)
    this.lifetime.signal.throwIfAborted()
    const group = this.db.get<{ name: string }>("SELECT name FROM chats WHERE id=? AND kind='group'", p.id)
    if (!group) throw new Error('此群聊已不存在。')
    const members = this.members(p.members)
    for (const bot of members) this.chatBot(bot.id)
    if ([...this.threadEdits.values()].some(edit => edit.chatId === p.id) ||
        this.db.get(`SELECT 1 FROM tasks WHERE chatId=? AND status IN ${active}`, p.id))
      throw new Error('请在任务结束后修改成员。')
    this.db.transaction(() => {
      const name = p.name == null ? group.name : required(p.name)
      if (group.name !== name)
        this.db.run('DELETE FROM chat_title_requests WHERE chatId=?', p.id)
      this.db.run(
        'UPDATE chats SET name=?,updatedAt=? WHERE id=?',
        name,
        stamp(),
        p.id,
      )
      // A newly added member starts with the group's tools and workspace.
      // Their old guest thread may contain private memory from their Bot home.
      this.db.run(`DELETE FROM threads WHERE chatId=? AND botId IN (
        SELECT value FROM json_each(?) EXCEPT SELECT botId FROM members WHERE chatId=?)
        AND EXISTS (SELECT 1 FROM tasks t WHERE t.chatId=threads.chatId AND t.botId=threads.botId
          AND json_extract(t.runSettings,'$.guestMention')=1)`, p.id,JSON.stringify(p.members),p.id)
      this.db.run('DELETE FROM members WHERE chatId=?', p.id)
      this.addMembers(p.id, members)
      this.peerGroups.save(p.id,remotes)
      const replyMode = this.botProfiles.groupMode(p.id)
      if (replyMode || p.replyMode !== undefined) {
        if (members.length > 32) throw new Error('每组最多 32 个 Bot。')
        const kept = replyMode?.kind !== 'bot' || members.some(bot => bot.id === replyMode.botId)
        this.botProfiles.editGroup({id:p.id,replyMode:p.replyMode ?? (kept && replyMode ? replyMode : {kind:'mentions'})})
      }
    })
    this.notify()
  }
  addMembers(chatId: string, bots: Actor[], sourceChatId?: string) {
    const settings = readAgentSettings(this.db)
    for (const bot of bots) {
      if (bot.ordinary) this.db.run('INSERT INTO agent_sessions VALUES(?,?)',chatId,bot.provider)
      else this.db.run('INSERT INTO members VALUES(?,?)', chatId, bot.id)
      const permission = sourceChatId
        ? this.db.get<{ permission: string }>('SELECT permission FROM chat_agent_permissions WHERE chatId=? AND botId=?', sourceChatId, bot.id)?.permission || 'default'
        : this.agentPermission(this.db.account(bot.accountId).provider, settings)
      this.db.run('INSERT OR IGNORE INTO chat_agent_permissions VALUES(?,?,?)', chatId, bot.id, permission)
    }
  }
  async agentLaunchAccount(provider: string, systemDefault = false) {
    if (!Object.hasOwn(agentsById, provider)) throw new Error('请选择已注册的智能体。')
    if (readAgentSettings(this.db).agents[provider]?.enabled === false) throw new Error('请先在设置中启用该智能体。')
    const selected = !systemDefault && selectedAccount(this.db,provider)
    if (selected) {
      if (selected.status !== 'ready' || selected.loginState === 'signed-out')
        throw new Error(selected.reason || '请先重新授权所选账户。')
      if (this.accounts.updating.has(selected.id)) throw new Error('此账户正在更新，请稍后重试。')
      return selected.id
    }
    return this.accounts.systemDefault(provider)
  }
  async createAgentChat(p: CommandArgs<'createAgentChat'>) {
    if (p.members?.length || p.terminal || !agentsById[p.provider]?.chat)
      throw new Error('请选择支持聊天的智能体，其他智能体可在 CLI 终端打开。')
    const accountId = await this.agentLaunchAccount(p.provider)
    return this.createChat({...p, members:[], kind:'agent', accountId})
  }
  createChat(p: ChatCreation) {
    const id = randomUUID()
    this.db.transaction(() => this.insertChat(id, p))
    this.notify()
    return id
  }
  insertChat(id: string, p: ChatCreation, group?: {lead:string} | 'channel') {
    if (p.kind === 'agent') {
      if (!p.provider) throw new Error('请选择支持普通聊天的本机智能体。')
      const actor = agentActor(this.db, p.provider, null, p.accountId)
      if (!actor.accountId || !agentsById[p.provider]?.chat || p.members?.length || p.terminal)
        throw new Error('请选择支持普通聊天的本机智能体。')
      if (readAgentSettings(this.db).agents[p.provider]?.enabled === false) throw new Error('请先在设置中启用该智能体。')
      this.db.run('INSERT INTO chats VALUES(?,?,?,?)', id,'agent',actor.name,stamp())
      this.addMembers(id,[actor])
      configureNewChatProject(this.db,id,p)
      this.db.run('INSERT INTO chat_title_requests(chatId) VALUES(?)',id)
      return
    }
    const bots = this.members(p.members)
    if (!['direct', 'group'].includes(p.kind) || (p.kind === 'direct' && bots.length !== 1))
      throw new Error('请选择有效的会话成员。')
    const explicitName = p.kind === 'group' && p.name != null && (typeof p.name !== 'string' || p.name.trim())
      ? required(p.name) : null
    this.db.run(
      'INSERT INTO chats VALUES(?,?,?,?)',
      id,
      p.kind,
      explicitName || (p.kind === 'group' ? '新群聊' : bots[0].name),
      stamp(),
    )
    const settings = readAgentSettings(this.db)
    const providers = bots.map(bot => this.db.account(bot.accountId).provider)
    if (providers.some(provider => settings.agents[provider]?.enabled === false)) throw new Error('所选智能体已在设置中停用。')
    if (p.terminal === true) {
      const agent = providers[0] && agentsById[providers[0]]
      if (p.kind !== 'direct' || !agent) throw new Error('请选择一个智能体打开终端。')
      this.db.run('INSERT INTO agent_terminal_chats(chatId,permission) VALUES(?,?)',id,surfacePermission(agent,settings,'terminal'))
    } else if (providers.some(provider => agentsById[provider]?.chat === false)) {
      throw new Error('所选智能体仅支持 CLI，请单独在终端中打开。')
    }
    this.addMembers(id, bots)
    if (p.kind==='group' && group!=='channel') {
      // Project groups still require an addressee to wake anyone. Only a
      // Bot group gets a default responder and its members' Bot workspaces.
      const mode = group ? {...defaultGroupMode,kind:'bot',botId:group.lead} : defaultGroupMode
      this.db.run('INSERT INTO bot_groups(chatId,replyMode,usesBotWorkspace) VALUES(?,?,?)',
        id,JSON.stringify(mode),group ? 1 : 0)
    }
    configureNewChatProject(this.db, id, p)
    if (!explicitName) this.db.run('INSERT INTO chat_title_requests(chatId) VALUES(?)', id)
  }
  sendDraft(input: DraftSubmission) {
    return sendDraft({
      db: this.db, accounts: this.accounts, composer: this.composer, lifetime: this.lifetime.signal,
      catalogKey, members: ids => this.members(ids),
      resolveAgent: async (provider, draft) => {
        await this.agentLaunchAccount(provider)
        return this.scopeActor({draft})
      },
      prepareSlash: (input, draft) => this.prepareSlash(input, draft),
      send: (...args) => this.send(...args),
    }, input)
  }
  send(submission: Submission, goalObjective?: string, slash?: SlashInput, first?: EnqueueOptions['first'], origin?: ExternalOrigin) {
    return this.enqueueMessage(submission, {goalObjective, slash, first, origin})
  }
  enqueueMessage(submission: Submission, options?: EnqueueOptions) {
    // enqueueMessages maps every committed entry to exactly one message id.
    return this.enqueueMessages([{submission,options}])[0]!
  }
  enqueueMessages(entries: EnqueuedMessage[]) {
    return enqueueMessages({
      db: this.db,
      prepare: (submission, options) => this.prepareMessage(submission, options),
      forget: chatId => this.followupSuggestions.forget(chatId),
      chatBarrier: chatId => this.scheduler.chatBarrier(chatId),
      queueTask: (task, after, independent) => this.queueTask(task, after, independent),
      notify: () => this.notifyChats([...new Set(entries.map(entry => entry.submission.chatId))]),
      wakePeers: () => this.peerGroups.wake(),
    }, entries)
  }
  prepareMessage(submission: Submission, options?: EnqueueOptions) {
    return prepareMessage({
      pluginTurns:this.plugins.turns,
      db: this.db, accounts: this.accounts, adapters: this.adapters, composer: this.composer,
      attachments: this.attachments, botProfiles: this.botProfiles, peerGroups: this.peerGroups,
      threadEdits: this.threadEdits,
      chatBot: (id, settings) => this.chatBot(id, settings),
      members: ids => this.members(ids),
      insertChat: (id, draft) => this.insertChat(id, draft, options?.origin ? 'channel' : undefined),
    }, submission, options)
  }
  activeNativeTurn(chatId: string, botId: string) {
    return this.scheduler.activeNativeTurn(chatId, botId)
  }
  claimNativeTurn(chatId: string, botId: string, signal: AbortSignal) {
    return this.scheduler.claimNativeTurn(chatId, botId, signal)
  }
  queueTask(task: QueuedTurn, after?: Promise<unknown>, independentLane = false) {
    return this.scheduler.queueTask(task, after, independentLane)
  }
  execute(task: QueuedTurn) {
    return this.runTurn(task)
  }
  event(id: string, text: string, extra: TaskEvent = {}) {
    return recordTaskEvent(this.db, id, text, extra, agentSummary(extra.agent))
  }
  refreshSubagents(chatId: string) {
    if (typeof chatId !== 'string' || !chatId || chatId.length > 160) return
    const pending = this.subagentReads.get(chatId)
    if (pending) return pending
    const request = this.accountOperation(this.readSubagentArchives(chatId))
    this.subagentReads.set(chatId, request)
    return request.finally(() => this.subagentReads.delete(chatId))
  }
  async readSubagentArchives(chatId: string) {
    const dispatches = this.db.all<DispatchRow>(`SELECT t.id AS taskId,t.status AS taskStatus,t.accountId,e.agentId,e.text AS prompt,t.events,n.threadId,
        a.source AS home
      FROM tasks t JOIN subagent_entries e ON e.taskId=t.id
      JOIN account_details a ON a.id=t.accountId AND a.provider='antigravity'
      JOIN threads n ON n.chatId=t.chatId AND n.botId=t.botId AND n.accountId=t.accountId
      WHERE t.chatId=? AND e.entryId='dispatch-prompt' AND e.role='user'
        AND substr(e.agentId,1,4)='agy:' AND a.managed=1
      ORDER BY t.rowid DESC,e.rowid LIMIT 301`, chatId)
    if (dispatches.length > 300) return
    const groups = new Map<string,{home: string; parent: string; dispatches: ChildDispatch[]}>()
    const byTask = new Map<string, Map<string, SubagentInfo>>()
    for (const row of dispatches) {
      if (this.running.has(row.taskId)) continue // The live ACP adapter publishes its own archive updates.
      if (typeof row.home !== 'string' || !this.accounts.ownsProfile(row.home)) continue
      const [, parent, call] = row.agentId.split(':')
      if (!call || parent !== row.threadId) continue
      let agents = byTask.get(row.taskId)
      if (!agents) {
        agents = new Map()
        const events = readTaskEvents(row.events) ?? []
        for (const {agent} of events) if (agent) agents.set(agent.id, agent)
        byTask.set(row.taskId, agents)
      }
      const agent = agents.get(row.agentId)
      if (
        !agent ||
        (!agent.nativeThreadId && ['errored', 'interrupted'].includes(agent.status)) ||
        (row.taskStatus === 'failed' && !agent.nativeThreadId)
      )
        continue
      const key = JSON.stringify([row.accountId, parent])
      if (!groups.has(key)) groups.set(key, { home: row.home, parent, dispatches: [] })
      groups.get(key)!.dispatches.push({
        agentId: row.agentId, taskId: row.taskId, prompt: row.prompt,
        nativeThreadId: agent.nativeThreadId,
      })
    }
    let changed = false
    for (const group of groups.values()) {
      if (this.closed) return
      for (const { taskId, agentId, nativeThreadId, status, model, entries } of
        await readAntigravityChildren(group.home, group.parent, group.dispatches)) {
        if (this.closed) return
        if (!taskId) continue
        const task = this.db.get<{ events: string }>('SELECT events FROM tasks WHERE id=? AND chatId=?', taskId, chatId)
        if (!task) continue
        const previous = readTaskEvents(task.events)?.findLast(event => event.agent?.id === agentId)?.agent
        if (!previous || (previous.nativeThreadId && previous.nativeThreadId !== nativeThreadId)) continue
        const next =
          ['errored', 'interrupted'].includes(previous.status) ||
          (status === 'unconfirmed' && previous.status === 'completed')
            ? previous.status
            : status
        if (previous.status !== next || previous.nativeThreadId !== nativeThreadId || (model && previous.model !== model)) {
          const activity = agentActivity(agentId, next)
          if (activity) this.event(taskId, activity.value, { agent: { ...previous, ...activity.agent, nativeThreadId, ...(model && { model }) } })
          changed = true
        }
        changed = saveAgentEntries(this.db, taskId, { agent: { id: agentId }, entries }) || changed
      }
    }
    if (changed) this.notify()
  }
  requestApproval(id: string, state: RunningTurn, request: Parameters<AgentApprove>[0]) {
    return this.requests.requestApproval(id, state, request)
  }
  requestAnswers(id: string, state: RunningTurn, questions: AgentQuestion[]) {
    return this.requests.requestAnswers(id, state, questions)
  }
  awaitUser(id: string, state: RunningTurn, approval: PendingApproval) {
    return this.requests.awaitUser(id, state, approval)
  }
  decide(response: CommandArgs<'approve'>) {
    return this.requests.decide(response)
  }
  chooseDispatchFiles(response: CommandArgs<'chooseDispatchFiles'>) {
    return this.requests.chooseDispatchFiles(response)
  }

  answerQuestions(response: CommandArgs<'answerQuestions'>) {
    return this.requests.answerQuestions(response)
  }
  cancel(id: string) {
    const tasks = stopCollaboration(this.db,id)
    if (!tasks) return this.scheduler.cancel(id)
    for (const taskId of tasks) {
      this.reviews.takeCheckout(taskId)?.()
      this.interruptTask(taskId)
    }
    this.workers.advance()
    this.notify()
  }
  interruptTask(id: string) {
    return this.scheduler.interruptTask(id)
  }
  close() {
    if (this.closed) return this.closing
    this.closed = true
    for (const release of this.reviews.heldCheckouts.values()) release()
    this.reviews.heldCheckouts.clear()
    this.taskAwake?.close()
    this.schedules.close()
    this.botProfiles.maintenance.close()
    this.channels.close()
    this.plugins.clear()
    this.botServices.close()
    this.panel.terminals.close()
    const idleSessions = closeWorkspaceAcpSessions(this.lifetime.signal)
    this.lifetime.abort()
    const pendingTurns = this.scheduler.close()
    this.accounts.cancelAllLogins()
    const pending = [this.claudeTerminalSync.close(), ...this.peerGroups.close(), this.peers.close(), this.composioEvents.close(), ...this.usageLimits.close(), ...this.pendingAccounts, ...this.subscriptions.pending, ...pendingTurns]
    if (idleSessions) pending.push(idleSessions)
    if (this.plugins.runtime.shutdown) pending.push(this.plugins.runtime.shutdown())
    if (pending.length) this.closing = Promise.allSettled(pending).then(() => this.db.db.close())
    else {
      this.db.db.close()
      this.closing = Promise.resolve()
    }
    return this.closing
  }
}
