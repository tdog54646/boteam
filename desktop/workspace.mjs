import { initSharedAutomation, stageSharedAutomation, automationChoices, configureSharedSchedule } from './bot-shared-automations.mjs'
import { installShareSkills,previewShareSkills } from './bot-share-skills.mjs'
import { avatarOf as initialBotAvatar } from '../shared/bot-avatar.mjs'
import { BotAvatarGeneration } from './bot-avatar-generation.mjs'
import { agentActor, composerTable, forkContextTable, goalTable } from './agent-sessions.mjs'
import { agentCatalog, agentsById } from './agent-catalog.mjs'
import { chatPermission, readAgentSettings, saveAgentSettings, surfacePermission } from './agent-settings.mjs'
import { createHash, randomUUID } from 'node:crypto'
import { createBotTerminal } from './agent-terminal.mjs'
import { ClaudeTerminalSync } from './claude-terminal-sync.mjs'
import { mkdir, realpath, stat } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { Database } from './database.mjs'
import { profileStats } from './profile-stats.mjs'
import { beginChatTitle, applyNativeTitle, suggestChatTitle } from './chat-titles.mjs'
import { ChatFollowupSuggestions } from './chat-followup-suggestions.mjs'
import { WorkspacePanel } from './workspace-panel.mjs'
import { splitSideChatState } from './side-chats.mjs'
import { attachmentPreview } from './panel-files.mjs'
import { Channels } from './channels.mjs'
import { BotPeers } from './bot-peers.mjs'
import { BotComposioEvents } from './bot-composio-events.mjs'
import { BotPeerGroups } from './bot-peer-groups.mjs'
import { answerPeerQuestion } from './bot-peer-inbox.mjs'
import { attachBotNotices, finishBotRecall, installBotRecall } from './bot-turn-recall.mjs'
import { ownerText } from './bot-turn-memory.mjs'
import { BotProfiles } from './bot-profiles.mjs'
import { botItemTool, isReadOnlyItemRun, linkedItemPrompt } from './bot-item-tool.mjs'
import { botOwnSkills, botOwnSkillsFolder, botSkillPrompt } from './bot-own-skills.mjs'
import { BotOwnTools } from './bot-own-tools.mjs'
import { BotServices } from './bot-services.mjs'
import { stageSharedServices } from './bot-shared-services.mjs'
import { serviceCardInstructions } from './bot-service-cards.mjs'
import { legacyBotFolder } from './bot-home-storage.mjs'
import { saveBotFiles } from './bot-files.mjs'
import { botTemplate } from './bot-sharing.mjs'
import { notificationSettings, setNotificationSetting, syncNotificationLanguage, notifyTask } from './notifications.mjs'
import { Schedules } from './schedules.mjs'
import { Accounts } from './accounts.mjs'
import { ClaudeGatewayConnections } from './claude-gateway-connections.mjs'
import { AccountSubscriptions } from './account-subscriptions.mjs'
import { authExpiredError, isAuthExpiredError, isSystemAccount, nativeLoginMessage } from './auth-errors.mjs'
import { redact } from './native.mjs'
import { ComposerSettings, validateSelection } from './composer.mjs'
import { AttachmentStore } from './attachments.mjs'
import { protectedNativePaths } from './codex-permissions.mjs'
import { commandName } from './adapters/native-slash.mjs'
import { closeWorkspaceAcpSessions } from './adapters/acp-session-pool.mjs'
import { GroupReviews } from './group-reviews.mjs'
import { UsageLimitRuns } from './usage-limit-runs.mjs'
import { BotDelegations } from './bot-delegations.mjs'
import { deliverItemCommentReply, sendItemComment } from './bot-item-turns.mjs'
import { annotationMessage } from '../shared/chat-annotations.mjs'
import { botDispatchIntent } from '../shared/bot-dispatch-intent.mjs'
import { initMemberWorktrees, memberWorktree, resolveMemberWorktree } from './member-worktrees.mjs'
import { groupRunDirectory, leaseGroupCheckout } from './group-working-directory.mjs'
import { groupPrompt } from './group-context.mjs'
import { attachEditState, editMessage } from './message-edit.mjs'
import { forkConversation, directForkPrompt } from './chat-fork.mjs'
import { manageChat, requireSettledBotDelegations } from './chat-management.mjs'
import { agentEntries, agentSummary, saveAgentEntries } from './subagents.mjs'
import { labelLegacySubagents } from './subagent-names.mjs'
import { readAntigravityChildren } from './adapters/antigravity-subagents.mjs'
import { agentActivity } from './adapters/chat-activity.mjs'
import { draftProjectCwd, chatProjectCwd, configureNewChatProject, inheritProject, manageProject, projectDirectories, projectWorktrees } from './projects.mjs'

