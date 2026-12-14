import { storedAutomation } from './bot-shared-automations.mts'
import type { GroupReview } from '../shared/renderer-models.mts'
import type { AgentUpdates } from './agent-updates.mts'
import type { Database } from './database.mts'
import type { SectionUpdate, WorkspaceSection } from '../shared/workspace-sections.mts'
import type { WorkspaceData } from '../shared/workspace-updates.mts'
import type { Workspace } from './workspace.mts'
import { readAgentSettings } from './agent-settings.mts'
import { attachBotNotices } from './bot-turn-recall.mts'
import { attachEditState } from './message-edit.mts'
import { notificationSettings } from './notifications.mts'
import { splitSideChatState } from './side-chats.mts'
import { labelLegacySubagents } from './subagent-names.mts'

// Only projections that can be read independently of message and task history.
export function readWorkspaceSection(db: Database, updates: Pick<AgentUpdates, 'snapshot' | 'versionSnapshot'>,
  section: WorkspaceSection): SectionUpdate {
  switch (section) {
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

// Decode database rows once, then attach live state before partitioning side chats.
// Every window and full refresh gets the same public data contract.
export function workspaceSnapshot(ws: Workspace): WorkspaceData {
  const {db, adapters} = ws
  const state = db.snapshot()
  ws.botServices.cards.attach(state.tasks)
  ws.botServices.slack.attach(state.chats)
  ws.usageLimits.snapshot(state.tasks)
  const bots = ws.botProfiles.snapshot(state)
  attachBotNotices(ws.botProfiles,state)
  const sharedSetup = new Map(db.all<{botId: string; draft: string}>('SELECT botId,draft FROM bot_shared_automation')
    .map(row => [row.botId,storedAutomation(row.draft)]))
  for (const bot of bots) {
    const draft = sharedSetup.get(bot.id)
    if (draft) bot.sharedAutomation = draft
  }
  ws.peerGroups.snapshot(state)
  const groupReviews = db.all<GroupReview>(`SELECT r.chatId,r.parentTaskId,c.taskId AS reviewTaskId,c.detachedSession,c.unread,r.resumeTaskId,r.stopped,r.mode,
    p.botId AS writerId,t.botId AS reviewerId,t.status AS childStatus FROM group_reviews r
    JOIN group_review_children c ON c.delegationId=r.id
    JOIN tasks p ON p.id=r.parentTaskId JOIN tasks t ON t.id=c.taskId ORDER BY r.rowid,c.position`)
  const agentSettings = readAgentSettings(db)
  const terminalChats = new Set(db.all<{chatId: string}>('SELECT chatId FROM agent_terminal_chats').map(row => row.chatId))
  for (const chat of state.chats) if (terminalChats.has(chat.id)) chat.openMode = 'terminal'
  labelLegacySubagents(db, state.tasks, state.messages)
  const accounts = state.accounts.map(account => Object.assign(account, {
    bindingRevision: ws.bindingRevisions.get(account.id) || 0,
  }))
  ws.subscriptions.attach(accounts)
  attachEditState(state)
  const sideChats = splitSideChatState(db,state)
  return {
    ...state, accounts, bots, groupReviews, sideChats, agentSettings,
    botDelegations: ws.botDelegations.snapshot(),
    agentPermissionDefaults: Object.fromEntries(Object.keys(adapters).map(id => [id, ws.agentPermission(id, agentSettings)])),
    chatAgentPermissions: db.all('SELECT * FROM chat_agent_permissions'),
    notifications: notificationSettings(db),
    desktopNotificationsSupported: Boolean(ws.showNotification),
    permissionModes: Object.fromEntries(Object.entries(adapters).map(([name, adapter]) => [name, [...(adapter.permissionModes || ['default'])]])),
    channels: ws.channels.snapshot(),
    schedules: ws.schedules.snapshot(),
    nativeThreads: db.all('SELECT chatId,botId,threadId,cwd FROM threads'),
  }
}
