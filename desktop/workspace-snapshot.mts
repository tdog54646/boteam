import { attachMemberDeliveries } from './delivery-ranges.mts'
import { attachWorkerProgress } from './workers/views.mts'
import { pluginRevision } from './plugins/schema.mts'
import { attachDispatchReceipts } from './dispatch-files.mts'
import { hideContinuations } from './queries/delegations.mts'
import { storedAutomation } from './bot-shared-automations.mts'
import type { Chat, GroupReview } from '../shared/renderer-models.mts'
import type { AgentUpdates } from './agent-updates.mts'
import type { Database, ListingScope } from './database.mts'
import type { SectionUpdate, WorkspaceSection } from '../shared/workspace-sections.mts'
import type { WorkspaceData } from '../shared/workspace-updates.mts'
import type { WorkspaceResources } from './workspace-resources.mts'
import type { WorkspaceOptions } from './workspace-types.mts'
import type { TurnScheduler } from './turns/scheduler.mts'
import type { BotServices } from './bot-services.mts'
import type { BotProfiles } from './bot-profiles.mts'
import type { BotPeerGroups } from './bot-peer-groups.mts'
import type { BotDelegations } from './bot-delegations.mts'
import type { Accounts } from './accounts.mts'
import type { AccountSubscriptions } from './account-subscriptions.mts'
import type { UsageLimitRuns } from './usage-limit-runs.mts'
import type { Schedules } from './schedules.mts'
import type { Channels } from './channels.mts'
import { readProviderAccounts } from './provider-accounts.mts'
import { readAgentSettings } from './agent-settings.mts'
import { attachBotNotices } from './bot-turn-recall.mts'
import { attachEditState } from './message-edit.mts'
import { notificationSettings } from './notifications.mts'
import { splitSideChatState } from './side-chats.mts'
import { labelLegacySubagents } from './subagent-names.mts'

type SnapshotContext = Pick<WorkspaceResources,'db'|'adapters'|'bindingRevisions'> &
  Pick<WorkspaceOptions,'showNotification'> & Pick<TurnScheduler,'queued'|'running'> & {
    botProfiles: Pick<BotProfiles,'snapshot'> & Parameters<typeof attachBotNotices>[0]
    botServices: {cards: Pick<BotServices['cards'],'attach'>; slack: Pick<BotServices['slack'],'attach'>}
    botDelegations: Pick<BotDelegations,'snapshot'>
    channels: Pick<Channels,'snapshot'>
    peerGroups: Pick<BotPeerGroups,'snapshot'>
    taskAwake?: { status: NonNullable<WorkspaceData['taskAwake']> }
    schedules: Pick<Schedules,'snapshot'>
    subscriptions: Pick<AccountSubscriptions,'attach'>
    accounts: Pick<Accounts,'terminals'>
    usageLimits: Pick<UsageLimitRuns,'snapshot'>
    agentPermission(provider: string, settings: ReturnType<typeof readAgentSettings>): string
  }

// Only projections that can be read independently of message and task history.
export function readWorkspaceSection(db: Database, updates: Pick<AgentUpdates, 'snapshot' | 'versionSnapshot'>,
  section: WorkspaceSection, taskAwake?: WorkspaceData['taskAwake']): SectionUpdate {
  switch (section) {
    case 'plugins': return { section, pluginRevision: pluginRevision(db) }
    case 'taskAwake': return { section, taskAwake }
    case 'notifications': return { section, notifications: notificationSettings(db) }
    case 'composerSettings': return { section, composerSettings: db.composerSettings() }
    case 'installations': return { section, agentUpdates: updates.snapshot(), agentVersions: updates.versionSnapshot() }
    case 'chatFlags': {
      const chats = db.all<{ id: string; pinned: number; unread: number }>(
        `SELECT o.chatId AS id,o.pinned,o.unread FROM chat_organization o WHERE (o.pinned OR o.unread)
        AND NOT EXISTS (SELECT 1 FROM panel_side_chats s WHERE s.chatId=o.chatId)`)
        .map(row => ({ id: row.id, pinned: Boolean(row.pinned), unread: Boolean(row.unread) }))
      const unreadReviews = db.all<{ taskId: string }>('SELECT taskId FROM group_review_children WHERE unread=1')
        .map(row => row.taskId)
      return { section, chats, unreadReviews }
    }
  }
}

type TurnData = ReturnType<Database['history']> & {chats: Chat[]}

