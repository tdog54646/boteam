const types = ['completed', 'failed', 'approval', 'schedule']

export function notificationSettings(db) {
  const values = new Map(db.all("SELECT key,value FROM settings WHERE key LIKE 'notification.%'").map(row => [row.key, row.value]))
  return Object.fromEntries(types.map(type => [type, values.get('notification.' + type) === 'on']))
}

export function setNotificationSetting(db, { type, enabled }) {
  if (!types.includes(type) || typeof enabled !== 'boolean') throw new Error('通知选项无效。')
  db.run('INSERT OR REPLACE INTO settings VALUES(?,?)', 'notification.' + type, enabled ? 'on' : 'off')
}

export function syncNotificationLanguage(db, language) {
  if (!['en', 'zh-CN'].includes(language)) throw new Error('界面语言无效。')
  db.run(`INSERT INTO settings VALUES('notification.language',?) ON CONFLICT(key)
    DO UPDATE SET value=excluded.value WHERE settings.value IS NOT excluded.value`, language)
}

export function deliverNotification(workspace, type, detail, botId) {
  if (!workspace.showNotification || workspace.closed) return
  if (workspace.db.get('SELECT value FROM settings WHERE key=?', 'notification.' + type)?.value !== 'on') return
  if (botId) {
    const row = workspace.db.get('SELECT config FROM bot_profiles WHERE botId=?',botId)
    const preferences = row && JSON.parse(row.config).notifications
    if (preferences?.muted || preferences?.[detail.status] === false) return
  }
  const language = workspace.db.get("SELECT value FROM settings WHERE key='notification.language'")?.value
  // System notifications are best effort. A desktop service failure must never change a task's outcome.
  try { workspace.showNotification({ ...detail, type, language }) } catch {}
}

// The dispatch or notification transaction records chat and assignment state together.
export function markUnseenBotChat(workspace, chatId, groupTaskId) {
  if (workspace.isChatVisible?.(chatId)) return
  workspace.db.run(`INSERT INTO chat_organization(chatId,unread) VALUES(?,1)
    ON CONFLICT(chatId) DO UPDATE SET unread=1 WHERE unread=0`,chatId)
  if (groupTaskId) workspace.db.run('UPDATE group_review_children SET unread=1 WHERE taskId=?',groupTaskId)
}

export function notifyTask(workspace, taskId, status) {
  if (workspace.closed) return
  const row = workspace.db.get(`SELECT t.chatId,b.id AS botId,coalesce(b.name,m.name) AS bot,s.name AS scheduleName,
    (p.homeChatId=t.chatId OR side.chatId IS NOT NULL OR g.usesBotWorkspace=1) AS botChat,
    c.taskId AS groupAssignment
    FROM tasks t LEFT JOIN bots b ON b.id=t.botId
    LEFT JOIN bot_profiles p ON p.botId=b.id
    LEFT JOIN bot_side_chats side ON side.chatId=t.chatId AND side.botId=b.id
    LEFT JOIN bot_groups g ON g.chatId=t.chatId
    LEFT JOIN group_review_children c ON c.taskId=t.id
    LEFT JOIN messages m ON m.taskId=t.id AND m.author='bot'
    LEFT JOIN schedule_runs r ON r.id=t.messageId
    LEFT JOIN schedules s ON s.id=r.scheduleId WHERE t.id=?
    AND NOT EXISTS(SELECT 1 FROM panel_side_chats WHERE chatId=t.chatId)`, taskId)
  if (!row) return
  if (row.botChat || row.groupAssignment)
    workspace.db.transaction(() => markUnseenBotChat(workspace,row.chatId,row.groupAssignment))
  const scheduledResult = row.scheduleName && status !== 'approval'
  deliverNotification(workspace, scheduledResult ? 'schedule' : status,
    { status, chatId: row.chatId, name: scheduledResult ? row.scheduleName : row.bot },row.botId)
}
