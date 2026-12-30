import type { ActiveTask, BotPreview, DraftReceipt, ViewActivity } from '../../shared/contracts/workspace-views.mts'
import type { Chat, Message, Task } from '../../shared/renderer-models.mts'
import type { WorkspaceData } from '../../shared/workspace-updates.mts'
import { storedJson } from '../../shared/guards.mts'
import { requestPreview, sideRequests } from '../../shared/request-preview.mts'
import { usageWindow } from '../../shared/token-usage.mts'
import { hasBackfill, type ReadStore } from './history.mts'

export const whitespace =
  '\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff'

// Use only the winning answer per owned chat, then compare the winners in
// display order across a Bot's home and side conversations.
export function botPreviews(db: ReadStore, chats: Chat[]): BotPreview[] {
  const owners = chats.flatMap((chat) => {
    const bot = chat.homeBotId || chat.sideBotId
    return !chat.archived && bot ? [[chat.id, bot]] : []
  })
  if (!owners.length) return []
  const anchored = hasBackfill(db, null)
  const table = anchored ? 'message_timeline' : 'messages'
  const order = anchored ? ['position', 'atPosition', 'arrival'] : ['rowid']
  const rows = db.all<BotPreview>(
    `WITH owned AS (
    SELECT value->>0 AS chatId,value->>1 AS botId FROM json_each(?)
  ) SELECT m.chatId,owned.botId,m.id,substr(m.text,1,180) AS text
    FROM owned JOIN ${table} m ON m.id=(
      SELECT r.id FROM ${table} r JOIN tasks t ON t.id=r.taskId AND t.chatId=r.chatId
      WHERE r.chatId=owned.chatId AND t.botId=owned.botId AND r.author='bot' AND trim(r.text,?)<>''
      ORDER BY ${order.map((field) => 'r.' + field + ' DESC').join(',')} LIMIT 1
    ) ORDER BY ${order.map((field) => 'm.' + field).join(',')}`,
    JSON.stringify(owners),
    whitespace
  )
  const latest = new Map<string, BotPreview>()
  for (const row of rows) latest.set(row.botId, { ...row, text: row.text.slice(0, 180).replace(/\s+/gu, ' ').trim() })
  return [...latest.values()]
}

export function receiptKeys(db: ReadStore, ids: string[]) {
  if (!ids.length) return []
  return db
    .all<{ id: string }>(
      `SELECT m.id FROM messages m
    WHERE m.id IN (SELECT value FROM json_each(?)) AND m.id=m.chatId AND m.author='user'
      AND NOT EXISTS(SELECT 1 FROM panel_side_chats p WHERE p.chatId=m.chatId)`,
      JSON.stringify(ids)
    )
    .map((m) => m.id)
}

export function draftReceipts(messages: Message[], ids: string[]): DraftReceipt[] {
  const requested = new Set(ids)
  return messages
    .filter((m) => m.author === 'user' && m.id === m.chatId && requested.has(m.id))
    .map(({ chatId, draftDigest, text, recipients, attachments }) =>
      draftDigest ? { chatId, draftDigest } : { chatId, text, recipients, hasAttachments: !!attachments.length }
    )
}

export function usageSummary(db: ReadStore, now = new Date()): ViewActivity['usage'] {
  const { today, week, monthStart, earliest, tomorrow } = usageWindow(now)
  // Parse each eligible timestamp once. Return only one row per account,
  // ordered by its first contributing task just like the V1 selector.
  const rows = db.all<{ accountId: string; today: number; week: number; month: number }>(
    `WITH measured AS MATERIALIZED (
      SELECT t.rowid AS position,t.accountId,t.totalTokens AS n,
        boteam_time_ms(coalesce(t.startedAt,t.createdAt)) AS stamp
      FROM tasks t WHERE t.totalTokens>0 AND NOT coalesce(t.inherited,0) AND t.accountId<>''
        AND (t.startedAt IS NOT NULL OR t.status IN ('done','failed'))
        AND NOT EXISTS(SELECT 1 FROM panel_side_chats p WHERE p.chatId=t.chatId)
    ) SELECT accountId,total(n) FILTER(WHERE stamp>=?) AS today,
        total(n) FILTER(WHERE stamp>=?) AS week,total(n) FILTER(WHERE stamp>=?) AS month
      FROM measured WHERE stamp>=? AND stamp<? GROUP BY accountId ORDER BY min(position)`,
    today,
    week,
    monthStart,
    earliest,
    tomorrow
  )
  return rows.map(({ accountId, ...usage }) => [accountId, usage])
}

