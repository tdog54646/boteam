import type { Awaitable } from '../shared/async-types.mts'
import type { BotProfileReplies } from './bot-types.mts'
import type { CommandCall, CommandName, CommandResult, Payload } from '../shared/ipc.mts'
import type { PanelMethod } from '../shared/panel-commands.mts'
import type { AccountOperations, WorkspaceResources } from './workspace-resources.mts'
import type { WorkspaceOptions } from './workspace-types.mts'
import type { WorkspaceData } from '../shared/workspace-updates.mts'
import type { ChatCreation } from '../shared/chat-commands.mts'
import type { Accounts } from './accounts.mts'
import type { AttachmentStore } from './attachments.mts'
import type { BotAvatarGeneration } from './bot-avatar-generation.mts'
import type { BotComposioEvents } from './bot-composio-events.mts'
import type { PluginHost } from './plugins/host.mts'
import type { BotOwnTools } from './bot-own-tools.mts'
import type { BotPeerGroups } from './bot-peer-groups.mts'
import type { BotPeers } from './bot-peers.mts'
import type { BotProfiles } from './bot-profiles.mts'
import type { BotServices } from './bot-services.mts'
import type { Channels } from './channels.mts'
import type { ChatFollowupSuggestions } from './chat-followup-suggestions.mts'
import type { ClaudeGatewayConnections } from './claude-gateway-connections.mts'
import type { ComposerSettings } from './composer.mts'
import type { Schedules } from './schedules.mts'
import type { UsageLimitRuns } from './usage-limit-runs.mts'
import type { WorkspacePanel } from './workspace-panel.mts'
import type { WindowContext } from './workspace-types.mts'
import { agentCatalog } from '../shared/agent-catalog.mts'
import { configureProviderAccounts } from './provider-accounts.mts'
import { saveAgentSettings } from './agent-settings.mts'
import { createBotTerminal } from './agent-terminal.mts'
import { sendItemComment } from './bot-item-turns.mts'
import { botOwnSkills, botOwnSkillsFolder } from './bot-own-skills.mts'
import { previewShareSkills } from './bot-share-skills.mts'
import { automationChoices, configureSharedSchedule } from './bot-shared-automations.mts'
import { forkConversation } from './chat-fork.mts'
import { chatActions, manageChat } from './chat-management.mts'
import { suggestChatTitle } from './chat-titles.mts'
import { controlQueue, steerTurn } from './turns/controls.mts'
import { editMessage } from './message-edit.mts'
import { redact } from './native.mts'
import { setNotificationSetting, syncNotificationLanguage } from './notifications.mts'
import { attachmentPreview } from './panel-files.mts'
import { profileStats } from './profile-stats.mts'
import { projectActions, manageProject, projectDirectories, projectWorktrees } from './projects.mts'
import { agentEntries } from './subagents.mts'