const sessionActions = new Set(['send','editMessage','composerActions','setComposerSettings','slashInfo','threadGoal','refreshQuota','forkChat','forkChatInWorktree','panelSideChatSend'])
const active = "('queued','running','approval')"
const stamp = () => new Date().toISOString()
function catalogKey(account) {
  return JSON.stringify([account.id, account.provider, account.identity, account.status, account.bin,
    account.source, account.credentialSource, account.managed, account.plan,
    account.provider === 'antigravity' ? account.model : null])
}
function actionCatalogKey(scope) {
  return JSON.stringify([catalogKey(scope.account), scope.cwd, scope.threadId,
    scope.bot.model || scope.account.model, scope.bot.effort, scope.permission, scope.bot.planMode || false])
}
function draftActionSettings(input, bot, adapter, defaultPermission) {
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
function required(value, max = 120) {
  if (typeof value !== 'string' || !value.trim() || value.length > max)
    throw new Error('内容为空或超过长度限制。')
  return redact(value.trim())
}
const draftIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
function validateDraft(draft) {
  if (typeof draft?.id !== 'string' || !draftIdPattern.test(draft.id)) throw new Error('无效的会话草稿。')
  if (draft.sideBotId !== undefined && (
    typeof draft.sideBotId !== 'string' || !draft.sideBotId || draft.kind !== 'direct' ||
    !Array.isArray(draft.members) || draft.members.length !== 1 || draft.members[0] !== draft.sideBotId ||
    draft.projectId != null || draft.folder != null || draft.legacyHome || draft.terminal
  )) throw new Error('Bot 聊天草稿必须使用该 Bot 的工作区和成员。')
}
// Preserve array order (attachments, recipients) but ignore object key order
// when the renderer rebuilds a request after losing an IPC response.
function draftDigest(request) {
  const json = JSON.stringify(request, (_, value) => value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
    : value)
  return createHash('sha256').update(json).digest('hex')
}
function slashName(name) {
  if (typeof name !== 'string' || name.length > 200 || !commandName.test(name))
    throw new Error('快捷命令名称无效。')
  return name
}
function directory(value) {
  if (!value) return ''
  if (typeof value !== 'string' || !isAbsolute(value) || value.includes('\0'))
    throw new Error('请选择有效的绝对工作目录。')
  return value
}

export class Workspace {
  constructor(options) {
    this.root = options.root
    this.db = new Database(this.root)
    // The executable is discovered at launch. Accounts and native thread IDs
    // have independent lifetimes and survive an upgrade or a change of install.
    if (options.codexExecutable) {
      this.db.run(
        `UPDATE accounts SET info=json_remove(json_set(info,'$.bin',?),'$.model')
         WHERE provider='codex' AND json_extract(info,'$.bin') IS NOT ?`,
        options.codexExecutable, options.codexExecutable,
      )
    }
    this.notify = options.notify || (() => {})
    this.showNotification = options.showNotification
    this.isChatVisible = options.isChatVisible
    this.closeWindowChatTerminals = options.closeWindowChatTerminals
    this.hasWindowChatTerminal = options.hasWindowChatTerminal
    this.pickDirectory = options.pickDirectory
    this.openProjectDirectory = options.openProjectDirectory
    this.revealProjectDirectory = options.revealProjectDirectory
    this.pickFiles = options.pickFiles
    this.makeThumbnail = options.makeThumbnail
    this.openAntigravityInstall = options.openAntigravityInstall
    this.installAntigravityCli = options.installAntigravityCli
    this.claudeGateways = new ClaudeGatewayConnections(this, options)
    this.adapters = options.adapters.claude
      ? {...options.adapters, claude:this.claudeGateways.adapt(options.adapters.claude)} : options.adapters
    this.panel = new WorkspacePanel(this)
    this.accounts = new Accounts(this, {...options, adapters:this.adapters})
    this.composer = new ComposerSettings(this)
    this.followupSuggestions = new ChatFollowupSuggestions(this)
    this.attachments = new AttachmentStore(this.root, this.db)
    this.lifetime = new AbortController()
    this.subscriptions = new AccountSubscriptions(this)
    this.pendingAccounts = new Set()
    this.modelCatalogs = new Map()
    this.actionCatalogs = new Map()
    this.bindingRevisions = new Map()
    this.threadEdits = new Map()
    this.lanes = new Map()
    this.running = new Map()
    this.taskRuns = new Map()
    this.nativeTurns = new Map()
    initMemberWorktrees(this.db)
    this.subagentReads = new Map()
    this.closed = false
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
    this.composioEvents = new BotComposioEvents(this)
    this.reviews = new GroupReviews(this)
    this.botDelegations = new BotDelegations(this)
    this.usageLimits = new UsageLimitRuns(this)
    this.claudeTerminalSync = new ClaudeTerminalSync(this)
    this.claudeTerminalSync.recover()
    this.reviews.recover()
    this.botDelegations.recover()
    this.usageLimits.refresh()
    this.channels.startConfigured()
  }
  agentPermission(provider, settings = readAgentSettings(this.db)) {
    return chatPermission(provider, settings, this.adapters[provider])
  }
  snapshot() {
    const permissionModes = Object.fromEntries(Object.entries(this.adapters)
      .map(([name, adapter]) => [name, adapter.permissionModes || ['default']]))
    const state = this.db.snapshot()
    this.botServices.cards.attach(state.tasks)
    this.botServices.slack.attach(state.chats)
    this.usageLimits.snapshot(state.tasks)
    this.botProfiles.snapshot(state)
    attachBotNotices(this.botProfiles,state)
    const sharedSetup=new Map(this.db.all('SELECT botId,draft FROM bot_shared_automation').map(row=>[row.botId,JSON.parse(row.draft)]))
    for (const bot of state.bots) if (sharedSetup.has(bot.id)) bot.sharedAutomation=sharedSetup.get(bot.id)
    this.peerGroups.snapshot(state)
    state.botDelegations = this.botDelegations.snapshot()
    state.groupReviews = this.db.all(`SELECT r.chatId,r.parentTaskId,c.taskId AS reviewTaskId,c.detachedSession,c.unread,r.resumeTaskId,r.stopped,r.mode,
      p.botId AS writerId,t.botId AS reviewerId,t.status AS childStatus FROM group_reviews r
      JOIN group_review_children c ON c.delegationId=r.id
      JOIN tasks p ON p.id=r.parentTaskId JOIN tasks t ON t.id=c.taskId ORDER BY r.rowid,c.position`)
    state.agentSettings = readAgentSettings(this.db)
    state.agentPermissionDefaults = Object.fromEntries(Object.keys(this.adapters).map(provider => [provider, this.agentPermission(provider, state.agentSettings)]))
    state.chatAgentPermissions = this.db.all('SELECT * FROM chat_agent_permissions')
    const terminalChats = new Set(this.db.all('SELECT chatId FROM agent_terminal_chats').map(row => row.chatId))
    for (const chat of state.chats) if (terminalChats.has(chat.id)) chat.openMode = 'terminal'
    state.notifications = notificationSettings(this.db)
    state.desktopNotificationsSupported = Boolean(this.showNotification)
    labelLegacySubagents(this.db, state.tasks, state.messages)
    for (const account of state.accounts) account.bindingRevision = this.bindingRevisions.get(account.id) || 0
    this.subscriptions.attach(state.accounts)
    attachEditState(state)
    splitSideChatState(this.db,state)
    return { ...state, permissionModes, channels: this.channels.snapshot(), schedules: this.schedules.snapshot(), nativeThreads: this.db.all('SELECT chatId,botId,threadId,cwd FROM threads') }
  }
  invalidateCatalogs(accountId) {
    this.followupSuggestions.forgetAccount(accountId)
    this.modelCatalogs.delete(accountId)
    this.actionCatalogs.delete(accountId)
    this.db.run('DELETE FROM quota_usage WHERE accountId=?', accountId)
    this.bindingRevisions.set(accountId, (this.bindingRevisions.get(accountId) || 0) + 1)
  }
  hasBotTerminal(accountId,botId = null) {
    const chats = this.db.all(`SELECT m.chatId FROM agent_terminal_chats t JOIN members m ON t.chatId=m.chatId
      JOIN bots b ON b.id=m.botId WHERE b.accountId=? AND (? IS NULL OR b.id=?)`,accountId,botId,botId)
    return [...this.threadEdits.values()].some(edit => edit.terminalChatId && edit.accountId===accountId && (!botId || edit.botId===botId)) ||
      chats.some(({chatId}) => this.panel.terminals.hasLiveChat(chatId) || this.hasWindowChatTerminal?.(chatId))
  }
  busyAccount(id) {
    return (
      this.hasBotTerminal(id) ||
      [...this.threadEdits.values()].some(edit => edit.accountId === id) ||
      [...this.running.values()].some((state) => state.accountId === id) ||
      Boolean(this.db.get(`SELECT 1 FROM tasks WHERE accountId=? AND status IN ${active}`, id))
    )
  }
  bot(id, allowArchived = false) {
    const bot = this.db.get('SELECT * FROM bots WHERE id=?', id)
    if (!bot || (bot.archived && !allowArchived)) throw new Error('此 Bot 已移除。')
    return bot
  }
  chatBot(id, settings = readAgentSettings(this.db)) {
    const bot = this.bot(id)
    if (this.botProfiles.isPaused(id)) throw new Error('此 Bot 已暂停。')
    const {provider} = this.db.account(bot.accountId)
    if (settings.agents[provider]?.enabled === false) throw new Error('请先在设置中启用该智能体。')
    if (agentsById[provider]?.chat === false) throw new Error('此智能体仅支持 CLI 终端。')
    return bot
  }
  members(ids) {
    if (!Array.isArray(ids) || !ids.length || ids.length > 100) throw new Error('请选择成员。')
    return [...new Set(ids)].map((id) => this.bot(id))
  }
  scopeActor({chatId, draft, botId}, allowArchived = false) {
    if (chatId && draft) throw new Error('请选择草稿或已有会话。')
    if (draft) validateDraft(draft)
    const provider = chatId ? this.db.get('SELECT provider FROM agent_sessions WHERE chatId=?',chatId)?.provider
      : draft?.kind === 'agent' ? draft.provider
      : !draft && typeof botId === 'string' && botId.startsWith('agent:') ? botId.slice(6) : null
    if (provider != null) return agentActor(this.db, provider, botId, draft?.accountId)
    return this.bot(botId, allowArchived)
  }
  conversationActors(chatId) {
    const ordinary = this.db.get('SELECT provider FROM agent_sessions WHERE chatId=?', chatId)
    return ordinary ? [agentActor(this.db, ordinary.provider)] : this.db.all(
      'SELECT b.* FROM members m JOIN bots b ON b.id=m.botId WHERE m.chatId=? ORDER BY m.rowid', chatId)
  }
  async accountOperation(operation) {
    this.pendingAccounts.add(operation)
    try {
      return await operation
    } finally {
      this.pendingAccounts.delete(operation)
    }
  }
  chatDirectory(chatId, bot, draft) {
    if (draft) {
      validateDraft(draft)
      if (chatId || (bot.ordinary ? draft.kind !== 'agent' || draft.provider !== bot.provider
        : !Array.isArray(draft.members) || !draft.members.includes(bot.id)))
        throw new Error('该 Bot 不属于当前草稿。')
      if (draft.sideBotId) return this.botProfiles.home(bot.id)
    }
    const thread = chatId && this.db.get('SELECT cwd FROM threads WHERE chatId=? AND botId=?', chatId, bot.id)
    const fork = chatId && this.db.get(`SELECT cwd FROM ${forkContextTable(bot)} WHERE chatId=? AND botId=?`, chatId, bot.id)
    const tree = chatId && memberWorktree(this.db, chatId, bot.id)
    return thread?.cwd || (tree?.gitDir && tree.cwd) || fork?.cwd || (chatId && !bot.ordinary && this.botProfiles.ownedDirectory(chatId, bot.id)) || (draft ? draftProjectCwd(this.db, draft) : chatProjectCwd(this.db,chatId)) || bot.cwd ||
      this.db.get("SELECT json_extract(info,'$.cwd') AS cwd FROM accounts WHERE id=?", bot.accountId)?.cwd ||
      join(this.root, 'workspaces', chatId || draft?.id || '.catalog')
  }
  chatDirectories(chatId) {
    if (typeof chatId !== 'string' || !this.db.get('SELECT 1 FROM chats WHERE id=?', chatId))
      throw new Error('会话已不存在。')
    const directories = new Map()
    const standalone = this.db.get('SELECT localProvider FROM agent_terminal_chats WHERE chatId=?',chatId)?.localProvider
    if (standalone) return [{botId:null,names:[agentsById[standalone]?.label || standalone],directory:chatProjectCwd(this.db,chatId) || join(this.root,'workspaces',chatId)}]
    const members = this.conversationActors(chatId)
    for (const bot of members) {
      const cwd = this.chatDirectory(chatId, bot)
      if (typeof cwd !== 'string' || !isAbsolute(cwd) || cwd.includes('\0')) continue
      const directory = resolve(cwd)
      if (!directories.has(directory)) directories.set(directory, { botId: bot.id, names: [], directory })
      directories.get(directory).names.push(bot.name)
    }
    return [...directories.values()]
  }
  async ensureChatDirectory(chatId, bot, draft) {
    if (!bot.ordinary && chatId) this.botProfiles.ownedDirectory(chatId,bot.id)
    return this.ensureDirectory(this.chatDirectory(chatId, bot, draft), bot)
  }
  async ensureDirectory(cwd, bot) {
    const existing = await stat(cwd).catch(error => {
      if (error.code !== 'ENOENT') throw error
      return null
    })
    if (existing?.isDirectory()) return cwd
    // Only lazy-create a managed directory that has never hosted a bound
    // thread. A fork can share that directory with its source.
    if (!existing && dirname(cwd) === join(this.root, 'workspaces') && bot.cwd !== cwd &&
        !this.db.get('SELECT 1 FROM threads WHERE cwd=? LIMIT 1', cwd) &&
        !this.db.get("SELECT 1 FROM accounts WHERE id=? AND json_extract(info,'$.cwd')=?", bot.accountId, cwd)) {
      await mkdir(cwd, { recursive: true, mode: 0o700 })
      return cwd
    }
    throw new Error('原生工作目录已不存在，请恢复目录或新建会话。')
  }
  nativeContext({ chatId, botId, draft, settings: draftSettings, catalogProject, catalogBotHome }) {
    const bot = chatId ? this.composer.member(chatId, botId) : this.scopeActor({botId,draft})
    botId = bot.id
    const account = this.db.account(bot.accountId)
    if (this.accounts.updating.has(account.id) || account.status !== 'ready')
      throw new Error(account.reason || '请先完成绑定账号的原生登录。')
    const thread = chatId && this.db.get(
      'SELECT threadId,cwd,accountId FROM threads WHERE chatId=? AND botId=?', chatId, botId)
    if (thread && thread.accountId !== account.id) throw new Error('原生会话与绑定账号不符。')
    if (catalogProject && (chatId || draft || !catalogProject.projectId))
      throw new Error('项目目录只能用于未绑定会话的设置查询。')
    if (catalogBotHome && (chatId || draft || catalogProject || bot.ordinary)) throw new Error('请选择独立 Bot 的工作区。')
    const cwd = catalogBotHome ? this.botProfiles.home(botId)
      : catalogProject ? draftProjectCwd(this.db, catalogProject) : this.chatDirectory(chatId, bot, draft)
    const settings = chatId ? this.composer.read(chatId, bot) : draft
      ? draftActionSettings(draftSettings === undefined ? {} : draftSettings, bot, this.adapters[account.provider], this.composer.defaultPermission(bot, draft.projectId)) : {}
    return {
      account, bot: { ...bot, ...settings }, chatId: chatId || draft?.id, cwd, threadId: thread?.threadId || null,
      permission: settings.permission || 'default', signal: this.lifetime.signal,
    }
  }
  async nativeScope(p) {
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
  protections(account, permission) {
    if (account.provider !== 'codex' || !['full','native'].includes(permission)) return {}
    return { protectedPaths: protectedNativePaths(this.root,
      this.db.all('SELECT id FROM accounts').map(row => this.db.account(row.id))) }
  }
  async composerActions(p) {
    const binding = this.db.account(this.scopeActor(p).accountId)
    if (isSystemAccount(binding)) await this.accounts.current(binding)
    const scope = this.nativeContext(p)
    const adapter = this.adapters[scope.account.provider]
    if (!adapter.composerActions) {
      await this.nativeScope(p)
      return { plan: Boolean(adapter.permissionModes?.includes('plan')), goal: false, autoReview: false, extensions: [], slashCommands: [] }
    }
    const accountId = scope.account.id
    let catalogs = this.actionCatalogs.get(accountId)
    if (!catalogs) {
      catalogs = new Map()
      this.actionCatalogs.set(accountId, catalogs)
    }
    const slot = JSON.stringify([p.chatId || null, p.draft?.id || null, p.botId, p.catalogProject ? scope.cwd : null])
    const key = actionCatalogKey(scope)
    let entry = catalogs.get(slot)
    if (entry?.key !== key) entry = { key, result: null, pending: null }
    catalogs.delete(slot)
    catalogs.set(slot, entry)
    if (p.refresh !== true && entry.result) return { ...entry.result, cached: true }
    if (entry.pending) return entry.pending
    const assertCurrent = () => {
      this.lifetime.signal.throwIfAborted()
      if (catalogs !== this.actionCatalogs.get(accountId) || catalogs.get(slot) !== entry ||
          actionCatalogKey(this.nativeContext(p)) !== key)
        throw new Error('账号或会话设置已变化，请重新读取原生命令。')
    }
    entry.pending = (async () => {
      const verified = await this.nativeScope(p)
      assertCurrent()
      const result = await adapter.composerActions(verified)
      assertCurrent()
      entry.result = result
      return result
    })()
    try { return await entry.pending } finally {
      entry.pending = null
      // Keep recent chats and drafts reusable without retaining every visited scope.
      for (const [oldSlot, old] of catalogs) {
        if (catalogs.size <= 64) break
        if (!old.pending) catalogs.delete(oldSlot)
      }
    }
  }
  async slashInfo(p) {
    const name = slashName(p.name)
    const accountId = this.scopeActor(p).accountId
    const revision = this.bindingRevisions.get(accountId)
    const scope = await this.nativeScope(p)
    const adapter = this.adapters[scope.account.provider]
    if (!adapter.slashInfo) throw new Error('此工具未提供该命令的状态面板。')
    const result = await adapter.slashInfo(scope, { name })
    if (revision !== this.bindingRevisions.get(accountId) || actionCatalogKey(scope) !== actionCatalogKey(this.nativeContext(p)))
      throw new Error('账号或工作目录已变化，请重新读取状态。')
    return { title: required(result.title, 200),
      lines: result.lines.slice(0, 300).map(line => redact(String(line)).slice(0, 1000)) }
  }
  async forkChat({ chatId, botId, throughMessageId }) {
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
      const adapter = this.adapters[scope.account.provider]
      if (!adapter.forkChat) throw new Error('此原生工具未提供可用的聊天分支。')
      const id = randomUUID()
      const result = await adapter.forkChat(scope, { destinationChatId: id })
      try {
        this.lifetime.signal.throwIfAborted()
        if (result.threadId === scope.threadId) throw new Error('原生工具未返回独立的分支线程。')
        this.db.transaction(() => {
          this.db.run('INSERT INTO chats VALUES(?,?,?,?)', id, bot.ordinary ? 'agent' : 'direct', bot.name + ' · 分支', stamp())
          this.addMembers(id, [bot], chatId)
          this.associateThread(id, botId, bot.accountId, result.threadId, scope.cwd)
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
  async sendSlash(p) {
    const command = await this.prepareSlash(p)
    return this.send({ ...p, text: command.text, nativeActions: command.nativeActions }, undefined, command.slash)
  }
  async prepareSlash(p, draft) {
    if (p.annotations?.length) throw new Error('请先发送或移除注释，再执行快捷命令。')
    if (p.replyToMessageId != null) throw new Error('原生命令不能携带群消息引用。')
    const { slash, chatId } = p
    const recipients = p.recipients ?? (draft?.kind === 'agent' || (chatId && this.db.get('SELECT 1 FROM agent_sessions WHERE chatId=?',chatId))
      ? [this.scopeActor({chatId,draft}).id] : null)
    const name = slashName(slash?.name)
    if ((!chatId && !draft) || !Array.isArray(recipients) || recipients.length !== 1 || recipients[0] !== slash.botId)
      throw new Error('快捷命令每次只能发送给所选成员。')
    if (typeof slash.arguments !== 'string' || slash.arguments.length > 200_000 ||
        (p.nativeActions && Object.keys(p.nativeActions).length))
      throw new Error('快捷命令参数无效，请单独发送所选命令。')
    const args = redact(slash.arguments.trim())
    const catalog = await this.composerActions({ chatId, botId: slash.botId, draft,
      settings: draft && p.settings?.[slash.botId], refresh: true })
    this.lifetime.signal.throwIfAborted()
    const command = catalog.slashCommands?.find(item => item.name === name)
    if (!command || !['prompt', 'compact', 'review', 'extension'].includes(command.action))
      throw new Error('当前成员的原生工具未提供可发送的此项命令，请重新选择。')
    if (draft && command.action === 'compact') throw new Error('先在此会话中发送一条消息，再压缩上下文。')
    if (command.action === 'compact' && (args || p.attachmentIds?.length))
      throw new Error('此压缩命令不接受参数或附件。')
    if (command.action === 'review' && p.attachmentIds?.length)
      throw new Error('原生代码审查仅接受工作区改动或审查说明，请先移除附件。')
    const nativeActions = command.action === 'extension'
      ? { [slash.botId]: { extensionIds: [command.extensionId], labels: [command.title || '/' + name] } }
      : {}
    return { text: '/' + name + (args ? ' ' + args : ''), nativeActions, slash: { name, args, action: command.action } }
  }
  async threadGoal({ chatId, botId, action, objective, status = 'active', replyToMessageId }) {
    if (replyToMessageId != null) throw new Error('原生目标不能携带群消息引用。')
    const bot = this.composer.member(chatId, botId)
    botId = bot.id
    const account = this.db.account(bot.accountId)
    const adapter = this.adapters[account.provider]
    if (!adapter.threadGoal) throw new Error('此原生工具未提供会话目标。')
    if (!['get', 'set', 'clear'].includes(action) || !['active', 'paused'].includes(status))
      throw new Error('目标操作无效。')
    if (action === 'set') objective = required(objective, 12000)
    const key = chatId + '/' + botId
    const currentThread = this.db.get('SELECT threadId FROM threads WHERE chatId=? AND botId=?', chatId, botId)
    const pending = this.db.get(`SELECT objective FROM ${goalTable(bot)} WHERE chatId=? AND botId=?`, chatId, botId)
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
        const tasks = this.db.all(`SELECT id, json_extract(runSettings,'$.goalObjective') AS goal FROM tasks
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
      const associate = id => this.associateThread(chatId, botId, account.id, id, scope.cwd)
      const result = await adapter.threadGoal({ ...scope, action, objective, status, onSession: associate })
      if (action !== 'get' && result.threadId) associate(result.threadId)
      if (action !== 'get') forgetPending()
      this.notify()
      return result
    } finally {
      if (this.threadEdits.get(key) === edit) this.threadEdits.delete(key)
    }
  }
  associateThread(chatId, botId, accountId, id, cwd) {
    if (typeof id !== 'string' || !id || id.length > 512) throw new Error('原生会话关联无效。')
    const existing = this.db.get('SELECT threadId,accountId FROM threads WHERE chatId=? AND botId=?', chatId, botId)
    if (existing && (existing.threadId !== id || existing.accountId !== accountId))
      throw new Error('原生会话关联不符。')
    if (!existing) this.db.run('INSERT INTO threads VALUES(?,?,?,?,?)', chatId, botId, accountId, id, cwd)
  }
  async warmModelCatalogs() {
    const accounts = this.db.all("SELECT id FROM accounts WHERE json_extract(info,'$.status')='ready' ORDER BY rowid")
    // Warm one account at a time. The active chat can request its account immediately.
    for (const { id } of accounts) {
      if (this.closed) return
      try { await this.botOptions(id) } catch { /* A foreground read can retry a failed startup probe. */ }
    }
  }
  async botOptions(accountId, refresh = false) {
    let account = this.db.account(accountId)
    if (isSystemAccount(account)) account = await this.accounts.current(account)
    if (account.status !== 'ready')
      return { models: [], reason: account.reason || '请先核实此账号的原生登录。' }
    const adapter = this.accounts.adapter(account.provider)
    if (!adapter.options) return { models: [], reason: '此版本的原生工具未提供模型选项。' }
    const key = catalogKey(account)
    let entry = this.modelCatalogs.get(accountId)
    if (entry?.key !== key) {
      entry = { key, options: null, pending: null }
      this.modelCatalogs.set(accountId, entry)
    }
    if (!refresh && entry.options) return { ...entry.options, cached: true }
    if (entry.pending) return entry.pending
    entry.pending = this.readBotOptions(adapter, account, entry)
    try {
      return await entry.pending
    } finally {
      entry.pending = null
    }
  }
  async readBotOptions(adapter, account, entry) {
    const options = await adapter.options({ account, signal: this.lifetime.signal })
    if (this.closed) throw new Error('工作台已关闭。')
    const current = this.db.account(account.id)
    if (this.modelCatalogs.get(account.id) !== entry || catalogKey(current) !== entry.key)
      throw new Error('账号配置已变化，请重新读取原生选项。')
    if (account.provider === 'codex' && typeof options.defaultModel === 'string' &&
        options.models?.some(model => model.id === options.defaultModel) &&
        options.defaultModel !== current.model) {
      this.db.run("UPDATE accounts SET info=json_set(info,'$.model',?) WHERE id=?", options.defaultModel, account.id)
      this.notify()
    }
    entry.options = options
    return options
  }
  async saveBot(p, editing, onCreated) {
    const prev = editing ? this.bot(p.id) : null
    const template = !editing && p.template !== undefined ? botTemplate(p.template) : null
    const accountId = p.provider !== undefined ? await this.botProfiles.accountFor(p.provider) : p.accountId ?? prev?.accountId
    const account = this.db.account(accountId)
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
    if (editing && this.bot(id).accountId !== prev.accountId) throw new Error('Bot 智能体已在其他窗口更改，请重试。')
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
        const picture=appearance.mascot ? {avatar:'mascot:'+appearance.mascot,color:appearance.color,outfit:appearance.outfit} : {png:appearance.png}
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
  async handle(method, p = {}, context = {}) {
    if (this.closed) throw new Error('工作台已关闭。')
    if (sessionActions.has(method) && typeof p.chatId === 'string') {
      const missing = this.db.get(`SELECT s.provider FROM agent_sessions s
        LEFT JOIN accounts a ON a.provider=s.provider AND a.identity='native:' || s.provider
        WHERE s.chatId=? AND a.id IS NULL AND NOT EXISTS(SELECT 1 FROM agent_terminal_chats t WHERE t.chatId=s.chatId)`, p.chatId)
      if (missing) await this.accountOperation(this.agentLaunchAccount(missing.provider))
    }
    if (method==='botCreateGroup' && p.remoteBots!==undefined) {
      const remotes=await this.peerGroups.resolve(null,p.remoteBots,p.members)
      this.lifetime.signal.throwIfAborted()
      const id=this.botProfiles.group(p,remotes)
      this.notify()
      return id
    }
    if (['botHome','botSideChat','botReadPicture','botSetPicture','botFiles','botSaveFiles','botQuickAddMemory','botMemoryFacts','botEditMemoryFact','botConfigure','botSetUnread','botCreateGroup','botSetGroupReply','botRunPatrol','botRunTidy','botSetItem','botItemDetail','botStartSuggestion','botDismissSuggestion','botSuggestionsSeen','botTidyHistory','botUndoTidy','botPreviewSoul','botMemorySuggestions','botDecideMemory','botMemoryEvidence'].includes(method))
      return this.botProfiles.handle(method,p)
    if (typeof method === 'string' && method.startsWith('panel')) return this.accountOperation(this.panel.handle(method, p, context.terminals))
    if (typeof method === 'string' && method.startsWith('schedule:')) return this.accountOperation(this.schedules.handle(method, p))
    switch (method) {
      case 'botAvatarCapability': return this.accountOperation(this.avatarGeneration.capability())
      case 'botAvatarGenerate': return this.accountOperation(this.avatarGeneration.generate(p,context.window))
      case 'botAvatarCancel': return this.avatarGeneration.cancel(p,context.window)
      case 'botItemComment':
        return sendItemComment(this,p)
      case 'botConfigureSharedSchedule': return configureSharedSchedule(this,p)
      case 'botShareAutomationChoices': return automationChoices(this,p.id)
      case 'botShareSkillChoices': return previewShareSkills(this.botProfiles.home(p.id))
      case 'botOwnSkills':
        return botOwnSkills(this.botProfiles.home(p.id))
      case 'botOwnTools':
        return this.botOwnTools.read(p.id,this.botProfiles.home(p.id))
      case 'botServices':
        return this.accountOperation(this.botServices.action(p))
      case 'botServiceCard':
        return this.accountOperation(this.botServices.cards.answer(p))
      case 'botSetOwnTool': {
        const saved = this.botOwnTools.save(p.id,this.botProfiles.home(p.id),p)
        this.botServices.reconcile(p.id,saved)
        return saved
      }
      case 'botRevealSkills': {
        const directory = await botOwnSkillsFolder(this.botProfiles.home(p.id))
        await this.revealProjectDirectory?.(directory)
        return directory
      }
      case 'chatFollowupSuggestion':
        return this.accountOperation(this.followupSuggestions.request(p))
      case 'setViewedChat': {
        if (!context.window) return
        context.viewedChatId = typeof p.chatId === 'string' && p.chatId.length <= 120 ? p.chatId : null
        if (context.viewedChatId && context.window.isFocused() && this.db.run(
          'UPDATE chat_organization SET unread=0 WHERE chatId=? AND unread=1',context.viewedChatId).changes) this.notify()
        return
      }
      case 'channelPermissionOptions':
        return this.accountOperation(this.channels.permissions.options(p))
      case 'channelSetPermission':
        return this.accountOperation(this.channels.permissions.save(p))
      case 'channelBeginSetup':
      case 'channelCancelSetup':
      case 'channelSetAccess':
      case 'channelSetBot':
      case 'channelSave':
      case 'channelDisconnect':
      case 'channelRemove':
      case 'channelRefresh':
      case 'channelGrantSender':
      case 'channelPair':
        return this.channels.action(method, p, context.window)
      case 'botComposioEvents': return this.composioEvents.handle(p)
      case 'botPeerList': return this.peers.list()
      case 'botPeerSettings': return this.peers.view()
      case 'botPeerOffer': return this.peers.offer(p)
      case 'botPeerStop': return this.peers.stop()
      case 'botPeerRevoke': return this.peers.revoke(p.id)
      case 'botPeerPair': return this.peers.pair(p)
      case 'botPeerRemove': return this.peers.remove(p.id)
      case 'botPeerRoster': return this.peers.roster(p.id)
      case 'botPeerCreate': return this.peers.create(p)
      case 'detectAgents':
        return this.accountOperation(Promise.all(agentCatalog.map(async ({id:provider}) => {
          const { bin, tmuxBin } = await this.accounts.locateSystem(provider)
          return { provider, bin:bin || null, ...(provider === 'claude-agent-teams' && {teamPanes:Boolean(tmuxBin)}) }
        })))
      case 'setAgentSettings': {
        const settings = saveAgentSettings(this.db, p)
        if ('autoContinueUsageLimits' in p) this.usageLimits.refresh()
        this.notify()
        return settings
      }
      case 'createBotTerminal': return createBotTerminal(this,p.chatId)
      case 'createLocalAgentTerminal': {
        const agent = agentsById[p.provider]
        const settings = readAgentSettings(this.db)
        if (!Object.hasOwn(agentsById,p.provider) || settings.agents[agent.id]?.enabled === false) throw new Error('请选择已启用的智能体。')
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
      case 'agentLaunchAccount':
        return this.accountOperation(this.agentLaunchAccount(p.provider))
      case 'createAgentChat':
        return this.accountOperation(this.createAgentChat(p))
      case 'snapshot':
        return this.snapshot()
      case 'profileStats':
        return profileStats(this.db)
      case 'agentTranscript':
        return agentEntries(this.db, p)
      case 'refreshSubagents':
        return this.refreshSubagents(p.chatId)
      case 'suggestChatTitle':
        return suggestChatTitle(this.db, p.chatId)
      case 'chatDirectories':
        return this.chatDirectories(p.chatId)
      case 'pickDirectory':
        return this.pickDirectory(context.window)
      case 'pickAttachments':
        return this.accountOperation(this.attachments.pick(p.scope, () => this.pickFiles(context.window)))
      case 'addAttachments':
        return this.accountOperation(this.attachments.add(p.scope, p.files))
      case 'stageAnnotationImage':
        return this.accountOperation(this.attachments.stageAnnotationImage(p.scope, p.dataUrl))
      case 'getAnnotationImageThumbnail':
        return this.attachments.annotationThumbnail(p.scope, p.id, this.makeThumbnail)
      case 'discardAnnotationImage':
        return this.accountOperation(this.attachments.discardAnnotationImage(p.scope, p.id))
      case 'listAttachments':
        return this.attachments.list(p.scope)
      case 'removeAttachment':
        return this.accountOperation(this.attachments.remove(p.scope, p.id))
      case 'attachmentThumbnail':
        return this.accountOperation(this.attachments.thumbnail(p.scope, p.id, this.makeThumbnail))
      case 'attachmentPreview':
        return this.accountOperation(attachmentPreview(this.attachments, p, this.makeThumbnail))
      case 'projectWorktrees':
        return this.accountOperation(projectWorktrees(this, p.projectId))
      case 'projectDirectories':
        return projectDirectories(this, p.projectId)
      case 'setDefaultPermission':
        return this.accountOperation(this.composer.setDefaultPermission(p))
      case 'setComposerSettings':
        return this.accountOperation(this.composer.set(p))
      case 'composerActions':
        return this.accountOperation(this.composerActions(p))
      case 'slashInfo':
        return this.accountOperation(this.slashInfo(p))
      case 'forkChat':
        return this.accountOperation(this.forkChat(p))
      case 'forkChatInWorktree':
        return this.accountOperation(forkConversation(this, p.chatId, { newWorktree: true, throughMessageId: p.throughMessageId }))
      case 'threadGoal':
        return this.accountOperation(this.threadGoal(p))
      case 'refreshQuota':
        return this.accountOperation(this.composer.refresh(p))
      case 'settingsAccountQuota':
        return this.accountOperation(this.composer.accountQuota(p))
      case 'openAntigravityInstall':
        return this.openAntigravityInstall()
      case 'installAntigravityCli':
        return this.accountOperation(this.installAntigravityCli(this.lifetime.signal))
      case 'detect':
        return this.accountOperation(this.accounts.detect(p))
      case 'claudeGatewayTest':
        return this.accountOperation(this.claudeGateways.test(p))
      case 'claudeGatewaySave':
        return this.accountOperation(this.claudeGateways.save(p))
      case 'claudeGatewayRemove':
        return this.accountOperation(this.claudeGateways.remove(p))
      case 'import':
        return this.accountOperation(this.accounts.import(p))
      case 'login':
        return this.accountOperation(this.accounts.login(p, context.window))
      case 'cancelLogin':
        return this.accounts.cancelLogin(p, context.window)
      case 'removeAccount':
        return this.accountOperation(this.accounts.remove(p))
      case 'syncNotificationLanguage':
        return syncNotificationLanguage(this.db, p.language)
      case 'setNotificationSetting':
        setNotificationSetting(this.db, p)
        break
      case 'finishOnboarding':
        this.db.run("INSERT OR REPLACE INTO settings VALUES ('onboarded','yes')")
        break
      case 'note':
        this.db.account(p.id)
        this.db.run(
          'UPDATE accounts SET note=? WHERE id=?',
          redact(p.note || '').slice(0, 1000),
          p.id,
        )
        break
      case 'botOptions':
        return this.accountOperation(this.botOptions(p.accountId, p.refresh === true))
      case 'createBot':
        return this.accountOperation(this.saveBot(p, false))
      case 'editBot':
        return this.accountOperation(this.saveBot(p, true))
      case 'removeBot':
        this.bot(p.id)
        if ([...this.threadEdits.values()].some(edit => edit.botId === p.id) ||
            this.db.get(`SELECT 1 FROM tasks WHERE botId=? AND status IN ${active}`, p.id))
          throw new Error('请先结束此 Bot 的任务。')
        this.db.transaction(() => {
          this.db.run('UPDATE bots SET archived=1 WHERE id=?', p.id)
          this.botProfiles.detachArchivedBots()
        })
        break
      case 'createChat':
        return p.kind === 'agent' ? this.accountOperation(this.createAgentChat(p)) : this.createChat(p)
      case 'createProject':
      case 'updateProject':
      case 'setProjectPinned':
      case 'removeProject':
      case 'moveChatToProject':
      case 'setInitialChatProject':
      case 'openProjectFolder':
      case 'revealProjectFolder':
      case 'moveProjectToSection':
      case 'archiveProjectChats':
        return manageProject(this, method, p)
      case 'createChatSection':
        return p.projectId === undefined ? this.accountOperation(manageChat(this, method, p)) : manageProject(this, method, p)
      case 'renameChat':
      case 'setChatPinned':
      case 'setChatUnread':
      case 'setChatArchived':
      case 'moveChatToSection':
      case 'deleteChat':
        return this.accountOperation(manageChat(this, method, p))
      case 'editGroup': {
        if (this.db.get('SELECT kind FROM chats WHERE id=?', p.id)?.kind !== 'group')
          throw new Error('此会话不是群聊。')
        const remotes=await this.peerGroups.resolve(p.id,p.remoteBots,p.members)
        this.lifetime.signal.throwIfAborted()
        const members = this.members(p.members)
        for (const bot of members) this.chatBot(bot.id)
        if ([...this.threadEdits.values()].some(edit => edit.chatId === p.id) ||
            this.db.get(`SELECT 1 FROM tasks WHERE chatId=? AND status IN ${active}`, p.id))
          throw new Error('请在任务结束后修改成员。')
        this.db.transaction(() => {
          const previous = this.db.get('SELECT name FROM chats WHERE id=?', p.id).name
          const name = p.name == null ? previous : required(p.name)
          if (previous !== name)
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
            this.botProfiles.editGroup({id:p.id,replyMode:p.replyMode ?? (kept ? replyMode : {kind:'mentions'})})
          }
        })
        break
      }
      case 'editMessage':
        return this.accountOperation(editMessage(this,p))
      case 'sendDraft':
        if (p.replyToMessageId != null) throw new Error('群聊已移除消息引用。')
        return this.accountOperation(this.sendDraft(p))
      case 'send': {
        if (p.replyToMessageId != null) throw new Error('群聊已移除消息引用。')
        if (p.slash != null) return this.accountOperation(this.sendSlash(p))
        const messageId=this.send(p)
        this.botServices.slack.mirrorOwner(p.chatId,messageId)
        return messageId
      }
      case 'approve':
        return this.decide(p)
      case 'answerQuestions':
        return this.answerQuestions(p)
      case 'cancelUsageLimitContinue':
        return this.usageLimits.cancelAuto(p.taskId,p.endedAt)
      case 'continueUsageLimit':
        return this.usageLimits.resume(p.taskId,false,p.endedAt)
      case 'cancel':
        return this.cancel(p.taskId)
      default:
        throw new Error('不支持的工作台操作。')
    }
    this.notify()
  }
  addMembers(chatId, bots, sourceChatId) {
    const settings = readAgentSettings(this.db)
    for (const bot of bots) {
      if (bot.ordinary) this.db.run('INSERT INTO agent_sessions VALUES(?,?)',chatId,bot.provider)
      else this.db.run('INSERT INTO members VALUES(?,?)', chatId, bot.id)
      const permission = sourceChatId
        ? this.db.get('SELECT permission FROM chat_agent_permissions WHERE chatId=? AND botId=?', sourceChatId, bot.id)?.permission || 'default'
        : this.agentPermission(this.db.account(bot.accountId).provider, settings)
      this.db.run('INSERT OR IGNORE INTO chat_agent_permissions VALUES(?,?,?)', chatId, bot.id, permission)
    }
  }
  async agentLaunchAccount(provider) {
    if (!Object.hasOwn(agentsById, provider)) throw new Error('请选择已注册的智能体。')
    if (readAgentSettings(this.db).agents[provider]?.enabled === false) throw new Error('请先在设置中启用该智能体。')
    return this.accounts.systemDefault(provider)
  }
  async createAgentChat(p) {
    if (p.members?.length || p.terminal || !Object.hasOwn(agentsById,p.provider) || !agentsById[p.provider].chat)
      throw new Error('请选择支持聊天的智能体，其他智能体可在 CLI 终端打开。')
    const accountId = await this.agentLaunchAccount(p.provider)
    return this.createChat({...p, kind:'agent', accountId})
  }
  createChat(p) {
    const id = randomUUID()
    this.db.transaction(() => this.insertChat(id, p))
    this.notify()
    return id
  }
  insertChat(id, p) {
    if (p.kind === 'agent') {
      const actor = agentActor(this.db, p.provider, null, p.accountId)
      if (!actor.accountId || !agentsById[p.provider].chat || p.members?.length || p.terminal)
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
      const agent = agentsById[providers[0]]
      if (p.kind !== 'direct' || !agent) throw new Error('请选择一个智能体打开终端。')
      this.db.run('INSERT INTO agent_terminal_chats(chatId,permission) VALUES(?,?)',id,surfacePermission(agent,settings,'terminal'))
    } else if (providers.some(provider => agentsById[provider]?.chat === false)) {
      throw new Error('所选智能体仅支持 CLI，请单独在终端中打开。')
    }
    this.addMembers(id, bots)
    configureNewChatProject(this.db, id, p)
    if (!explicitName) this.db.run('INSERT INTO chat_title_requests(chatId) VALUES(?)', id)
  }
  async sendDraft(p) {
    const { draft, settings = {}, pausedGoals = {} } = p
    validateDraft(draft)
    if (p.chatId != null) throw new Error('请选择草稿或已有会话。')
    const chatId = draft.id
    // The UUID identifies the draft, not the submitted content. Only an
    // identical request may recover success, even after an asynchronous check.
    const digest = draftDigest(p)
    const committed = () => {
      const row = this.db.get(`SELECT CASE WHEN json_valid(inputMeta) THEN json_extract(inputMeta,'$.draftDigest') END AS digest
        FROM messages WHERE chatId=? AND id=? AND author='user'`, chatId, chatId)
      if (!row) return false
      // Older and subsequently edited messages cannot prove a matching retry.
      if (row.digest !== digest)
        throw new Error('此草稿已创建会话。本次内容未发送，请在已创建的会话中核对后重新发送。')
      return true
    }
    const result = { chatId, messageId: chatId }
    if (committed()) return result
    let bots
    if (draft.kind === 'agent') {
      if (!Object.hasOwn(agentsById,draft.provider) || !agentsById[draft.provider].chat || draft.members?.length)
        throw new Error('请选择支持普通聊天的本机智能体。')
      await this.agentLaunchAccount(draft.provider)
      bots = [this.scopeActor({draft})]
      if (p.recipients == null && !p.mentionedBotIds?.length) p = {...p,recipients:[bots[0].id]}
    } else bots = this.members(draft.members)
    if (!['direct', 'group','agent'].includes(draft.kind) || (draft.kind === 'direct' && bots.length !== 1))
      throw new Error('请选择有效的会话成员。')
    const bindings = await Promise.all(bots.map(async bot => catalogKey(await this.accounts.current(this.db.account(bot.accountId)))))
    for (const values of [settings, pausedGoals]) {
      if (!values || typeof values !== 'object' || Array.isArray(values) ||
          Object.keys(values).some(id => !bots.some(bot => bot.id === id)))
        throw new Error('草稿设置必须属于所选会话成员。')
    }
    const saves = []
    const goals = []
    for (const bot of bots) {
      if (Object.hasOwn(settings, bot.id)) {
        const update = settings[bot.id]
        if (!update || typeof update !== 'object' || Array.isArray(update))
          throw new Error('草稿会话设置无效。')
        if (Object.keys(update).length)
          saves.push(await this.composer.prepare({ ...update, chatId: undefined }, bot, draft))
      }
      if (Object.hasOwn(pausedGoals, bot.id)) {
        if (!this.accounts.adapter(this.db.account(bot.accountId).provider).threadGoal)
          throw new Error('此原生工具未提供会话目标。')
        goals.push([bot, required(pausedGoals[bot.id], 12000)])
      }
    }
    let submission = { ...p, chatId }, slash, objective
    if (p.goalObjective !== undefined) {
      const target = Array.isArray(p.recipients) && p.recipients.length === 1 &&
        bots.find(bot => bot.id === p.recipients[0])
      if (!target || p.slash || p.replyToMessageId || p.annotations?.length || p.attachmentIds?.length || Object.keys(p.nativeActions || {}).length)
        throw new Error('请单独向一个成员发送目标。')
      if (!this.accounts.adapter(this.db.account(target.accountId).provider).threadGoal)
        throw new Error('此原生工具未提供会话目标。')
      objective = required(p.goalObjective, 12000)
      submission.text = '目标 · ' + objective
    } else if (p.slash != null) {
      const command = await this.prepareSlash(p, draft)
      submission.text = command.text
      submission.nativeActions = command.nativeActions
      slash = command.slash
    }
    this.lifetime.signal.throwIfAborted()
    if (committed()) return result
    if (bots.some((bot, i) => catalogKey(this.db.account(bot.accountId)) !== bindings[i]))
      throw new Error('账号配置已变化，请重新确认草稿设置。')
    const scope = draft.legacyHome === true && draft.kind === 'direct' ? 'home:' + bots[0].id : 'draft:' + chatId
    this.send(submission, objective, slash, { draft, scope, digest, apply: () => {
      for (const save of saves) save(chatId)
      for (const [actor, goal] of goals)
        this.db.run(`INSERT INTO ${goalTable(actor)} VALUES(?,?,?)`, chatId, actor.id, goal)
    } })
    return result
  }
  send(submission, goalObjective, slash, first, origin) {
    return this.enqueueMessage(submission, {goalObjective, slash, first, origin})
  }
  enqueueMessage(submission, options) {
    return this.enqueueMessages([{submission,options}])[0]
  }
  enqueueMessages(entries) {
    // A delegated batch must be fully durable before any worker can enter its CLI.
    const prepared = this.db.transaction(() => entries.map(({submission,options}) => {
      options?.before?.()
      return this.prepareMessage(submission,options)
    }))
    for (const {submission} of entries) this.followupSuggestions.forget(submission.chatId)
    for (const {tasks,delivery,orderedChatId} of prepared) {
      // All invitees of this turn can reply concurrently. The next turn reads their finished replies.
      const after = orderedChatId ? Promise.all([...this.lanes].filter(([key]) =>
        key.startsWith(orderedChatId + '/')).map(([,pending]) => pending)) : delivery?.after
      for (const task of tasks) this.queueTask(task,after,delivery?.independentLane)
    }
    this.notify()
    this.peerGroups.wake()
    return prepared.map(entry => entry.messageId)
  }
  prepareMessage({ chatId, recipients, mentionedBotIds = [], text = '', annotations, attachmentIds = [], nativeActions = {}, replyToMessageId = null, expectedProjectCwd },
    {goalObjective, slash, first, origin, delivery, itemComment, itemVersion, itemSubmission, itemAskId, itemPlain, sideChat, edit}) {
    const messageId = edit?.messageId ?? (first ? first.draft.id : randomUUID())
    const now = edit?.createdAt ?? stamp()
    if (first) {
      if (first.draft.sideBotId) this.botProfiles.insertSideChat(chatId, first.draft.sideBotId)
      else this.insertChat(chatId, first.draft)
      first.apply()
    }
    if (this.db.get('SELECT archived FROM chat_organization WHERE chatId=?', chatId)?.archived)
      throw new Error('请先恢复已归档的聊天，再发送消息。')
    if (!Array.isArray(attachmentIds)) throw new Error('附件列表无效。')
    if (this.db.get('SELECT 1 FROM agent_terminal_chats WHERE chatId=?',chatId)) throw new Error('请在智能体终端中输入消息。')
    const chat = this.db.get('SELECT kind FROM chats WHERE id=?', chatId)
    if (!chat) throw new Error('会话已不存在。')
    const session = this.db.get('SELECT provider FROM agent_sessions WHERE chatId=?',chatId)
    const channel = this.db.get('SELECT botId FROM channel_chats WHERE chatId=?',chatId)
    const members = new Set(this.db.all('SELECT botId FROM members WHERE chatId=?',chatId).map(m => m.botId))
    const owner = channel?.botId || (chat.kind === 'direct' && members.values().next().value)
    if (!Array.isArray(mentionedBotIds) || mentionedBotIds.length > 100 ||
        mentionedBotIds.some(id => typeof id !== 'string' || !id || id.startsWith('agent:')))
      throw new Error('请重新选择要提及的 Bot。')
    const mentions = new Set(mentionedBotIds)
    const privateChat = !channel && chat.kind === 'direct'
    if (privateChat && (!owner || members.size !== 1)) throw new Error('此聊天的 Bot 已不可用。')
    const privateOwner = privateChat ? owner : null
    const actor = session && agentActor(this.db,session.provider)
    // Decide who owns this turn using only the current user's instruction.
    // Attachments, earlier turns, SOUL and tool deliveries cannot grant a private dispatch.
    let dispatchIntent
    if ((actor || privateOwner) && !sideChat && !delivery && !origin && !itemComment && !slash && !goalObjective && text) {
      const candidates = this.db.all('SELECT id,name FROM bots WHERE archived=0')
      const available = privateOwner ? candidates.filter(bot => bot.id!==privateOwner) : candidates
      const ownerName = actor?.name || candidates.find(bot => bot.id===privateOwner)?.name
      const intent = botDispatchIntent(required(text,200_000),available,mentionedBotIds,ownerName)
      if (intent.error) throw new Error(intent.error)
      if (intent.mode) {
        dispatchIntent = intent.chooseTargets ? {...intent,targetIds:available.map(bot => bot.id)} : intent
        if (!dispatchIntent.targetIds.length) throw new Error('当前没有可接单的 Bot。')
      }
    }
    const turnOwner = privateOwner || (dispatchIntent && actor?.id)
    if (turnOwner) recipients ??= [turnOwner]
    let references
    if (mentions.size) {
      if (slash || goalObjective || origin || delivery)
        throw new Error('请在普通消息中提及 Bot。')
      recipients ??= mentionedBotIds
      const addressedToOwner = turnOwner && Array.isArray(recipients) &&
        recipients.length === 1 && recipients[0] === turnOwner
      if (!addressedToOwner && (!Array.isArray(recipients) ||
          [...mentions].some(id => !recipients.includes(id)) || recipients.some(id => !mentions.has(id))))
        throw new Error('请单独将这条消息发送给所提及的 Bot。')
      if (turnOwner) {
        const settings = readAgentSettings(this.db)
        references = [...mentions].map(id => ({id,name:this.chatBot(id,settings).name}))
        recipients = [turnOwner]
      } else if (channel && recipients.includes(owner)) throw new Error('不能在 Bot 自己的聊天中提及它。')
    }
    if (dispatchIntent && actor && !mentions.size) {
      if (!Array.isArray(recipients) || !recipients.length || !recipients.every(id => id===actor.id || dispatchIntent.targetIds.includes(id)))
        throw new Error('请重新选择本轮派工的接单人。')
      recipients = [actor.id]
    }
    let bots
    let peerTargets=[]
    if (edit && chat.kind === 'group' && !recipients.length) {
      // An originally silent group post must stay silent even after a reply mode change.
      bots = []
    } else if (session) {
      const agentSettings = readAgentSettings(this.db)
      if (agentSettings.agents[session.provider]?.enabled === false) throw new Error('请先在设置中启用该智能体。')
      if (recipients == null || (Array.isArray(recipients) && recipients.length===1 && recipients[0]===actor.id)) bots = [actor]
      else {
        if (slash || goalObjective || !Array.isArray(recipients) || !recipients.length || recipients.length>100 ||
            recipients.some(id => typeof id !== 'string' || id.startsWith('agent:')))
          throw new Error('接收人必须属于当前会话。请重新选择要提及的 Bot。')
        bots = [...new Set(recipients)].map(id => this.chatBot(id,agentSettings))
      }
    } else {
      if (chat.kind==='group' && !channel && !delivery && !origin && !slash && !goalObjective && !itemComment)
        peerTargets=this.peerGroups.targets(chatId,recipients,this.botProfiles.groupMode(chatId))
      const localRecipients=peerTargets.length ? recipients.filter(id=>!peerTargets.some(m=>m.id===id)) : recipients
      bots = this.botProfiles.groupRecipients(chatId,recipients) ??
        (peerTargets.length && !localRecipients.length ? [] : this.members(localRecipients))
      const agentSettings = readAgentSettings(this.db)
      for (const bot of bots) this.chatBot(bot.id,agentSettings)
    }
    if (!nativeActions || typeof nativeActions !== 'object' || Array.isArray(nativeActions) ||
        Object.keys(nativeActions).some(id => !bots.some(bot => bot.id === id)))
      throw new Error('请将所选扩展发给对应的成员。')
    const extensionIdsByBot = new Map()
    for (const bot of bots) {
      if (!session && !members.has(bot.id) && (privateOwner || (!mentions.has(bot.id) && bot.id !== itemComment?.botId)))
        throw new Error('接收人必须属于当前会话。')
      if (this.accounts.updating?.has(bot.accountId))
        throw new Error('账号正在更新，请在更新完成后重试。')
      if (this.threadEdits.get(chatId + '/' + bot.id)?.terminalChatId)
        throw new Error('此 Claude 会话正在终端中运行，请先退出终端再从聊天发送。')
      if (this.threadEdits.has(chatId + '/' + bot.id)) throw new Error('原生会话正在更新，请稍后发送。')
      const selection = nativeActions[bot.id]
      if (selection !== undefined) {
        const ids = selection?.extensionIds
        if (!Array.isArray(ids) || ids.length > 32 ||
            ids.some(id => typeof id !== 'string' || !id || id.length > 8192 || id.includes('\0')))
          throw new Error('原生扩展选择无效。')
        if (ids.length && !this.adapters[this.db.account(bot.accountId).provider].composerActions)
          throw new Error('此成员的原生工具未提供所选扩展。')
        if (new Set(ids).size !== ids.length) throw new Error('原生扩展选择重复。')
        extensionIdsByBot.set(bot.id, ids.slice())
      }
    }
    const hasContent = attachmentIds.length || bots.length > 0 && bots.every(bot => extensionIdsByBot.get(bot.id)?.length)
    // Only the typed instruction above can select recipients or authorize a dispatch.
    const typed = text
    if (edit?.annotationSuffix) text = [text,edit.annotationSuffix.trimStart()].filter(Boolean).join('\n\n')
    if (annotations !== undefined) {
      if (slash || goalObjective || origin || delivery)
        throw new Error('请在普通消息中添加注释。')
      text = annotationMessage(text, annotations)
    }
    const message = hasContent && text === '' ? '' : required(text, 200_000)
    const mentionContext = references && ('当前对话由 ' + JSON.stringify(bots[0].name) +
      ' 负责。本轮提及的 Bot：' + JSON.stringify(references) + '。' +
      (dispatchIntent ? '' : '本轮由你直接回答。用户问“你是谁”时，请介绍你自己。不要转问其他 Bot 或声称已派工。'))
    const dispatchInstruction = dispatchIntent && ('本轮用户已授权 ' + dispatchIntent.mode +
      '。请使用派工工具交付任务，向接单者说明目标、已有成果和交付要求。' +
      (dispatchIntent.chooseTargets ? '从工具提供的 Bot 中选择合适的接单者。' : '接单者以本轮工具名单为准。') +
      '以工具回执为准。')
    if (expectedProjectCwd !== undefined && expectedProjectCwd !== chatProjectCwd(this.db,chatId))
      throw new Error('聊天工作目录已在其他窗口更改，请确认后重新发送。')
    const ordinaryGroup = chat.kind === 'group' && !slash && !goalObjective
    if (replyToMessageId !== null && (!ordinaryGroup || typeof replyToMessageId !== 'string' ||
        !this.db.get('SELECT 1 FROM messages WHERE chatId=? AND id=? AND publishSeq IS NOT NULL', chatId, replyToMessageId)))
      throw new Error('只能引用本群已发布的文字消息，请重新选择。')
    const imageIds = edit?.imageIds ?? [...new Set((annotations || []).map(item => item.imageId).filter(Boolean))]
    const inputMeta = JSON.stringify({
      ...(first && {draftDigest:first.digest}),
      ...(mentions.size && {mentionedBotIds}),
      ...(imageIds.length && {imageIds}),
      ...((annotations?.length || edit?.annotationSuffix) && {annotationLength:message.length - redact(typed.trim()).length}),
    })
    const audience = JSON.stringify([...bots,...peerTargets].map(b => b.id))
    if (edit) {
      // Keep the stable attachment owner and timeline anchor while replacing the turn.
      this.db.run(`UPDATE messages SET text=?,createdAt=?,recipients=?,publishSeq=NULL,replyToMessageId=NULL,
        nativeThreadId=NULL,inputMeta=? WHERE chatId=? AND id=?`,message,now,audience,inputMeta,chatId,messageId)
    } else this.db.run(
      'INSERT INTO messages(id,chatId,author,botId,name,text,createdAt,recipients,replyToMessageId,inputMeta) VALUES(?,?,?,?,?,?,?,?,?,?)',
      messageId,
      chatId,
      delivery ? (delivery.sender ? 'bot' : 'system') : 'user',
      delivery?.sender?.id || null,
      delivery ? (delivery.systemSender || delivery.sender?.name || 'BoTeam') : origin?.senderName || '我',
      message,
      now,
      audience,
      replyToMessageId,
      inputMeta,
    )
    if (sideChat) this.db.run('INSERT INTO panel_side_requests(chatId,requestId,messageId) VALUES(?,?,?)',chatId,sideChat.requestId,messageId)
    origin?.onEnqueued(messageId)
    // A desktop invitation inside a channel is local to BoTeam. Only the bound
    // Bot's channel turns may enter the history used for external group replies.
    const channelInvitation = Boolean(channel && (mentions.size || itemComment))
    let groupCutoff = null
    if (ordinaryGroup) {
      groupCutoff = message && !channelInvitation ? this.db.publishGroupMessage(chatId, messageId) : this.db.groupBoundary(chatId)
    }
    if (ordinaryGroup && !channel && !delivery && !origin && !itemComment)
      this.peerGroups.record(chatId,messageId,peerTargets,message,attachmentIds.length,imageIds)
    const attached = attachmentIds.length || imageIds.length ? this.attachments.claim({
      chatId, reuseMessageId:edit?.messageId, draftScope: itemComment ? 'item:' + itemComment.id : first?.scope,
      homeBotId: chat.kind === 'direct' ? owner : null, messageId, ids: attachmentIds, imageIds,
      imageScope: sideChat?.parentId || first?.scope || chatId,
    }) : null
    if (first?.scope.startsWith('draft:'))
      this.db.run('UPDATE attachments SET scope=? WHERE scope=? AND messageId IS NULL', chatId, first.scope)
    if (first?.scope) this.db.run(
      'UPDATE attachments SET scope=? WHERE scope=? AND (messageId IS NULL OR messageId=?)',
      'crop:'+chatId, 'crop:'+first.scope, messageId)

    const titleDescription = bots.length > 0 && !delivery && !slash && !goalObjective && beginChatTitle(this.db, chatId, messageId, bots, message, attached?.attachments)
    const prompt = [sideChat?.context, mentionContext, dispatchInstruction, slash ? slash.args : message, attached?.context].filter(Boolean).join('\n\n')
    this.db.run('UPDATE chats SET updatedAt=? WHERE id=?', now, chatId)
    const sharedDirect = !channel && chat.kind === 'direct' && (Boolean(sideChat) || bots.some(b => !members.has(b.id)) ||
      Boolean(this.db.get("SELECT 1 FROM tasks WHERE chatId=? AND json_extract(runSettings,'$.guestMention')=1 LIMIT 1", chatId)))
    const tasks = bots.map((bot) => {
      const account = this.db.account(bot.accountId),
        id = randomUUID(),
        replyId = randomUUID()
      this.db.run(
        'INSERT INTO messages(id,chatId,botId,author,name,text,createdAt,recipients,taskId) VALUES(?,?,?,?,?,?,?,?,?)',
        replyId,
        chatId,
        bot.id,
        'bot',
        bot.name,
        '',
        now,
        '[]',
        id,
      )
      const extensionIds = extensionIdsByBot.get(bot.id) || []
      const labels = nativeActions[bot.id]?.labels
      // Labels are for the transcript. Only catalog-validated IDs reach the native process.
      const extensionLabels = extensionIds.map((_, index) =>
        (Array.isArray(labels) && typeof labels[index] === 'string' &&
         redact(labels[index]).trim().slice(0, 160)) || '原生扩展')
      const guest = !bot.ordinary && !members.has(bot.id)
      const settings = { ...(delivery?.settings || this.composer.read(guest ? null : chatId, bot)),
        ...(guest && {guestMention:true}),
        ...(delivery?.permission && {permission:delivery.permission, planMode:false}),
        ...(origin?.permission != null && { permission: origin.permission,
          ...(this.adapters[account.provider]?.permissionModes?.includes('plan') && { planMode: origin.permission === 'plan' }) }),
        ...(slash && { slashCommand: slash.name }),
        ...(extensionIds.length && { extensionIds, extensionLabels }), ...(goalObjective && { goalObjective, planMode: false }) }
      this.db.run(
        `INSERT INTO tasks(id,chatId,botId,accountId,messageId,status,tool,createdAt,runSettings,groupCutoff,inherited)
        VALUES(?,?,?,?,?,'queued',?,?,?,?,0)`,
        id,
        chatId,
        bot.id,
        account.id,
        messageId,
        account.bin || account.provider,
        now,
        JSON.stringify(settings),
        groupCutoff,
      )
      delivery?.bind({id,replyId,messageId})
      if (itemComment) {
        if (itemVersion !== undefined && this.botProfiles.items.row(bot.id,itemComment.id).version !== itemVersion)
          throw new Error('事项已更新，请查看最新问题后再回复。')
        this.db.run('UPDATE tasks SET chatItemId=? WHERE id=?',itemComment.id,id)
        this.botProfiles.items.comment({botId:bot.id,itemId:itemComment.id,text:message,actor:'user',
          taskId:id,messageId,attachmentIds,submission:itemSubmission,askId:itemAskId,plain:itemPlain,requestKey:'comment:'+messageId})
      }
      return {
        titleDescription: bot.id === bots[0].id ? titleDescription : null,
        id, chatId, bot: { ...bot, model: settings.model, effort: settings.effort }, sharedDirect, channelInvitation,
        account, prompt, replyId, messageId, groupCutoff, guest, dispatchIntent,
        publishReview: chat.kind === 'group' && account.provider === 'codex' && slash?.action === 'review',
        permission: settings.permission, planMode: settings.planMode,
        extensionIds, goalObjective, slashCommand: slash?.action === 'extension' ? undefined : slash?.name,
        attachments: attached?.attachments || [], origin,
      }
    })
    return {messageId,tasks,delivery,orderedChatId:(session || sharedDirect || channelInvitation) && chatId}
  }
  activeNativeTurn(chatId, botId) {
    for (const [id,state] of this.running) {
      if (state.nativeActive && state.chatId === chatId && state.botId === botId)
        return this.taskRuns.get(id)
    }
  }
  claimNativeTurn(chatId, botId, signal) {
    signal.throwIfAborted()
    const key = chatId + '/' + botId
    const previous = this.nativeTurns.get(key) || Promise.resolve()
    const finished = Promise.withResolvers()
    // Even a cancelled waiter must leave later turns behind its predecessor.
    const tail = previous.then(() => finished.promise)
    this.nativeTurns.set(key,tail)
    tail.then(() => {
      if (this.nativeTurns.get(key) === tail) this.nativeTurns.delete(key)
    })
    return new Promise((resolve,reject) => {
      const abort = () => {
        finished.resolve()
        reject(signal.reason)
      }
      signal.addEventListener('abort',abort,{once:true})
      previous.then(() => {
        signal.removeEventListener('abort',abort)
        resolve(finished.resolve)
      })
    })
  }
  queueTask(task, after, independentLane = false) {
    // A review can inherit a checkout that an earlier review is waiting for.
    // Let each preflight acquire its checkout before joining the recipient's native FIFO.
    const key = task.chatId + '/' + (independentLane ? 'review:' + task.id : task.bot.id)
    const next = Promise.all([this.lanes.get(key),after]).then(async () => {
      if (this.closed) return
      // A second writer turn must not mutate the same checkout during its pending review.
      const pending = !independentLane && this.db.get(`SELECT r.reviewTaskId FROM group_reviews r JOIN tasks p ON p.id=r.parentTaskId
        WHERE p.chatId=? AND p.botId=? AND r.mode='review' AND r.stopped=0 AND r.resumeTaskId IS NULL
        AND r.parentTaskId<>? AND p.status='done' LIMIT 1`, task.chatId,task.bot.id,task.id)
      if (pending) await this.taskRuns.get(pending.reviewTaskId)
      return this.execute(task)
    })
    this.lanes.set(key,next)
    this.taskRuns.set(task.id,next)
    const cleanup = () => {
      if (this.taskRuns.get(task.id)===next) this.taskRuns.delete(task.id)
      if (this.lanes.get(key)===next) this.lanes.delete(key)
    }
    next.then(cleanup,cleanup)
    return next
  }
  async execute(task) {
    let { id, chatId, titleDescription, bot, account, prompt, replyId, messageId, groupCutoff, guest, sharedDirect, channelInvitation, dispatchIntent,
    publishReview, permission, planMode, extensionIds, goalObjective, slashCommand, attachments, origin, quotaResume } = task
    if (this.closed) return
    const quotaClaim = quotaResume && this.usageLimits.claim(id,quotaResume)
    if (quotaResume ? !quotaClaim : this.db.get('SELECT status FROM tasks WHERE id=?', id)?.status !== 'queued') return
    const quotaMemory = quotaClaim?.memory
    const parent = this.botDelegations.relation(id) || this.reviews.relation(id)
    if (parent && parent.parentTaskId!==id && parent.parentStatus==='quota') {
      this.db.run("UPDATE tasks SET status='waiting_parent' WHERE id=?",id)
      return
    }
    if (!quotaResume) this.usageLimits.supersede(chatId,bot.id,id)
    const controller = new AbortController()
    const state = { controller, chatId, botId:bot.id, accountId: account.id, approval: null, verified: false }
    this.running.set(id, state)
    const started = performance.now()
    this.db.transaction(() => {
      this.db.run("UPDATE tasks SET status='running',error='',completedAt=NULL WHERE id=?", id)
      if (quotaMemory) this.usageLimits.clearMemorySnapshot(id)
    })
    this.notify()
    let groupDirectory, releaseNativeTurn, serviceRelay
    let memoryTurn, recalledThread, setupHint='', completed=false
    let rawText = '',
      flushTimer,
      sawToolSinceLastSegment = false
    const previous = quotaResume && this.db.get('SELECT text,segments FROM messages WHERE id=?',replyId)
    const segments = previous?.segments ? JSON.parse(previous.segments) :
      previous?.text ? [{id:'prior',text:previous.text}] : []
    if (previous) { rawText=previous.text; sawToolSinceLastSegment=true }
    const segmentsFromPrior = segments.length
    const joinSegments = () => {
      if (!segments.length) return ''
      if (segments.length === 1) return segments[0].text
      let combined = segments[0].text
      for (let i = 1; i < segments.length; i++) {
        const piece = segments[i].text
        if (!piece) continue
        if (!combined) combined = piece
        else if (combined.endsWith('\n\n') || piece.startsWith('\n\n') || (combined.endsWith('\n') && piece.startsWith('\n')))
          combined += piece
        else if (combined.endsWith('\n') || piece.startsWith('\n'))
          combined += '\n' + piece
        else combined += '\n\n' + piece
      }
      return combined
    }
    const serializedSegments = () =>
      segments.length
        ? JSON.stringify(
            segments.map((s) => ({
              id: redact(String(s.id || '')).slice(0, 160),
              text: redact(s.text),
              ...(s.phase && { phase: redact(String(s.phase)).slice(0, 64) }),
            })),
          )
        : null
    const flushText = () => {
      if (!flushTimer) return
      clearTimeout(flushTimer)
      flushTimer = null
      this.db.run('UPDATE messages SET text=?,segments=? WHERE id=?', redact(rawText), serializedSegments(), replyId)
      if (!this.closed) this.notify()
    }
    try {
      if (isSystemAccount(account)) account = await this.accounts.current(account)
      if (account.status !== 'ready') {
        if (account.status === 'login' || account.loginState === 'signed-out') {
          throw authExpiredError(account.reason || '此账号登录已失效，请重新授权。')
        }
        throw new Error(account.reason || '此账号需要重新授权或无法隔离。')
      }
      const eventAnswer=await this.composioEvents.answer(task,account,controller.signal)
      if (eventAnswer) {
        if(eventAnswer!=='interrupted') notifyTask(this,id,'completed')
        return
      }
      const incoming=this.db.get('SELECT groupName,context FROM bot_peer_inbox WHERE taskId=?',id)
      if (incoming) {
        this.db.run('UPDATE tasks SET startedAt=? WHERE id=?',stamp(),id)
        await answerPeerQuestion(this,incoming,{...task,account},controller.signal)
        notifyTask(this,id,'completed')
        return
      }
      const side = this.db.get(`SELECT s.parentId,c.kind FROM panel_side_chats s JOIN chats c ON c.id=s.parentId
        WHERE s.chatId=?`,chatId)
      const relation = this.reviews.relation(id)
      const dispatch = this.botDelegations.relation(id)
      const botDelegation = dispatch?.parentTaskId===id ? null : dispatch
      const botContinuation = botDelegation?.resumeTaskId === id
      const memoryScope = {allowAutomatic:false}
      if (botDelegation && (botDelegation.stopped || botDelegation.parentStatus !== 'done'))
        throw new Error('发起派工的原任务已停止。')
      const delegatedTask = relation?.childId === id
      const isolatedReview = delegatedTask && relation.mode === 'review'
      const parallelWorker = delegatedTask && Boolean(relation.workerCwd)
      const separateSession = isolatedReview || (parallelWorker && Boolean(relation.detachedSession))
      const continuation = relation?.resumeTaskId === id
      if (relation && (relation.stopped || relation.parentStatus!=='done')) throw new Error('发起委派的任务已停止。')
      let boundThread = this.db.get('SELECT threadId,cwd,accountId FROM threads WHERE chatId=? AND botId=?', chatId, bot.id)
      let guestCwd = guest ? this.botProfiles.home(bot.id) : null
      // Pre-migration sessions retain their original native launch directory through its verified alias.
      if (guest && boundThread?.cwd === legacyBotFolder(this.root,bot.id)) guestCwd = boundThread.cwd
      if (guest && boundThread && boundThread.cwd !== guestCwd) {
        // A former group member's native session is pinned to its project checkout.
        // Keep its worktree and public transcript, and start the invited turn in the Bot's home.
        this.db.run('DELETE FROM threads WHERE chatId=? AND botId=?',chatId,bot.id)
        boundThread = null
      }
      const thread = separateSession && quotaResume ? {threadId:quotaResume.threadId,cwd:quotaResume.cwd,accountId:account.id} : !separateSession && boundThread
      if (!isolatedReview && boundThread && boundThread.accountId !== account.id) throw new Error('原生会话与绑定账号不符。')
      let cwd, baseCommit, quoteIds, delegationReports
      if (relation) {
        const recipient = this.composer.member(chatId,bot.id)
        if (recipient.accountId !== account.id) throw new Error('委派成员的账号已变更。')
      }
      if (isolatedReview || continuation) {
        const held = this.reviews.takeCheckout(id)
        if (held) groupDirectory = {release:held}
        cwd = await this.reviews.directory(relation)
        const tree = memberWorktree(this.db,chatId,relation.writerId)
        groupDirectory ??= {release:await leaseGroupCheckout(this,tree?.root || relation.leaseRoot || relation.canonicalCwd,controller.signal)}
        if (isolatedReview) {
          if (account.provider!=='codex' || permission!=='read-only') throw new Error('请使用只读 Codex 评审。')
          const base = relation.baseCommit ? '基准提交 '+relation.baseCommit+'。' : ''
          prompt = '请在当前写入者的工作目录做只读评审，包括已提交、暂存、未暂存和未跟踪的相关文件。'+base+'\n'+prompt
        } else {
          if (thread?.threadId!==relation.writerThreadId) throw new Error('无法恢复原会话。')
          const context = this.reviews.continuationContext(relation,prompt)
          prompt = context.prompt
          quoteIds = context.quoteIds
          delegationReports = context.reports
        }
      } else if (side?.kind === 'group') {
        const parentThread = this.db.get('SELECT cwd FROM threads WHERE chatId=? AND botId=?',side.parentId,bot.id)
        groupDirectory = await groupRunDirectory(this,{chatId:side.parentId,bot,thread:parentThread,permission,signal:controller.signal})
        cwd = groupDirectory.cwd
        if (boundThread && boundThread.cwd !== cwd) throw new Error('群成员的工作目录已更改，请重新打开侧边聊天。')
      } else if (!guest && this.db.get('SELECT kind FROM chats WHERE id=?',chatId).kind==='group') {
        groupDirectory = await groupRunDirectory(this,{chatId,bot,thread:boundThread,parallelWorker,permission,signal:controller.signal})
        if (parallelWorker && (groupDirectory.cwd !== relation.workerCwd ||
            (groupDirectory.branch ?? null) !== relation.workerBranch ||
            Boolean(groupDirectory.detachedSession) !== Boolean(relation.detachedSession)))
          throw new Error('接单成员的工作树已变更，请重新委派。')
        cwd = groupDirectory.cwd
        baseCommit = groupDirectory.baseCommit
      } else cwd = guest ? guestCwd : await this.ensureChatDirectory(chatId,bot)
      if (botContinuation) await this.botDelegations.verifyContinuation(botDelegation,thread,cwd,account.id)
      if (groupDirectory) releaseNativeTurn = await this.claimNativeTurn(chatId,bot.id,controller.signal)
      // Either queue can outlive a directory. Verify it again before starting the CLI.
      if (isolatedReview || continuation) await this.reviews.directory(relation)
      if (parallelWorker && relation.workerBranch)
        await resolveMemberWorktree(this,{chatId,botId:bot.id,expectedCwd:cwd,parallel:Boolean(relation.detachedSession)})
      controller.signal.throwIfAborted()
      if (origin?.validatePermission) {
        origin.checkAccess()
        await origin.validatePermission()
        controller.signal.throwIfAborted()
      }
      origin?.checkAccess()
      origin?.checkPermission()
      if (quotaResume && (thread?.threadId!==quotaResume.threadId || cwd!==quotaResume.cwd))
        throw new Error('原生会话或工作目录已变更，无法续跑原任务。')
      state.cwd=cwd
      state.threadId=thread?.threadId
      let nativeThreadId = thread?.threadId ?? null
      const seed = !goalObjective && !slashCommand && !publishReview && groupCutoff == null &&
        this.db.get(`SELECT seedMessageId FROM ${forkContextTable(bot)} WHERE chatId=? AND botId=?`, chatId, bot.id)?.seedMessageId
      const priorReply = seen => this.db.get(`SELECT m.id FROM messages m JOIN tasks t ON m.taskId=t.id
        WHERE m.chatId=? AND t.status='done' AND m.rowid<(SELECT rowid FROM messages WHERE id=?)
        ${seen ? 'AND m.rowid>(SELECT rowid FROM messages WHERE id=?) AND m.botId<>?' : ''}
        ORDER BY m.rowid DESC LIMIT 1`,chatId,messageId,...(seen ? [seen.messageId,seen.botId] : []))?.id
      const requestPrompt = prompt
      const withHistory = (through,seen) => directForkPrompt(this.db,this.attachments.dir,chatId,through,requestPrompt,'此前的聊天记录（从旧到新）',{seen,guest})
      const sharesDirectHistory = (bot.ordinary || guest || sharedDirect) && groupCutoff == null && !goalObjective && !slashCommand
      let turnSkills = []
      let ownServers = []
      const recoverSession = !quotaResume && !botContinuation && sharesDirectHistory && thread ? newId => {
        controller.signal.throwIfAborted()
        const through = priorReply()
        if (!through && this.db.get('SELECT 1 FROM chat_forks WHERE chatId=?',chatId))
          throw new Error('此原生分支的进程已退出，当前没有可用于恢复的本地聊天记录。')
        const restored = through ? withHistory(through) : requestPrompt
        if (!this.db.run(`UPDATE threads SET threadId=? WHERE chatId=? AND botId=? AND accountId=? AND threadId=?`,
          newId,chatId,bot.id,account.id,thread.threadId).changes) throw new Error('原生会话关联已更改。')
        this.event(id,through ? '已从本地聊天记录恢复上下文。' : '已重新启动本机智能体。')
        return bot.ordinary ? restored : botSkillPrompt(turnSkills,account.provider,this.botProfiles.runPrompt(bot,side?.parentId || chatId,setupHint ? setupHint+'\n\n'+restored : restored,memoryScope))
      } : undefined
      if (sharesDirectHistory) {
        // A resumed native thread already knows its own turns. Replay other participants'
        // completed exchanges since its last request, including co-invitees' replies to that request.
        const seen = thread && !seed && this.db.get(`SELECT t.messageId,t.botId FROM messages m JOIN tasks t ON t.id=m.taskId
          WHERE m.chatId=? AND m.botId=? AND t.status='done' AND m.rowid<(SELECT rowid FROM messages WHERE id=?)
          AND json_extract(t.runSettings,'$.slashCommand') IS NULL AND json_extract(t.runSettings,'$.goalObjective') IS NULL
          ORDER BY m.rowid DESC LIMIT 1`,chatId,bot.id,messageId)
        const through = seed || priorReply(seen)
        if (through) prompt = withHistory(through,seen)
      } else if (seed) prompt = directForkPrompt(this.db, this.attachments.dir, chatId, seed, prompt)
      if (groupCutoff != null) {
        prompt = groupPrompt(this.db, {
          chatId, bot: { ...bot, model: bot.model || account.model }, threadId: nativeThreadId,
          cutoff: groupCutoff, messageId, prompt, quoteIds, delegationReports,
        })
      }
      const delegationScope = {id,chatId,bot,account,cwd,baseCommit,permission,planMode,
        requireAllTargets:Boolean(dispatchIntent && !dispatchIntent.chooseTargets && dispatchIntent.targetIds.length > 1),
        leaseRoot:!baseCommit && groupDirectory?.release ? groupDirectory.leaseRoot : null,signal:controller.signal}
      const itemContext = !bot.ordinary && this.db.get(`SELECT chatItemId,
        json_extract(runSettings,'$.reviewItemWrites') AS reviewItemWrites FROM tasks WHERE id=?`,id)
      const linkedId = itemContext?.chatItemId
      if (!bot.ordinary && !origin && !botDelegation && !relation && !guest && !linkedId && !goalObjective &&
          !slashCommand && (!quotaResume || quotaMemory) && !channelInvitation && groupCutoff==null &&
          this.botProfiles.workspaceKind(chatId,bot.id)==='private' &&
          !this.db.get('SELECT 1 FROM channel_chats WHERE chatId=?',chatId)) {
        memoryScope.allowAutomatic=true
        memoryScope.taskId=id
        memoryScope.query=ownerText(this.db,chatId,messageId,bot.id)
        if (!quotaResume && memoryScope.query && !isReadOnlyItemRun({permission,planMode}))
          setupHint=this.botProfiles.soulSetup.instructions(bot.id,chatId,memoryScope.query)
      }
      const reviewDelegation = !side && !guest && !relation && !botDelegation && !origin && !slashCommand && !goalObjective && !linkedId
        ? groupCutoff != null ? this.reviews.tool(delegationScope) : this.botDelegations.tool(delegationScope,dispatchIntent?.targetIds,dispatchIntent?.mode)
        : undefined
      if (dispatchIntent && !(quotaResume && dispatch) && (!reviewDelegation || (!dispatchIntent.chooseTargets &&
          dispatchIntent.targetIds.some(target => !reviewDelegation.members.some(member => member.id===target)))))
        throw new Error('本次派工无法开始。请确认发起智能体支持派工，接单 Bot 已启用并支持所选操作。')
      if (botDelegation) {
        this.botDelegations.verifyActor(botDelegation,id,chatId,bot,account.id)
        if (botDelegation.childMode) prompt = this.botDelegations.workerPrompt(botDelegation,prompt)
      }
      state.nativeActive = true
      // Recovery can safely replay an interrupted preflight until this point.
      this.db.run('UPDATE tasks SET startedAt=? WHERE id=?',stamp(),id)
      if (!bot.ordinary) {
        if (this.botProfiles.isPaused(bot.id)) throw new Error('此 Bot 已暂停。')
        const turnMemory=this.botProfiles.turnMemory
        const memoryWritable=memoryScope.allowAutomatic && !isReadOnlyItemRun({permission,planMode}) &&
          (!quotaResume || !isReadOnlyItemRun(this.composer.read(chatId,bot)))
        // A plan collaboration mode alone need not restrict the native sandbox.
        memoryTurn=turnMemory.begin(bot.id,chatId,messageId,memoryScope.query,memoryWritable,
          {readOnly:isReadOnlyItemRun({permission})})
        if (quotaResume) {
          if (memoryWritable) turnMemory.resume(memoryTurn,quotaMemory)
        } else {
          // Continuations reuse native history and do not send a new recall snapshot.
          memoryScope.memoryInstructions=turnMemory.instructions(memoryTurn)
          if (setupHint) prompt=setupHint+'\n\n'+prompt
          prompt = this.botProfiles.runPrompt(bot,side?.parentId || chatId,prompt,{...memoryScope,threadId:thread?.threadId})
        }
        const home = this.botProfiles.home(bot.id)
        if (!slashCommand && !goalObjective) {
          try { turnSkills = (await botOwnSkills(home)).skills }
          catch (error) { this.event(id,'无法加载 Bot 的本地技能：' + redact(error.message).slice(0,240)) }
          prompt = botSkillPrompt(turnSkills,account.provider,prompt)
          if (!origin && !guest && ['codex','claude','antigravity'].includes(account.provider) && !isReadOnlyItemRun({permission,planMode})) {
            try {
              const config = this.botOwnTools.read(bot.id,home)
              if (config.active) {
                serviceRelay = await this.botServices.native(bot.id,config.servers,controller.signal)
                ownServers = serviceRelay.servers
              }
              else this.event(id,'Bot 工具文件已变更，请在此 Bot 的工具设置中确认。')
            } catch (error) { this.event(id,'无法加载此 Bot 的 MCP 工具：' + redact(error.message).slice(0,200)) }
          }
        }
      }
      let itemTool
      if (!bot.ordinary && !origin && !slashCommand && !goalObjective &&
          ['codex','claude','antigravity'].includes(account.provider)) {
        const items = this.botProfiles.items
        if (linkedId) {
          const item = items.get(bot.id,linkedId)
          if (item.chatId !== chatId) throw new Error('当前聊天中没有这个事项。')
          prompt = linkedItemPrompt(item,prompt,Boolean(botDelegation?.childMode || delegatedTask))
        }
        const itemCwd = await realpath(cwd)
        const readOnly = isReadOnlyItemRun({permission,planMode})
        const ownerPrivate = !guest && !relation && !botDelegation && !linkedId &&
          this.botProfiles.workspaceKind(chatId,bot.id) === 'private'
        itemTool = botItemTool(items, {botId:bot.id, chatId, taskId:id, replyId,
          canAccessOwnerChat:ownerPrivate ? target => this.botProfiles.workspaceKind(target,bot.id) === 'private' : undefined,
          attachFiles: readOnly ? undefined : (paths,record) => this.attachments.attachBotFiles({chatId,replyId,cwd:itemCwd},paths,record),
          readOnly:readOnly &&
            !(itemContext.reviewItemWrites && (isolatedReview || botDelegation?.childMode === 'review')),
          verify: () => {
            controller.signal.throwIfAborted()
            if (this.closed || !state.verified || !this.db.get(`SELECT 1 FROM tasks WHERE id=? AND botId=?
              AND chatId=? AND accountId=? AND verifiedKey<>'' AND status='running'`,id,bot.id,chatId,account.id))
              throw new Error('事项操作需要已核验的原生会话。')
          },
          notify: () => this.notify(),
        })
        if (!guest) {
          const verify=()=>{
            controller.signal.throwIfAborted()
            if (!state.verified || this.bot(bot.id).accountId !== account.id || !this.db.get(
              "SELECT 1 FROM tasks WHERE id=? AND botId=? AND chatId=? AND status='running' AND verifiedKey<>''",id,bot.id,chatId))
              throw new Error('服务操作需要已核验的原生会话。')
          }
          itemTool.companions=this.botServices.google.tool(bot.id,verify,controller.signal,{readOnly})
          if (ownerPrivate && !readOnly) {
            if(this.adapters[account.provider]?.answerPeerQuestion)
              itemTool.companions.push(this.botServices.webhooks.tool(bot.id,verify))
            const memoryTool=this.botProfiles.turnMemory.tool(memoryTurn,verify)
            if (memoryTool) {
              itemTool.companions.push(memoryTool)
              itemTool.instructions += '\n' + memoryTool.instructions
            }
            itemTool.companions.push(this.botServices.cards.tool({id,botId:bot.id,chatId,accountId:account.id,verify}))
            itemTool.instructions += '\n' + serviceCardInstructions
          }
        }
      }
      await this.adapters[account.provider].run({
        reviewDelegation, itemTool, ownServers,
        account,
        bot,
        chatId,
        cwd,
        // Old Claude transcripts retain the project key derived from this Bot's original launch path.
        legacyBotCwd: account.provider === 'claude' && thread && !bot.ordinary &&
          thread.cwd === legacyBotFolder(this.root,bot.id) ? thread.cwd : undefined,
        threadId: thread?.threadId || null,
        prompt:quotaResume ? 'Continue where you left off.' : prompt,
        slashCommand,
        publicReview: publishReview,
        permission,
        planMode,
        extensionIds,
        goalObjective:quotaResume ? undefined : goalObjective,
        attachments,
        titleRequest: titleDescription ? () => !this.closed && !controller.signal.aborted &&
          this.db.get('SELECT 1 FROM chat_title_requests WHERE chatId=? AND messageId=? AND botId=?',
            chatId, messageId, bot.id) && titleDescription : undefined,
        ...this.protections(account, permission),
        recoverSession,
        adoptFork: !quotaResume && account.provider === 'codex' && isSystemAccount(account) && thread && !relation && !botContinuation && !goalObjective && !slashCommand && !publishReview
          ? (parentId, childId) => {
            controller.signal.throwIfAborted()
            if (!state.verified || parentId !== thread.threadId || typeof childId !== 'string' ||
                !childId || childId.length > 512 || childId === parentId)
              throw new Error('原生会话关联不符。')
            this.db.transaction(() => {
              if (!this.db.run('UPDATE threads SET threadId=? WHERE chatId=? AND botId=? AND accountId=? AND threadId=? AND cwd=?',
                childId,chatId,bot.id,account.id,parentId,thread.cwd).changes) throw new Error('原生会话关联已更改。')
              this.db.run('UPDATE group_delivery SET threadId=? WHERE chatId=? AND botId=? AND threadId=?',childId,chatId,bot.id,parentId)
              this.event(id,'原 Codex 会话正由其他进程使用，已从原生历史创建分支并继续。')
            })
          } : undefined,
        sessionLifetime: separateSession ? undefined : this.lifetime.signal,
        signal: controller.signal,
        emit: (event) => {
          if (this.closed || controller.signal.aborted) return
          const val = typeof event.value === 'string' ? redact(event.value) : ''
          if (event.type === 'identity' && val.trim()) {
            if (event.key && event.key !== account.identity)
              throw new Error('原生运行身份与绑定账号不符。')
            state.verified = true
            this.db.run(
              'UPDATE tasks SET identity=?,verifiedKey=? WHERE id=?',
              val.slice(0, 300),
              redact(event.key || '').slice(0, 500),
              id,
            )
          } else {
            if (!state.verified) throw new Error('原生工具尚未核验运行身份，已停止执行。')
            switch (event.type) {
              case 'session':
                if (quotaResume && quotaResume.threadId!==val) throw new Error('原生工具没有恢复原会话。')
                state.threadId=val
                if (!separateSession) this.associateThread(chatId, bot.id, account.id, val, cwd)
                nativeThreadId = val
                break
              case 'title':
                applyNativeTitle(this.db, chatId, messageId, bot.id, event.value)
                break
              case 'goal':
                if (goalObjective && event.value?.objective === goalObjective)
                  this.db.run(`DELETE FROM ${goalTable(bot)} WHERE chatId=? AND botId=?`, chatId, bot.id)
                if (event.value?.status) this.event(id, '原生目标 · ' + event.value.status)
                break
              case 'text': {
                const chunk = String(event.value)
                if (chunk && !rawText) this.db.updateTurnStats(id, { ttftMs: Math.round(performance.now() - started) })
                const itemId = typeof event.itemId === 'string' && event.itemId ? event.itemId : null
                if (itemId) {
                  const segmentId = quotaResume ? 'continue-'+quotaResume.chain+'-'+segmentsFromPrior+'-'+itemId : itemId
                  let target = segments.at(-1)?.id === segmentId ? segments.at(-1) : null
                  if (!target) {
                    const existing = segments.find((s) => s.id === segmentId)
                    if (existing && !sawToolSinceLastSegment) target = existing
                    else {
                      target = { id: segmentId, text: '', ...(event.phase && { phase: event.phase }) }
                      segments.push(target)
                    }
                  } else if (event.phase && !target.phase) {
                    target.phase = event.phase
                  }
                  target.text += chunk
                } else if (!segments.length || sawToolSinceLastSegment) {
                  segments.push({ id: 'seg-' + segments.length, text: chunk, ...(event.phase && { phase: event.phase }) })
                } else {
                  segments.at(-1).text += chunk
                }
                sawToolSinceLastSegment = false
                rawText = joinSegments()
                if (!flushTimer) flushTimer = setTimeout(flushText, 65)
                return
              }
              case 'tool':
                if (event.kind === 'memoryReceipt' || event.kind === 'botContext') break
                if (event.kind !== 'meta' && segments.length > 0) sawToolSinceLastSegment = true
                this.event(id, val, { ...event, segment: segments.length })
                break
              case 'agentTranscript':
                saveAgentEntries(this.db, id, event)
                break
              case 'context':
                if (!isolatedReview) this.composer.recordContext(chatId, bot.id, event.value)
                break
              case 'turnStats':
              case 'metrics':
                this.composer.recordMetrics(chatId, bot.id, event.value, id)
                break
              case 'quota':
                this.composer.recordQuota(account.id, event.value)
                break
            }
          }
          this.notify()
        },
        approve: (request) => this.requestApproval(id, state, request),
        ask: (questions) => this.requestAnswers(id, state, questions),
      })
      if (!state.verified) throw new Error('工具未返回可核验的运行身份。')
      if (!controller.signal.aborted && !this.closed) {
        if (dispatchIntent && !this.db.get('SELECT 1 FROM bot_delegations WHERE parentTaskId=?',id))
          throw new Error('派工未送达。这一轮没有创建接单任务。请查看发起者的回复，补充说明后可以重新派发。')
        clearTimeout(flushTimer)
        flushTimer = null
        const text = redact(rawText)
        const savedSegments = serializedSegments()
        const publish = !channelInvitation && (groupCutoff != null || publishReview) && Boolean(text.trim())
        this.db.transaction(() => {
          this.db.run('UPDATE messages SET text=?,segments=?,nativeThreadId=? WHERE id=?', text, savedSegments, publish ? nativeThreadId : null, replyId)
          this.db.run("UPDATE tasks SET status='done',approval=NULL,completedAt=? WHERE id=?", stamp(), id)
          deliverItemCommentReply(this,id)
          if (goalObjective)
            this.db.run(`DELETE FROM ${goalTable(bot)} WHERE chatId=? AND botId=?`, chatId, bot.id)
          if (seed && nativeThreadId)
            this.db.run(`UPDATE ${forkContextTable(bot)} SET seedMessageId=NULL WHERE chatId=? AND botId=?`, chatId, bot.id)
          if (publish) this.db.publishGroupMessage(chatId, replyId)
          if (groupCutoff != null && nativeThreadId && !separateSession) {
            this.db.run(`INSERT INTO group_delivery(chatId,botId,threadId,throughSeq) VALUES(?,?,?,?)
              ON CONFLICT(chatId,botId,threadId) DO UPDATE SET throughSeq=max(throughSeq,excluded.throughSeq)`,
              chatId, bot.id, nativeThreadId, groupCutoff)
          }
        })
        completed=true
        recalledThread=nativeThreadId
        notifyTask(this, id, 'completed')
      }
    } catch (e) {
      if (!this.closed && !controller.signal.aborted) {
        if (e.code==='USAGE_LIMIT_REACHED' &&
            this.usageLimits.stop(task,state,e,this.botProfiles.turnMemory.snapshot(memoryTurn))) return
        const authExpired = isAuthExpiredError(e) ? 1 : 0
        const message = authExpired && isSystemAccount(account) ? nativeLoginMessage(account.provider) :
          redact(e.message || '原生工具执行失败。').slice(0, 1200)
        this.db.run("UPDATE tasks SET status='failed',approval=NULL,error=?,authExpired=?,completedAt=? WHERE id=?",
          message, authExpired, stamp(), id)
        notifyTask(this, id, 'failed')
      }
    } finally {
      flushText()
      state.approval?.resolve(false)
      if (memoryTurn) {
        try {
          const receipt=this.botProfiles.turnMemory.finish(memoryTurn,completed && !this.closed)
          if (receipt) this.event(id,receipt,{kind:'memoryReceipt',status:memoryTurn.status,memory:memoryTurn.receipt})
        }
        catch { if (!this.closed && memoryTurn.writable) this.event(id,'记忆文件未能安全更新，请检查 Bot 的文件和记忆维护记录。',{kind:'memoryReceipt',status:'failed'}) }
        if (!this.closed && memoryTurn.recoveredFiles?.length)
          this.event(id,'未核实的文件改动已保存在应用数据目录的 bot-profile-recovery 中，请在 7 天内核对。'+memoryTurn.recoveredFiles.join('、'))
        finishBotRecall(this.botProfiles,id,recalledThread,memoryTurn,completed)
        if (completed && setupHint && !this.closed)
          void this.accountOperation(this.botProfiles.soulSetup.afterTurn(bot.id,chatId,id)).catch(()=>{
            if (!this.closed) this.event(id,'暂未生成灵魂建议，稍后可在灵魂设置中重试。')
          })
      }
      releaseNativeTurn?.()
      serviceRelay?.close?.()
      this.reviews.finishDirectory(id,groupDirectory)
      // A preflight error can occur before the child claims its inherited lease.
      this.reviews.takeCheckout(id)?.()
      this.running.delete(id)
      if (!this.closed) {
        if (quotaResume && this.db.get("SELECT 1 FROM tasks WHERE id=? AND status='done'",id)) {
          this.reviews.recover(id)
          this.botDelegations.recover(id)
        }
        this.reviews.advance(id)
        this.botDelegations.advance(id)
        this.usageLimits.refresh()
        this.notify()
      }
    }
  }
  event(id, text, extra = {}) {
    const { agent, source, segment } = extra
    const summary = agentSummary(agent)
    if (summary) {
      this.db.run(
        "UPDATE tasks SET events=json_insert(events,'$[#]',json(?)) WHERE id=?",
        JSON.stringify({
          text: redact(text).slice(0, 2000),
          agent: summary,
          source,
          ...(Number.isInteger(segment) && { segment }),
          observedAt: Date.now(),
        }),
        id,
      )
      return
    }
    const callId = typeof extra.callId === 'string' && extra.callId ? redact(extra.callId).slice(0, 160) : undefined
    const entry = {
      text: redact(text).slice(0, 2000),
      agent: undefined,
      source,
      ...(typeof extra.kind === 'string' && extra.kind && { kind: extra.kind.slice(0, 40) }),
      ...(callId && { callId }),
      ...(extra.kind==='memoryReceipt' && extra.memory && {memory:extra.memory}),
      ...(extra.kind==='botContext' && {changed:extra.changed}),
      ...(typeof extra.status === 'string' && extra.status && { status: extra.status.slice(0, 32) }),
      ...(typeof extra.command === 'string' && extra.command && { command: redact(extra.command).slice(0, 800) }),
      ...(typeof extra.commandKind === 'string' && extra.commandKind && { commandKind: extra.commandKind.slice(0, 24) }),
      ...(Number.isInteger(extra.exitCode) && { exitCode: extra.exitCode }),
      ...(typeof extra.output === 'string' && extra.output && { output: redact(extra.output).slice(0, 3400) }),
      ...(typeof extra.path === 'string' && extra.path && { path: redact(extra.path).slice(0, 480) }),
      ...(Number.isInteger(extra.line) && extra.line > 0 && { line: extra.line }),
      ...(typeof extra.query === 'string' && extra.query && { query: redact(extra.query).slice(0, 240) }),
      ...(Array.isArray(extra.files) && extra.files.length > 0 && { files: extra.files.slice(0, 24) }),
      ...(typeof extra.label === 'string' && extra.label && { label: redact(extra.label).slice(0, 200) }),
      ...(typeof extra.detail === 'string' && extra.detail && { detail: redact(extra.detail).slice(0, 320) }),
      ...(Number.isInteger(segment) && { segment }),
    }
    if (callId) {
      const row = this.db.get('SELECT events FROM tasks WHERE id=?', id)
      if (row?.events) {
        const list = JSON.parse(row.events)
        const existingIndex = list.findIndex((item) => !item.agent && item.callId === callId)
        if (existingIndex >= 0) {
          const prior = list[existingIndex]
          list[existingIndex] = {
            ...prior,
            ...entry,
            segment: Number.isInteger(prior.segment) ? prior.segment : entry.segment,
            source: entry.source ?? prior.source,
          }
          this.db.run('UPDATE tasks SET events=? WHERE id=?', JSON.stringify(list), id)
          return
        }
      }
    }
    this.db.run(
      "UPDATE tasks SET events=json_insert(events,'$[#]',json(?)) WHERE id=?",
      JSON.stringify(entry),
      id,
    )
  }
  refreshSubagents(chatId) {
    if (typeof chatId !== 'string' || !chatId || chatId.length > 160) return
    const pending = this.subagentReads.get(chatId)
    if (pending) return pending
    const request = this.accountOperation(this.readSubagentArchives(chatId))
    this.subagentReads.set(chatId, request)
    return request.finally(() => this.subagentReads.delete(chatId))
  }
  async readSubagentArchives(chatId) {
    const dispatches = this.db.all(`SELECT t.id AS taskId,t.status AS taskStatus,t.accountId,e.agentId,e.text AS prompt,t.events,n.threadId,
        json_extract(a.info,'$.source') AS home
      FROM tasks t JOIN subagent_entries e ON e.taskId=t.id
      JOIN accounts a ON a.id=t.accountId AND a.provider='antigravity'
      JOIN threads n ON n.chatId=t.chatId AND n.botId=t.botId AND n.accountId=t.accountId
      WHERE t.chatId=? AND e.entryId='dispatch-prompt' AND e.role='user'
        AND substr(e.agentId,1,4)='agy:' AND json_extract(a.info,'$.managed')=1
      ORDER BY t.rowid DESC,e.rowid LIMIT 301`, chatId)
    if (dispatches.length > 300) return
    const groups = new Map()
    const byTask = new Map()
    for (const row of dispatches) {
      if (this.running.has(row.taskId)) continue // The live ACP adapter publishes its own archive updates.
      if (typeof row.home !== 'string' || !this.accounts.ownsProfile(row.home)) continue
      const [, parent, call] = row.agentId.split(':')
      if (!call || parent !== row.threadId) continue
      if (!byTask.has(row.taskId))
        byTask.set(row.taskId, new Map(JSON.parse(row.events).filter(event => event.agent).map(({ agent }) => [agent.id, agent])))
      const agent = byTask.get(row.taskId).get(row.agentId)
      if (
        !agent ||
        (!agent.nativeThreadId && ['errored', 'interrupted'].includes(agent.status)) ||
        (row.taskStatus === 'failed' && !agent.nativeThreadId)
      )
        continue
      const key = JSON.stringify([row.accountId, parent])
      if (!groups.has(key)) groups.set(key, { home: row.home, parent, dispatches: [] })
      groups.get(key).dispatches.push({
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
        const task = this.db.get('SELECT events FROM tasks WHERE id=? AND chatId=?', taskId, chatId)
        if (!task) continue
        const previous = JSON.parse(task.events).findLast(event => event.agent?.id === agentId)?.agent
        if (!previous || (previous.nativeThreadId && previous.nativeThreadId !== nativeThreadId)) continue
        const next =
          ['errored', 'interrupted'].includes(previous.status) ||
          (status === 'unconfirmed' && previous.status === 'completed')
            ? previous.status
            : status
        if (previous.status !== next || previous.nativeThreadId !== nativeThreadId || (model && previous.model !== model)) {
          const activity = agentActivity(agentId, next)
          this.event(taskId, activity.value, { agent: { ...previous, ...activity.agent, nativeThreadId, ...(model && { model }) } })
          changed = true
        }
        changed = saveAgentEntries(this.db, taskId, { agent: { id: agentId }, entries }) || changed
      }
    }
    if (changed) this.notify()
  }
  requestApproval(id, state, request) {
    if (this.closed || !state.verified || state.controller.signal.aborted || state.approval)
      return Promise.resolve(false)
    const approval = {
      id: randomUUID(),
      title: redact(request.title).slice(0, 250),
      detail: redact(request.detail).slice(0, 5000),
    }
    return this.awaitUser(id, state, approval)
  }
  requestAnswers(id, state, questions) {
    if (this.closed || !state.verified || state.controller.signal.aborted || state.approval ||
        !Array.isArray(questions) || !questions.length || questions.length > 8 ||
        questions.some(q => !q || q.isSecret || typeof q.id !== 'string' || !q.id || q.id.length > 200 ||
          typeof q.question !== 'string' || !q.question || (q.options && !Array.isArray(q.options))) ||
        new Set(questions.map(q => q.id)).size !== questions.length)
      return Promise.resolve(null)
    const normalized = questions.map(q => ({
      id: q.id, question: redact(q.question).slice(0, 2400), isOther: q.isOther === true,
      options: (q.options || []).slice(0,32).filter(o => typeof o?.label === 'string' && o.label)
        .map(o => ({ label: redact(o.label).slice(0, 300), description: redact(o.description || '').slice(0, 600) })),
    }))
    return this.awaitUser(id, state, { id: randomUUID(), kind: 'questions', questions: normalized })
  }
  awaitUser(id, state, approval) {
    const answer = new Promise((resolve) => {
      state.approval = { ...approval, resolve }
    })
    this.db.run(
      "UPDATE tasks SET status='approval',approval=? WHERE id=?",
      JSON.stringify(approval),
      id,
    )
    if (approval.kind !== 'questions') notifyTask(this, id, 'approval')
    this.notify()
    return answer
  }
  decide({ taskId, approvalId, allow }) {
    const state = this.running.get(taskId)
    if (
      !state?.approval ||
      state.approval.kind === 'questions' ||
      state.controller.signal.aborted ||
      state.approval.id !== approvalId ||
      typeof allow !== 'boolean'
    )
      throw new Error('此权限请求已结束。')
    const pending = state.approval
    state.approval = null
    this.db.run("UPDATE tasks SET status='running',approval=NULL WHERE id=?", taskId)
    this.event(taskId, (allow ? '已允许 · ' : '已拒绝 · ') + pending.title)
    pending.resolve(allow)
    this.notify()
  }
  answerQuestions({ taskId, requestId, answers }) {
    const state = this.running.get(taskId)
    const pending = state?.approval
    if (!pending || pending.kind !== 'questions' || pending.id !== requestId || state.controller.signal.aborted)
      throw new Error('此问题已结束。')
    const result = Object.create(null)
    for (const question of pending.questions) {
      const answer = answers && Object.hasOwn(answers, question.id) && answers[question.id]
      if (typeof answer !== 'string' || !answer.trim() || answer.length > 10000 ||
          (question.options.length && !question.isOther && !question.options.some(o => o.label === answer)))
        throw new Error('请回答原生工具提出的每个问题。')
      result[question.id] = { answers: [answer.trim()] }
    }
    state.approval = null
    this.db.run("UPDATE tasks SET status='running',approval=NULL WHERE id=?", taskId)
    this.event(taskId, '已回复原生工具的提问')
    pending.resolve(result)
    this.notify()
  }
  cancel(id) {
    if (!this.reviews.stop(id) && !this.botDelegations.stop(id) && !this.interruptTask(id)) throw new Error('此任务已结束。')
  }
  interruptTask(id) {
    const state = this.running.get(id)
    const result = this.db.run(
      `UPDATE tasks SET status='interrupted',approval=NULL,error='任务已停止。',completedAt=? WHERE id=? AND (status IN ${active} OR status IN ('waiting_parent','quota'))`,
      stamp(), id,
    )
    if (!result.changes) return false
    this.usageLimits.clearMemorySnapshot(id)
    this.usageLimits.refresh()
    state?.controller.abort()
    if (state?.approval) {
      state.approval.resolve(false)
      state.approval = null
    }
    this.notify()
    return true
  }
  close() {
    if (this.closed) return this.closing
    this.closed = true
    for (const release of this.reviews.heldCheckouts.values()) release()
    this.reviews.heldCheckouts.clear()
    this.schedules.close()
    this.botProfiles.maintenance.close()
    this.channels.close()
    this.botServices.close()
    this.panel.terminals.close()
    const idleSessions = closeWorkspaceAcpSessions(this.lifetime.signal)
    this.lifetime.abort()
    for (const { controller, approval } of this.running.values()) {
      controller.abort()
      approval?.resolve(false)
    }
    this.accounts.cancelAllLogins()
    const pending = [this.claudeTerminalSync.close(), ...this.peerGroups.close(), this.peers.close(), this.composioEvents.close(), ...this.usageLimits.close(), ...this.pendingAccounts, ...this.subscriptions.pending, ...this.lanes.values()]
    if (idleSessions) pending.push(idleSessions)
    if (pending.length) this.closing = Promise.allSettled(pending).then(() => this.db.db.close())
    else {
      this.db.db.close()
      this.closing = Promise.resolve()
    }
    return this.closing
  }
}
