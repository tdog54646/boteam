import type { WorkspaceResources } from './workspace-resources.mts'
import { readBotConfig } from './bot-config.mts'
import type { WorkspaceOptions, DesktopNotification } from './workspace-types.mts'
import type { CommandArgs, NotificationKind } from '../shared/ipc.mts'
import type { Database } from './database.mts'

type NotificationContext = Pick<WorkspaceResources, 'db' | 'closed'> &
  Pick<WorkspaceOptions, 'isChatVisible' | 'showNotification'>

const types: NotificationKind[] = ['completed', 'failed', 'approval', 'question', 'schedule']

export function notificationSettings(db: Database) {
  const values = new Map(db.all<{ key: string; value: string | null }>("SELECT key,value FROM settings WHERE key LIKE 'notification.%'").map(row => [row.key, row.value]))
  return Object.fromEntries(types.map(type => [type, values.get('notification.' + type) === 'on']))
}

export function setNotificationSetting(db: Database, { type, enabled }: CommandArgs<'setNotificationSetting'>) {
  if (!types.includes(type) || typeof enabled !== 'boolean') throw new Error('通知选项无效。')
  db.run('INSERT OR REPLACE INTO settings VALUES(?,?)', 'notification.' + type, enabled ? 'on' : 'off')
}

export function syncNotificationLanguage(db: Database, language: string) {
  if (!['en', 'zh-CN'].includes(language)) throw new Error('界面语言无效。')
  db.run(`INSERT INTO settings VALUES('notification.language',?) ON CONFLICT(key)
    DO UPDATE SET value=excluded.value WHERE settings.value IS NOT excluded.value`, language)
}

export function deliverNotification(workspace: NotificationContext, type: NotificationKind, detail: Pick<DesktopNotification, "status" | "name" | "chatId">, botId?: string | null) {
  if (!workspace.showNotification || workspace.closed) return
  if (workspace.db.get<{ value: string | null }>('SELECT value FROM settings WHERE key=?', 'notification.' + type)?.value !== 'on') return
  if (botId) {
    const row = workspace.db.get<{ config: string }>('SELECT config FROM bot_profiles WHERE botId=?',botId)
    const preferences = row && readBotConfig(row.config).notifications
    if (preferences?.muted || (detail.status !== 'question' && preferences?.[detail.status] === false)) return
  }
  const language = workspace.db.get<{ value: string | null }>("SELECT value FROM settings WHERE key='notification.language'")?.value
  // System notifications are best effort. A desktop service failure must never change a task's outcome.
  try { workspace.showNotification({ ...detail, type, language }) } catch {}
}

// The dispatch or notification transaction records chat and assignment state together.
export function markUnseenBotChat(workspace: Pick<NotificationContext, 'db' | 'isChatVisible'>, chatId: string, groupTaskId?: string | null) {
  if (workspace.isChatVisible?.(chatId)) return
  workspace.db.run(`INSERT INTO chat_organization(chatId,unread) VALUES(?,1)
    ON CONFLICT(chatId) DO UPDATE SET unread=1 WHERE unread=0`,chatId)
  if (groupTaskId) workspace.db.run('UPDATE group_review_children SET unread=1 WHERE taskId=?',groupTaskId)
}

export function notifyTask(workspace: NotificationContext, taskId: string, status: DesktopNotification['status']) {
  if (workspace.closed) return
  const row = workspace.db.get<{ chatId: string; botId: string | null; bot: string; scheduleName: string | null; botChat: number | null; groupAssignment: string | null; dispatchId: string | null }>(`SELECT t.chatId,b.id AS botId,coalesce(b.name,m.name) AS bot,s.name AS scheduleName,
    (p.homeChatId=t.chatId OR side.chatId IS NOT NULL OR g.usesBotWorkspace=1) AS botChat,
    c.taskId AS groupAssignment,dispatch.id AS dispatchId
    FROM tasks t LEFT JOIN bots b ON b.id=t.botId
    LEFT JOIN bot_profiles p ON p.botId=b.id
    LEFT JOIN bot_side_chats side ON side.chatId=t.chatId AND side.botId=b.id
    LEFT JOIN bot_groups g ON g.chatId=t.chatId
    LEFT JOIN group_review_children c ON c.taskId=t.id
    LEFT JOIN messages m ON m.taskId=t.id AND m.author='bot'
    LEFT JOIN bot_delegations dispatch ON dispatch.parentTaskId=t.id
    LEFT JOIN bot_delegations report ON report.resumeTaskId=t.id
    LEFT JOIN tasks parent ON parent.id=report.parentTaskId
    LEFT JOIN schedule_runs r ON r.messageId=coalesce(parent.messageId,t.messageId)
    LEFT JOIN schedules s ON s.id=r.scheduleId WHERE t.id=?
    AND NOT EXISTS(SELECT 1 FROM panel_side_chats WHERE chatId=t.chatId)`, taskId)
  if (!row) return
  if (row.botChat || row.groupAssignment)
    workspace.db.transaction(() => markUnseenBotChat(workspace,row.chatId,row.groupAssignment))
  const scheduledResult = row.scheduleName && status !== 'approval' && status !== 'question'
  // Dispatching is an intermediate step. Only the report completes the run.
  if (scheduledResult && row.dispatchId && status === 'completed') return
  deliverNotification(workspace, scheduledResult ? 'schedule' : status,
    { status, chatId: row.chatId, name: scheduledResult && row.scheduleName || row.bot },row.botId)
}