export function activityKeys(db: ReadStore, chatId: string | null) {
  const active = db.all<ActiveTask & { messageId: string; replyId: string | null; approval: string | null; start: string }>(
    `SELECT
      t.id,t.chatId,t.botId,t.messageId,t.status,r.id AS replyId,
      CASE WHEN t.status='approval' THEN t.approval END AS approval,coalesce(t.startedAt,t.createdAt) AS start FROM tasks t
     LEFT JOIN messages r ON t.chatId=? AND r.taskId=t.id AND r.chatId=t.chatId
     WHERE t.status IN ('queued','running','approval','quota')
       AND NOT EXISTS(SELECT 1 FROM panel_side_chats p WHERE p.chatId=t.chatId)
     ORDER BY t.rowid`,
    chatId
  )
  const live = active.filter((t) => t.chatId === chatId && t.status !== 'quota')
  // Preserve the last subagent status even when its original turn is off page.
  const agents = chatId
    ? db.all<{ id: string }>(
        `SELECT id FROM tasks
    WHERE chatId=? AND events<>'[]' AND instr(events,'"agent"')>0`,
        chatId
      )
    : []
  return {
    agentReplies: agentReplyKeys(
      db,
      agents.map((t) => t.id)
    ),
    tasks: active
      .filter((t) => t.chatId === chatId || t.status === 'quota')
      .map((t) => t.id)
      .concat(agents.map((t) => t.id)),
    messages: live.flatMap((t) => (t.replyId ? [t.messageId, t.replyId] : [t.messageId])),
    active,
    live: new Set(live.map((t) => t.id)),
  }
}

export function agentReplyKeys(db: ReadStore, ids: string[]) {
  if (!ids.length) return []
  return db
    .all<{ id: string }>(
      `SELECT id FROM messages WHERE taskId IN (SELECT value FROM json_each(?))
    AND author='bot'`,
      JSON.stringify(ids)
    )
    .map((m) => m.id)
}

export function agentEvents(tasks: Task[]) {
  return tasks.flatMap(({ id, chatId, botId, accountId, status, createdAt, events }) => {
    const filtered = events.flatMap(({ agent, observedAt }) => (agent ? [{ agent, observedAt }] : []))
    return filtered.length ? [{ id, chatId, botId, accountId, status, createdAt, events: filtered }] : []
  })
}

export function activity(
  db: ReadStore,
  data: WorkspaceData,
  keys: ReturnType<typeof activityKeys>,
  chatId: string | null
): ViewActivity {
  const liveIds = new Set(keys.messages)
  const limits = new Map(data.tasks.filter((t) => t.usageLimit).map((t) => [t.id, t.usageLimit]))
  return {
    tasks: keys.active.map(({ id, chatId, botId, status, approval, start }) => ({
      id,
      chatId,
      botId,
      status,
      ...(approval && { request: requestPreview(storedJson(approval), start) }),
      ...(limits.has(id) && { usageLimit: limits.get(id) }),
    })),
    sideRequests: data.sideChats.length ? sideRequests(data, db.all<{
      id: string; chatId: string; botId: string; accountId: string; start: string; approval: string
    }>(`SELECT t.id,t.chatId,t.botId,t.accountId,coalesce(t.startedAt,t.createdAt) AS start,t.approval
       FROM panel_side_chats s JOIN tasks t ON t.chatId=s.chatId WHERE t.status='approval' ORDER BY t.rowid`)
      .map(row => ({ ...row, approval: storedJson(row.approval) }))) : [],
    previews: botPreviews(db, data.chats),
    usage: usageSummary(db),
    agents: agentEvents(data.tasks.filter((task) => task.chatId === chatId)),
    live: {
      messages: data.messages.filter((m) => liveIds.has(m.id)),
      tasks: data.tasks.filter((task) => keys.live.has(task.id)),
    },
  }
}