// The dispatcher composes the command capabilities. Keep domain requirements
// owned by the consuming operations and payloads owned by the public contract.
type Operation<K extends CommandName> = (payload: Payload<K>) => Awaitable<CommandResult<K>>
type CommandContext = Parameters<typeof controlQueue>[0] & AccountOperations & Pick<WorkspaceResources,'db'|'closed'|'lifetime'|'notify'|'notifySection'|'startup'> &
  Pick<WorkspaceOptions,'pickFiles'|'makeThumbnail'|'pickDirectory'|'openAntigravityInstall'|'installAntigravityCli'> &
  Parameters<typeof manageChat>[0] & Parameters<typeof manageProject>[0] & Parameters<typeof forkConversation>[0] &
  Parameters<typeof createBotTerminal>[0] & Parameters<typeof editMessage>[0] & Parameters<typeof sendItemComment>[0] &
  Parameters<typeof configureSharedSchedule>[0] & Parameters<typeof automationChoices>[0] & {
    taskAwake?: Pick<import('./task-awake.mts').TaskAwake, 'set'>
    accounts: Pick<Accounts, 'detect'|'import'|'login'|'remove'|'locateSystem'|'cancelLogin'|'terminals'>
    attachments: Parameters<typeof attachmentPreview>[0] & Pick<AttachmentStore,'pick'|'add'|'stageAnnotationImage'|'discardAnnotationImage'|'remove'|'thumbnail'|'annotationThumbnail'|'list'>
    avatarGeneration: Pick<BotAvatarGeneration,'capability'|'generate'|'cancel'>
    plugins: Pick<PluginHost,'store'|'actions'|'services'|'runtime'>
    botOwnTools: Pick<BotOwnTools,'read'|'save'>
    botProfiles: Pick<BotProfiles,'home'|'group'|'handle'>
    botServices: Pick<BotServices,'action'|'reconcile'> & {
      cards: Pick<BotServices['cards'],'answer'>
      slack: Pick<BotServices['slack'],'mirrorOwner'>
    }
    channels: Pick<Channels,'action'|'permissions'>
    providerUsage: Pick<import('./provider-usage/service.mts').ProviderUsage,'handle'|'list'>
    claudeGateways: Pick<ClaudeGatewayConnections,'test'|'save'|'remove'>
    composer: Pick<ComposerSettings,'setDefaultPermission'|'set'|'refresh'|'accountQuota'|'stopClaudePolling'>
    composioEvents: Pick<BotComposioEvents,'handle'>
    followupSuggestions: Pick<ChatFollowupSuggestions,'request'>
    panel: Pick<WorkspacePanel,'handle'>
    peerGroups: Pick<BotPeerGroups,'resolve'>
    peers: Pick<BotPeers,'list'|'view'|'offer'|'stop'|'revoke'|'pair'|'remove'|'roster'|'create'>
    schedules: Pick<Schedules,'handle'>
    usageLimits: Pick<UsageLimitRuns,'cancelAuto'|'resume'|'refresh'>
    agentLaunchAccount(provider: string, systemDefault?: boolean): Promise<string>
    botOptions(id:string,refresh:boolean): Awaitable<CommandResult<'botOptions'>>
    cancel(id:string): void
    createChat(p:ChatCreation): string
    refreshSubagents(id:string): Awaitable<CommandResult<'refreshSubagents'>>
    saveBot(p:Payload<'createBot'|'editBot'>,editing:boolean): Promise<string>
    send(p:Payload<'send'>): string
    enqueueMessage(p:Payload<'send'>,options:{pluginPage:Context}):string
    snapshot(): WorkspaceData
    decide: Operation<'approve'>
    sendSlash: Operation<'send'>
  } & {[K in 'answerQuestions'|'chooseDispatchFiles'|'composerActions'|'createAgentChat'|'createLocalAgentTerminal'|'editGroup'|
    'forkChat'|'removeBot'|'sendDraft'|'slashInfo'|'threadGoal']: Operation<K>}

export type WorkspaceResult<K extends CommandName> = K extends 'snapshot'
  ? WorkspaceData
  : K extends 'botRunPatrol' | 'botRunTidy' ? BotProfileReplies[K]
  : CommandResult<K>
type Context = Partial<WindowContext>
type Handlers = {
  [K in CommandName]?: (ws: CommandContext, payload: Payload<K>, context: Context) =>
    Awaitable<WorkspaceResult<K>>
}

function group<const K extends CommandName>(names: readonly K[]) {
  const keys = new Set<string>(names)
  return (call: CommandCall): call is Extract<CommandCall, [K, object]> => keys.has(call[0])
}

function isPanel(call: CommandCall): call is CommandCall<PanelMethod> {
  return call[0].startsWith('panel')
}

function isSchedule(call: CommandCall): call is CommandCall<Extract<CommandName, `schedule:${string}`>> {
  return call[0].startsWith('schedule:')
}