function attachTurns(ws: SnapshotContext, state: TurnData) {
  for (const task of state.tasks) {
    const queued = ws.queued.get(task.id)
    if (task.status==='queued' && queued) task.queue = {key:queued.key,paused:!!queued.resume,editable:!!queued.task.interactive?.editable}
    const steer = ws.running.get(task.id)?.steer
    if (task.status==='running' && steer && !steer.busy) task.steerKey = steer.key
  }
  ws.botServices.cards.attach(state.tasks)
  attachWorkerProgress(ws.db,state.tasks)
  attachMemberDeliveries(ws.db,state.tasks)
  ws.usageLimits.snapshot(state.tasks)
  attachBotNotices(ws.botProfiles,state)
  ws.peerGroups.snapshot(state)
  labelLegacySubagents(ws.db,state.tasks,state.messages)
  attachEditState(state)
}

// Paging has no need for the account, project or Bot directory. Use exactly
// the same decoding, authorization metadata and live decorations as a snapshot.
export function workspaceHistory(ws: SnapshotContext, scope: ListingScope) {
  const rows = ws.db.history(scope)
  attachTurns(ws,{...rows,chats:[]})
  hideContinuations(ws.db,rows.messages)
  return rows
}

// Decode database rows once, then attach live state before partitioning side chats.
// Every window and full refresh gets the same public data contract.
export function workspaceSnapshot(ws: SnapshotContext, scope?: ListingScope): WorkspaceData {
  const {db, adapters} = ws
  const providerAccounts = readProviderAccounts(db)
  providerAccounts.terminals = Array.from(ws.accounts.terminals,({provider,accountId,chatId})=>({provider,accountId,chatId}))
  const state = db.snapshot(scope,providerAccounts.selected)
  ws.botServices.slack.attach(state.chats)
  const bots = ws.botProfiles.snapshot(state)
  attachTurns(ws,state)
  if (scope) hideContinuations(db,state.messages)
  const sharedSetup = new Map(db.all<{botId: string; draft: string}>('SELECT botId,draft FROM bot_shared_automation')
    .map(row => [row.botId,storedAutomation(row.draft)]))
  for (const bot of bots) {
    const draft = sharedSetup.get(bot.id)
    if (draft) bot.sharedAutomation = draft
  }
  const groupReviews = db.all<GroupReview>(`SELECT r.chatId,r.parentTaskId,c.taskId AS reviewTaskId,c.detachedSession,c.unread,r.resumeTaskId,r.stopped,coalesce(r.purpose,r.mode) AS mode,
    nullif(l.reason,'') AS selectionReason,CASE WHEN l.kind='handoff' THEN t.verifiedKey<>'' END AS handoffAccepted,
    (r.mode='task' AND (c.branch IS NOT NULL OR EXISTS(SELECT 1 FROM member_worktrees w
       WHERE w.chatId=r.chatId AND w.botId=t.botId AND w.gitDir IS NOT NULL))) AS deliveryTree,
    p.botId AS writerId,t.botId AS reviewerId,t.status AS childStatus FROM group_reviews r
    JOIN group_review_children c ON c.delegationId=r.id
    JOIN tasks p ON p.id=r.parentTaskId JOIN tasks t ON t.id=c.taskId LEFT JOIN collaboration_turns l ON l.taskId=t.id ORDER BY r.rowid,c.position`)
  const botDelegations = ws.botDelegations.snapshot()
  attachDispatchReceipts(db,[...botDelegations,...groupReviews])
  const agentSettings = readAgentSettings(db)
  agentSettings.providerAccounts = providerAccounts
  const terminalChats = new Set(db.all<{chatId: string}>('SELECT chatId FROM agent_terminal_chats').map(row => row.chatId))
  for (const chat of state.chats) if (terminalChats.has(chat.id)) chat.openMode = 'terminal'
  const accounts = state.accounts.map(account => Object.assign(account, {
    bindingRevision: ws.bindingRevisions.get(account.id) || 0,
  }))
  ws.subscriptions.attach(accounts)
  const sideChats = splitSideChatState(db,state)
  return {
    ...state, accounts, bots, groupReviews, sideChats, agentSettings, pluginRevision: pluginRevision(db),
    botDelegations,
    agentPermissionDefaults: Object.fromEntries(Object.keys(adapters).map(id => [id, ws.agentPermission(id, agentSettings)])),
    chatAgentPermissions: db.all('SELECT * FROM chat_agent_permissions'),
    ...(ws.taskAwake && { taskAwake: ws.taskAwake.status }),
    notifications: notificationSettings(db),
    desktopNotificationsSupported: Boolean(ws.showNotification),
    permissionModes: Object.fromEntries(Object.entries(adapters).map(([name, adapter]) => [name, [...(adapter.permissionModes || ['default'])]])),
    channels: ws.channels.snapshot(),
    schedules: ws.schedules.snapshot(),
    nativeThreads: db.all('SELECT chatId,botId,threadId,cwd FROM threads'),
  }
}
