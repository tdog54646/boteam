import { createHash } from 'node:crypto'
import { visibleInput } from './delegations.mts'
import { agentEvents, agentReplyKeys, whitespace } from './activity.mts'
import { validId } from '../../shared/view-guards.mts'
import type {
  BotRun,
  PanelRequest,
  PanelResult,
  PromptExcerpt,
  RecentOutcome,
  SearchPage,
  SearchRequest,
} from '../../shared/contracts/workspace-views.mts'
import type { Attachment, Message } from '../../shared/renderer-models.mts'
import type { WorkspaceData } from '../../shared/workspace-updates.mts'
import { conversationSources } from '../../shared/conversation-sources.mts'
import { lower, messageMatches, messageSnippet } from '../../shared/message-search.mts'
import { readTaskEvents } from '../../shared/timeline-data.mts'
import type { ListingScope } from '../database.mts'
import { decode, encode, hasBackfill, invalidQuery, pageKeys, primaryChat, type ReadStore } from './history.mts'

export interface PanelSource {
  db: ReadStore
  orderRevision?: (chatId: string) => number
  turns: (scope: ListingScope) => Pick<WorkspaceData, 'messages' | 'tasks'>
  member: (chatId: string, botId: string) => { id: string; accountId?: string | null }
}

const batch = 512
const display = 'm.position,m.atPosition,m.arrival'
const privateThread = 'NOT EXISTS (SELECT 1 FROM panel_side_chats s WHERE s.chatId=m.chatId)'
const visible = `NOT EXISTS (SELECT 1 FROM chat_organization o WHERE o.chatId=m.chatId AND o.archived=1)
  AND ${privateThread}`

// A scan yields to other window commands between batches, even when there are
// no hits. The caller can cancel just by dropping its cursor.
function scan<T extends { id: string }>(
  db: ReadStore,
  epoch: string,
  scope: string,
  cursor: string | undefined,
  columns: string,
  condition: string,
  chatId: string | null,
  reverse: boolean,
  params: string[] = []
) {
  const anchored = hasBackfill(db, chatId)
  const table = anchored ? 'message_timeline' : 'messages'
  const order = anchored ? display : 'm.rowid'
  const args = chatId ? [chatId, ...params] : params
  let boundary = ''
  if (cursor !== undefined) {
    const id = decode(cursor, epoch, scope)
    if (
      !id ||
      !db.get('SELECT 1 FROM messages WHERE id=?' + (chatId ? ' AND chatId=?' : ''), id, ...(chatId ? [chatId] : []))
    )
      return invalidQuery()
    boundary = ` AND (${order})${reverse ? '<' : '>'}(SELECT ${order} FROM ${table} m WHERE m.id=?)`
    args.push(id)
  }
  const rows = db.all<T>(
    `SELECT m.id${columns ? ',' + columns : ''} FROM ${table} m WHERE ${chatId ? 'm.chatId=? AND ' : ''}${condition}${boundary}
    ORDER BY ${order
      .split(',')
      .map((key) => key + (reverse ? ' DESC' : ''))
      .join(',')} LIMIT ?`,
    ...args,
    batch + 1
  )
  const more = rows.length > batch
  if (more) rows.pop()
  return { rows, next: more ? encode(epoch, scope, rows.at(-1)!.id) : null }
}

type File = Pick<Attachment, 'id' | 'name' | 'kind'> & { messageId: string }
function filesForChat(db: ReadStore, epoch: string, chatId: string, cursor?: string) {
  const scope = 'files:' + chatId
  const key = cursor === undefined ? null : decode(cursor, epoch, scope)
  if (cursor !== undefined && !key) return invalidQuery()
  const files = db.all<Pick<File, 'id' | 'name'>>(
    `SELECT a.id,a.name FROM attachments a WHERE a.id IN (
    SELECT ma.attachmentId FROM messages m JOIN message_attachments ma ON ma.messageId=m.id WHERE m.chatId=? AND ${visibleInput}
  ) ${key ? 'AND a.rowid>(SELECT rowid FROM attachments WHERE id=?)' : ''} ORDER BY a.rowid LIMIT ?`,
    chatId,
    ...(key ? [key] : []),
    batch + 1
  )
  const more = files.length > batch
  if (more) files.pop()
  return {
    files: files.map(({ id, name }) => ({ id, name })),
    next: more ? encode(epoch, scope, files.at(-1)!.id) : null,
  }
}