const isSession = group([
  'send', 'editMessage', 'composerActions', 'setComposerSettings', 'slashInfo', 'threadGoal',
  'refreshQuota', 'forkChat', 'forkChatInWorktree', 'panelSideChatSend',
])
const isProfile = group([
  'botHome', 'botSideChat', 'botReadPicture', 'botSetPicture', 'botFiles', 'botSaveFiles',
  'botQuickAddMemory', 'botMemoryFacts', 'botEditMemoryFact', 'botConfigure', 'botSetUnread',
  'botCreateGroup', 'botSetGroupReply', 'botRunPatrol', 'botRunTidy', 'botSetItem', 'botItemDetail',
  'botStartSuggestion', 'botDismissSuggestion', 'botSuggestionsSeen', 'botTidyHistory',
  'botUndoTidy', 'botPreviewSoul', 'botMemorySuggestions', 'botDecideMemory', 'botMemoryEvidence',
])
const isChannel = group([
  'channelBeginSetup', 'channelCancelSetup', 'channelSetAccess', 'channelSetBot', 'channelSave',
  'channelDisconnect', 'channelRemove', 'channelRefresh', 'channelGrantSender', 'channelPair',
])
const isProject = group(projectActions)
const isChat = group(chatActions)

// Operations in this table are awaited by Workspace.close() before it closes the database.
const tracked = {
  controlQueue, steerTurn,
  pluginNavigation: (ws,p) => ws.plugins.runtime.navigation(p),
  pluginPin: (ws,p) => ws.plugins.runtime.pin(p),
  pluginList: (ws,p) => ws.plugins.store.list(p),
  providerUsage: (ws, p) => ws.providerUsage.handle(p),
  providerUsageList: ws => ws.providerUsage.list(),
  botAvatarCapability: ws => ws.avatarGeneration.capability(),
  botAvatarGenerate: (ws, p, context) => ws.avatarGeneration.generate(p, context.window),
  botServices: (ws, p) => ws.botServices.action(p),
  botServiceCard: (ws, p) => ws.botServices.cards.answer(p),
  chatFollowupSuggestion: (ws, p) => ws.followupSuggestions.request(p),
  channelPermissionOptions: (ws, p) => ws.channels.permissions.options(p),
  channelSetPermission: (ws, p) => ws.channels.permissions.save(p),
  agentLaunchAccount: (ws, p) => ws.agentLaunchAccount(p.provider,p.systemDefault === true),
  createAgentChat: (ws, p) => ws.createAgentChat(p),
  pickAttachments: (ws, p, context) => ws.attachments.pick(p.scope, () => ws.pickFiles(context.window)),
  addAttachments: (ws, p) => ws.attachments.add(p.scope, p.files),
  stageAnnotationImage: (ws, p) => ws.attachments.stageAnnotationImage(p.scope, p.dataUrl),
  discardAnnotationImage: (ws, p) => ws.attachments.discardAnnotationImage(p.scope, p.id),
  removeAttachment: (ws, p) => ws.attachments.remove(p.scope, p.id),
  attachmentThumbnail: (ws, p) => ws.attachments.thumbnail(p.scope, p.id, ws.makeThumbnail),
  attachmentPreview: (ws, p) => attachmentPreview(ws.attachments, p, ws.makeThumbnail),
  projectWorktrees: (ws, p) => projectWorktrees(ws, p.projectId),
  setDefaultPermission: (ws, p) => ws.composer.setDefaultPermission(p),
  setComposerSettings: (ws, p) => ws.composer.set(p),
  composerActions: (ws, p) => ws.composerActions(p),
  slashInfo: (ws, p) => ws.slashInfo(p),
  forkChat: (ws, p) => ws.forkChat(p),
  forkChatInWorktree: (ws, p) => forkConversation(ws, p.chatId, { newWorktree: true, throughMessageId: p.throughMessageId }),
  threadGoal: (ws, p) => ws.threadGoal(p),
  refreshQuota: (ws, p) => ws.composer.refresh(p),
  settingsAccountQuota: (ws, p) => ws.composer.accountQuota(p),
  installAntigravityCli: ws => ws.installAntigravityCli(ws.lifetime.signal),
  detect: (ws, p) => ws.accounts.detect(p),
  claudeGatewayTest: (ws, p) => ws.claudeGateways.test(p),
  claudeGatewaySave: (ws, p) => ws.claudeGateways.save(p),
  claudeGatewayRemove: (ws, p) => ws.claudeGateways.remove(p),
  import: (ws, p) => ws.accounts.import(p),
  login: (ws, p, context) => ws.accounts.login(p, context.window),
  removeAccount: (ws, p) => ws.accounts.remove(p),
  botOptions: (ws, p) => ws.botOptions(p.accountId, p.refresh === true),
  createBot: (ws, p) => ws.saveBot(p, false),
  editBot: (ws, p) => ws.saveBot(p, true),
  editMessage: (ws, p) => editMessage(ws, p),
  detectAgents: ws => Promise.all(agentCatalog.map(async ({ id: provider }) => {
    const { bin, tmuxBin } = await ws.accounts.locateSystem(provider)
    return { provider, bin: bin || null, ...(provider === 'claude-agent-teams' && { teamPanes: Boolean(tmuxBin) }) }
  })),
} satisfies Handlers