// Source order is all messages, then tool results, then composer drafts. Keep
// the two scans independent so a tool on an older page is never lost.
function sourcesForChat(db: ReadStore, epoch: string, chatId: string, cursor?: string) {
  if (cursor !== undefined && typeof cursor !== 'string') return invalidQuery()
  const tools = cursor?.startsWith('t.')
  const scope = 'sources:' + chatId
  const page = tools
    ? { rows: [], next: null }
    : scan<PromptExcerpt>(
        db,
        epoch,
        scope,
        cursor,
        'm.text',
        `${visibleInput} AND (instr(lower(m.text),'http') OR EXISTS(SELECT 1 FROM message_attachments ma WHERE ma.messageId=m.id))`,
        chatId,
        false
      )
  const files = Map.groupBy(
    page.rows.length
      ? db.all<File>(
          `SELECT ma.messageId,a.id,a.name,a.kind
    FROM message_attachments ma JOIN attachments a ON a.id=ma.attachmentId
    WHERE ma.messageId IN (SELECT value FROM json_each(?)) ORDER BY a.rowid`,
          JSON.stringify(page.rows.map((m) => m.id))
        )
      : [],
    (file) => file.messageId
  )
  const rows = page.rows.map((m) => ({ ...m, attachments: files.get(m.id) ?? [] }))
  const taskScope = 'tools:' + chatId
  const key = tools ? decode(cursor!.slice(2), epoch, taskScope) : null
  if (tools && (!key || !db.get('SELECT 1 FROM tasks WHERE id=? AND chatId=?', key, chatId))) return invalidQuery()
  const tasks = page.next
    ? []
    : db.all<{ id: string; messageId: string; events: string }>(
        `SELECT id,messageId,events FROM tasks
    WHERE chatId=? AND events<>'[]' ${key ? 'AND rowid>(SELECT rowid FROM tasks WHERE id=?)' : ''}
    ORDER BY rowid LIMIT ?`,
        chatId,
        ...(key ? [key] : []),
        batch + 1
      )
  const more = tasks.length > batch
  if (more) tasks.pop()
  return {
    sources: conversationSources(
      rows,
      tasks.map((t) => ({ ...t, events: readTaskEvents(t.events) ?? [] })),
      [],
      ''
    ),
    next: more ? 't.' + encode(epoch, taskScope, tasks.at(-1)!.id) : page.next,
  }
}

function requireBot(db: ReadStore, botId: string) {
  if (!validId(botId) || !db.get('SELECT 1 FROM bots WHERE id=? AND archived=0', botId)) return invalidQuery()
}
const owned = `m.chatId IN (SELECT c.id FROM chats c JOIN members b ON b.chatId=c.id
  WHERE b.botId=? AND c.kind<>'agent') AND ${visible} AND ${visibleInput}`

function messageResults(db:ReadStore, epoch:string, p:Extract<SearchRequest,{scope:'messages'}>):SearchPage {
  const {botId,projectId,includeArchived=false,since}=p
  const term=lower(p.query.trim())
  const filters=[visibleInput]
  const params:string[]=[]
  if (typeof includeArchived!=='boolean') return invalidQuery()
  filters.push(includeArchived ? privateThread : visible)
  if (projectId!==undefined) {
    if (!validId(projectId) || !db.get('SELECT 1 FROM projects WHERE id=?',projectId)) return invalidQuery()
    filters.push('EXISTS (SELECT 1 FROM chat_projects cp WHERE cp.chatId=m.chatId AND cp.projectId=?)')
    params.push(projectId)
  }
  if (botId!==undefined) {
    requireBot(db,botId)
    filters.push(`(m.botId=? OR EXISTS(SELECT 1 FROM json_each(
      CASE WHEN json_valid(m.recipients) THEN m.recipients ELSE '[]' END) WHERE value=?))`)
    params.push(botId,botId)
  }
  if (since!==undefined) {
    if (!Number.isSafeInteger(since) || since<0 || since>8640000000000000) return invalidQuery()
    filters.push('julianday(m.createdAt)>=julianday(?)')
    params.push(new Date(since).toISOString())
  }
  if (!term) return {hits:[],next:null}
  const signature=createHash('sha256').update(JSON.stringify([term,includeArchived,projectId,botId,since])).digest('hex')
  const scope = 'messages:' + signature
  const { rows, next } = scan<Pick<Message,'id'|'author'|'name'|'chatId'|'text'|'createdAt'>>(
    db, epoch, scope, p.cursor, 'm.author,m.name,m.text,m.chatId,m.createdAt',
    filters.join(' AND '), null, true, params)
  // Keep sparse searches at a full scan batch but bound dense replies to 64 excerpts.
  const hits: SearchPage['hits'] = []
  for (const row of rows) {
    const snippet = messageSnippet(row, term)
    if (!snippet) continue
    const { id, chatId, author, name, createdAt } = row
    hits.push({ messageId: id, chatId, detail: { author, name, createdAt, snippet } })
    if (hits.length === 64 && row !== rows.at(-1)) return { hits, next: encode(epoch, scope, id) }
  }
  return { hits, next }
}