const commands = {
  pluginDetail: (ws,p) => ws.plugins.store.detail(p),
  pluginActivity: (ws,p) => ws.plugins.store.activity(p),
  pluginReceipt: (ws,p) => ws.plugins.store.receipt(p),
  pluginRecover: (ws,p) => ws.plugins.store.recover(p),
  pluginDisable: (ws,p) => ws.plugins.store.disable(p),
  pluginConfigure: (ws,p) => ws.plugins.store.configure(p),
  pluginServices: (ws,p) => ws.plugins.services(p),
  pluginContributions: (ws,p,context) => ws.plugins.actions.menu(context,p),
  pluginAction: (ws,p,context) => ws.plugins.actions.run(context,p),
  botAvatarCancel: (ws, p, context) => ws.avatarGeneration.cancel(p, context.window),
  botItemComment: (ws, p) => sendItemComment(ws, p),
  botConfigureSharedSchedule: (ws, p) => configureSharedSchedule(ws, p),
  botShareAutomationChoices: (ws, p) => automationChoices(ws, p.id),
  botShareSkillChoices: (ws, p) => previewShareSkills(ws.botProfiles.home(p.id)),
  botOwnSkills: (ws, p) => botOwnSkills(ws.botProfiles.home(p.id)),
  botOwnTools: (ws, p) => ws.botOwnTools.read(p.id, ws.botProfiles.home(p.id)),
  botComposioEvents: (ws, p) => ws.composioEvents.handle(p),
  botPeerList: ws => ws.peers.list(),
  botPeerSettings: ws => ws.peers.view(),
  botPeerOffer: (ws, p) => ws.peers.offer(p),
  botPeerStop: ws => ws.peers.stop(),
  botPeerRevoke: (ws, p) => ws.peers.revoke(p.id),
  botPeerPair: (ws, p) => ws.peers.pair(p),
  botPeerRemove: (ws, p) => ws.peers.remove(p.id),
  botPeerRoster: (ws, p) => ws.peers.roster(p.id),
  botPeerCreate: (ws, p) => ws.peers.create(p),
  createBotTerminal: (ws, p) => createBotTerminal(ws, p.chatId),
  createLocalAgentTerminal: (ws, p) => ws.createLocalAgentTerminal(p),
  snapshot: ws => ws.snapshot(),
  profileStats: ws => profileStats(ws.db),
  agentTranscript: (ws, p) => agentEntries(ws.db, p),
  refreshSubagents: (ws, p) => ws.refreshSubagents(p.chatId),
  suggestChatTitle: (ws, p) => suggestChatTitle(ws.db, p.chatId),
  chatDirectories: (ws, p) => ws.chatDirectories(p.chatId),
  pickDirectory: (ws, _, context) => ws.pickDirectory(context.window),
  getAnnotationImageThumbnail: (ws, p) => ws.attachments.annotationThumbnail(p.scope, p.id, ws.makeThumbnail),
  listAttachments: (ws, p) => ws.attachments.list(p.scope),
  projectDirectories: (ws, p) => projectDirectories(ws, p.projectId),
  openAntigravityInstall: ws => ws.openAntigravityInstall(),
  cancelLogin: (ws, p, context) => ws.accounts.cancelLogin(p, context.window),
  syncNotificationLanguage: (ws, p) => syncNotificationLanguage(ws.db, p.language),
  removeBot: (ws, p) => ws.removeBot(p),
  editGroup: (ws, p) => ws.editGroup(p),
  approve: (ws, p) => ws.decide(p),
  answerQuestions: (ws, p) => ws.answerQuestions(p),
  chooseDispatchFiles: (ws, p) => ws.chooseDispatchFiles(p),
  cancelUsageLimitContinue: (ws, p) => ws.usageLimits.cancelAuto(p.taskId, p.endedAt),
  continueUsageLimit: (ws, p) => ws.usageLimits.resume(p.taskId, false, p.endedAt, p.switchTo, p.enableAuto),
  cancel: (ws, p) => ws.cancel(p.taskId),
  botSetOwnTool(ws, p) {
    const saved = ws.botOwnTools.save(p.id, ws.botProfiles.home(p.id), p)
    ws.botServices.reconcile(p.id, saved)
    return saved
  },
  async botRevealSkills(ws, p) {
    const directory = await botOwnSkillsFolder(ws.botProfiles.home(p.id))
    await ws.revealProjectDirectory?.(directory)
    return directory
  },
  setViewedChat(ws, p, context) {
    if (!context.window) return
    if (context.viewedChatId !== p.chatId) {
      ws.plugins.actions.forget(context)
      ws.plugins.runtime.leaveChat(context)
    }
    context.viewedChatId = typeof p.chatId === 'string' && p.chatId.length <= 120 ? p.chatId : null
    if (context.viewedChatId && context.window.isFocused() && ws.db.run(
      'UPDATE chat_organization SET unread=0 WHERE chatId=? AND unread=1', context.viewedChatId).changes) ws.notifySection('chatFlags')
  },
  async configureProviderAccounts(ws, p) {
    const settings = configureProviderAccounts(ws.db,p)
    ws.usageLimits.refresh()
    if (p.action === 'claudeUsage' && !settings.claudeUsage) ws.composer.stopClaudePolling()
    if (p.action === 'select' && (p.provider==='claude' || p.provider==='antigravity') &&
        (p.terminals ?? settings.running[p.provider])==='restart') {
      const active = [...ws.accounts.terminals].filter(t=>t.provider===p.provider && t.accountId!==p.accountId)
      await Promise.all(active.map(t=>t.restart?.(p.accountId,p.terminals==='restart')))
    }
    ws.notify()
    return settings
  },
  setAgentSettings(ws, p) {
    const settings = saveAgentSettings(ws.db, p)
    if ('autoContinueUsageLimits' in p) ws.usageLimits.refresh()
    ws.notify()
    return settings
  },
  setTaskAwake(ws, p) {
    if (!ws.taskAwake) throw new Error('当前设备不支持保持唤醒。')
    ws.taskAwake.set(p?.enabled)
  },
  setNotificationSetting(ws, p) {
    setNotificationSetting(ws.db, p)
    ws.notifySection('notifications')
  },
  finishOnboarding(ws) {
    ws.db.run("INSERT OR REPLACE INTO settings VALUES ('onboarded','yes')")
    ws.notify()
  },
  note(ws, p) {
    ws.db.account(p.id)
    ws.db.run('UPDATE accounts SET note=? WHERE id=?', redact(p.note || '').slice(0, 1000), p.id)
    ws.notify()
  },
  createChat(ws, p) {
    if (p.kind !== 'agent') return ws.createChat(p)
    if (!p.provider) throw new Error('请选择支持聊天的智能体。')
    return ws.accountOperation(ws.createAgentChat(p))
  },
  createChatSection(ws, p) {
    return p.projectId === undefined
      ? ws.accountOperation(manageChat(ws, 'createChatSection', p))
      : manageProject(ws, 'createChatSection', p)
  },
} satisfies Handlers