export function createPanelQueries(
  { db, turns, member }: PanelSource,
  epoch: string,
  historyEpoch: (chatId: string) => string
) {
  function findMessages(p: SearchRequest): SearchPage {
    if (
      (p.scope !== 'workspace' && p.scope !== 'chat' && p.scope !== 'bot' && p.scope !== 'messages') ||
      typeof p.query !== 'string' ||
      p.query.length > 4096
    )
      return invalidQuery()
    if (p.scope==='messages') return messageResults(db,epoch,p)
    const chatId = p.scope === 'chat' ? p.chatId : null
    if (p.scope === 'chat' && !primaryChat(db, p.chatId)) return invalidQuery()
    if (p.scope === 'bot') requireBot(db, p.botId)
    const term = lower(p.query.trim())
    if (!term) return { hits: [], next: null }
    const scope = createHash('sha256')
      .update(JSON.stringify([p.scope, chatId, p.scope === 'bot' ? p.botId : null, term]))
      .digest('hex')
    const { rows, next } = scan<Pick<Message, 'id' | 'author' | 'text' | 'chatId'>>(
      db,
      epoch,
      'find:' + scope,
      p.cursor,
      'm.author,m.text,m.chatId',
      p.scope === 'bot' ? owned : chatId ? visibleInput : visible + ' AND ' + visibleInput,
      chatId,
      true,
      p.scope === 'bot' ? [p.botId] : []
    )
    const matches = messageMatches()
    return {
      hits: rows
        .filter((row) => (p.scope === 'bot' ? lower(row.text).includes(term) : matches(row, term)))
        .map(({ id, chatId }) => ({ messageId: id, chatId })),
      next,
    }
  }

  function readPanel(p: PanelRequest): PanelResult {
    if (p.kind === 'outcomes') {
      if (p.status !== 'done' && p.status !== 'failed') return invalidQuery()
      const rows = db.all<RecentOutcome>(
        `SELECT t.id,t.chatId,t.botId,t.status,coalesce(t.completedAt,t.createdAt) AS at,
          CASE WHEN ${visibleInput} THEN substr(m.text,1,160) ELSE '' END AS text
          FROM tasks t JOIN messages m ON m.id=t.messageId AND m.chatId=t.chatId
          WHERE t.status=? AND ${visible} AND NOT coalesce(t.inherited,0)
          ORDER BY at DESC,t.rowid DESC LIMIT 100`, p.status)
      return { kind: 'outcomes', rows }
    }
    if (p.kind === 'runs' || p.kind === 'bot') {
      const { botId } = p
      requireBot(db, botId)
      if (p.kind === 'runs') {
        const scope = 'runs:' + botId
        const boundary = p.cursor === undefined ? null : decode(p.cursor, epoch, scope)
        if (
          p.cursor !== undefined &&
          (!boundary || !db.get('SELECT 1 FROM tasks WHERE id=? AND botId=?', boundary, botId))
        )
          return invalidQuery()
        const runs = db.all<BotRun>(
          `SELECT t.id,t.chatId,t.messageId,t.createdAt,t.status,
          CASE WHEN ${visibleInput} THEN substr(m.text,1,512) ELSE '' END AS text
          FROM tasks t JOIN messages m ON m.id=t.messageId WHERE t.botId=? AND ${privateThread}
          ${boundary ? 'AND t.rowid<(SELECT rowid FROM tasks WHERE id=?)' : ''} ORDER BY t.rowid DESC LIMIT 51`,
          botId,
          ...(boundary ? [boundary] : [])
        )
        const more = runs.length > 50
        if (more) runs.pop()
        return { kind: 'runs', runs, next: more ? encode(epoch, scope, runs.at(-1)!.id) : null }
      }
      const rows = db.all<{ chatId: string; text: string }>(
        `WITH latest AS (
        SELECT m.chatId,substr(m.text,1,512) AS text,row_number() OVER
        (PARTITION BY m.chatId ORDER BY m.position DESC,m.atPosition DESC,m.arrival DESC) AS rank
        FROM message_timeline m WHERE m.text<>'' AND ${owned})
        SELECT chatId,text FROM latest WHERE rank=1`,
        botId
      )
      const tasks = db
        .all<{ id: string }>(
          `SELECT t.id FROM tasks t JOIN members m
        ON m.chatId=t.chatId AND m.botId=t.botId WHERE t.botId=? AND t.events<>'[]'
        AND instr(t.events,'"agent"')>0 AND ${visible}`,
          botId
        )
        .map((t) => t.id)
      const agents = tasks.length
        ? agentEvents(turns({ tasks, messages: agentReplyKeys(db, tasks) }).tasks.filter((t) => t.botId === botId))
        : []
      return { kind: 'bot', previews: rows.map((r) => [r.chatId, r.text]), agents }
    }
    const { kind, chatId } = p
    if (kind === 'side') {
      if (
        ![chatId, p.parentId, p.botId, p.accountId].every(validId) ||
        !primaryChat(db, p.parentId) ||
        !db.get(
          'SELECT 1 FROM panel_side_chats WHERE chatId=? AND parentId=? AND botId=? AND accountId=?',
          chatId,
          p.parentId,
          p.botId,
          p.accountId
        )
      )
        return invalidQuery()
      const actor = member(p.parentId, p.botId)
      if (actor.id !== p.botId || actor.accountId !== p.accountId) return invalidQuery()
      const keys = pageKeys(
        db,
        historyEpoch(chatId),
        chatId,
        p.cursor === undefined ? { kind: 'latest' } : { kind: 'before', cursor: p.cursor },
        true
      )
      if (typeof keys === 'string') return invalidQuery()
      const { messages, tasks } = turns(keys.scope)
      const thread = {
        chatId,
        parentId: p.parentId,
        botId: p.botId,
        accountId: p.accountId,
        messages: messages.filter((m) => m.chatId === chatId),
        tasks: tasks.filter((t) => t.chatId === chatId),
      }
      return { kind, thread, next: keys.before }
    }
    if (!primaryChat(db, chatId)) return invalidQuery()
    switch (kind) {
      case 'turns': {
        const { rows, next } = scan<{ id: string }>(
          db,
          epoch,
          'turns:' + chatId,
          p.cursor,
          '',
          "m.author='user'",
          chatId,
          false
        )
        return { kind, turns: rows.map((m) => m.id), next }
      }
      case 'prompts': {
        if (!Array.isArray(p.ids) || p.ids.length > 1024 || !Array.from(p.ids).every(validId)) return invalidQuery()
        const prompts = db.all<PromptExcerpt>(
          `SELECT id,substr(text,1,244) AS text FROM messages
          WHERE chatId=? AND author='user' AND id IN (SELECT value FROM json_each(?))`,
          chatId,
          JSON.stringify(p.ids)
        )
        return { kind, prompts }
      }
      case 'preview': {
        if (!validId(p.messageId)) return invalidQuery()
        const answer = db.get<{ text: string }>(
          `SELECT substr(m.text,1,644) AS text FROM tasks t
          JOIN message_timeline m ON m.taskId=t.id AND m.chatId=t.chatId
          WHERE t.messageId=? AND t.chatId=? AND m.author='bot' AND trim(m.text)<>''
          ORDER BY m.position DESC,m.atPosition DESC,m.arrival DESC LIMIT 1`,
          p.messageId,
          chatId
        )
        return { kind, text: answer?.text ?? '' }
      }
      case 'chatPreview': {
        const anchored = hasBackfill(db, chatId)
        const table = anchored ? 'message_timeline' : 'messages'
        const order = anchored ? 'm.position DESC,m.atPosition DESC,m.arrival DESC' : 'm.rowid DESC'
        const latest = db.get<{ text: string }>(
          `SELECT substr(ltrim(m.text,?),1,240) AS text FROM ${table} m
          WHERE m.chatId=? AND m.author IN ('user','bot') AND ${visibleInput} AND trim(m.text,?)<>''
          ORDER BY ${order} LIMIT 1`,
          whitespace,
          chatId,
          whitespace
        )
        return { kind, text: latest?.text.replace(/\s+/gu, ' ').trim() ?? '' }
      }
      case 'sources':
        return { kind, ...sourcesForChat(db, epoch, chatId, p.cursor) }
      case 'files':
        return { kind, ...filesForChat(db, epoch, chatId, p.cursor) }
      default:
        return invalidQuery()
    }
  }

  return { findMessages, readPanel }
}