type Group<G> = G extends (call: CommandCall) => call is (infer T extends CommandCall) ? T[0] : never
export type WorkspaceCommand = keyof typeof tracked | keyof typeof commands
  | Group<typeof isProfile | typeof isChannel | typeof isProject | typeof isChat | typeof isSchedule>
  | Exclude<PanelMethod, 'panelFileMenu' | 'panelOpenEditor'> | 'send' | 'sendDraft'

// Preserve the relationship between method and payload at the dynamic lookup.
function handler<K extends CommandName>(table: Handlers, ws: CommandContext, [method, payload]: CommandCall<K>, context: Context) {
  return table[method]?.(ws, payload, context)
}

export async function dispatchWorkspaceCommand(ws: CommandContext, call: CommandCall, context: Context) {
  const [method, p] = call
  if (ws.startup && method !== 'snapshot') await ws.startup
  if (ws.closed) throw new Error('工作台已关闭。')
  if (typeof method !== 'string') throw new Error('不支持的工作台操作。')
  if (isSession(call) && 'chatId' in p && typeof p.chatId === 'string') {
    const missing = ws.db.get<{ provider: string }>(`SELECT s.provider FROM agent_sessions s
      LEFT JOIN accounts a ON a.provider=s.provider AND a.identity='native:' || s.provider
      WHERE s.chatId=? AND a.id IS NULL AND NOT EXISTS(SELECT 1 FROM agent_terminal_chats t WHERE t.chatId=s.chatId)`, p.chatId)
    if (missing) {
      await ws.accountOperation(ws.agentLaunchAccount(missing.provider))
      if (ws.closed) throw new Error('工作台已关闭。')
    }
  }
  if (Object.hasOwn(tracked, method)) return ws.accountOperation(handler(tracked, ws, call, context))
  if (Object.hasOwn(commands, method)) return handler(commands, ws, call, context)
  if (method === 'botCreateGroup' && p.remoteBots !== undefined) {
    const remotes = await ws.peerGroups.resolve(null, p.remoteBots, p.members)
    ws.lifetime.signal.throwIfAborted()
    const id = ws.botProfiles.group(p, remotes)
    ws.notify()
    return id
  }
  if (isProfile(call)) return ws.botProfiles.handle(...call)
  if (isChannel(call)) return ws.channels.action(...call, context.window)
  if (isProject(call)) return manageProject(ws, ...call)
  if (isChat(call)) return ws.accountOperation(manageChat(ws, ...call))
  if (isPanel(call)) return ws.accountOperation(ws.panel.handle(...call, context.terminals))
  if (isSchedule(call)) return ws.accountOperation(ws.schedules.handle(...call))
  if (method === 'send' || method === 'sendDraft') {
    if (p.replyToMessageId != null) throw new Error('群聊已移除消息引用。')
    if ('pluginSelections' in p && p.pluginSelections!==undefined && (method==='sendDraft' || p.slash!=null))
      throw new Error('插件工具仅支持已有私聊中的普通消息。')
    if (method === 'sendDraft') return ws.accountOperation(ws.sendDraft(p))
    if (p.slash != null) return ws.accountOperation(ws.sendSlash(p))
    const messageId = p.pluginSelections===undefined ? ws.send(p) : ws.enqueueMessage(p,{pluginPage:context})
    ws.botServices.slack.mirrorOwner(p.chatId, messageId)
    return messageId
  }
  throw new Error('不支持的工作台操作。')
}
