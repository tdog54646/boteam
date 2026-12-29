import { accountProvider, isProfileProvider } from '../shared/provider-accounts.mts'
import { readRecipients, readSegments, readTaskEvents } from '../shared/timeline-data.mts'
import { readAccount, readQuotaWindows } from './account-data.mts'
import { readApproval, readTaskSettings, readTurnStats } from './turn-data.mts'
import { DatabaseSync } from 'node:sqlite'
import { turnMetadata } from './turn-sql.mts'
import { prepare, type Statement, type SqlBindings, type RawRow } from './sqlite.mts'
import type { StagedMessage, DecodedTask, AccountRow, BotRow, ChatRow, ComposerRow, MessageRow, MetricsRow, QuotaRow, TaskRow } from './rows.mts'
import type { Attachment, Chat, ChatMember, NamedEntity, Quota, TurnStats } from '../shared/renderer-models.mts'

// Explicit ID lists keep a scoped read distinct from an unrestricted legacy read.
export interface ListingScope { messages: string[]; tasks: string[] }

type SessionRow = { chatId: string; provider: string; accountId: string | null }
type ChatListing = ChatRow & {
  creationOrder: number; projectId: string | null; initialProjectCwd: string | null
  canSelectInitialProject: number; sourceChatId: string | null; sectionId: string | null
  pinned: number | null; unread: number | null; archived: number | null
}
type MessageListing = Omit<MessageRow, 'terminalParts' | 'terminalBefore'> & { terminalInput: number }

import { chmodSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

function publishLegacyGroupHistory(db: DatabaseSync) {
  // Old replies have a slot in the transcript, but no completion timestamp.
  // Reconstruct the baseline in display order. Only classify rows whose
  // originating task survives, regardless of current group membership.
  const candidates = prepare<Pick<MessageRow, 'id' | 'chatId' | 'text'>>(db, `
    WITH classified AS MATERIALIZED (
      SELECT t.id,t.chatId,t.botId,t.messageId,t.status,
        CASE
          WHEN t.runSettings IS NULL OR NOT json_valid(t.runSettings) THEN 'unknown'
          WHEN json_type(t.runSettings) != 'object' THEN 'unknown'
          -- Pre-composer archives default to {}. A slash command (first token)
          -- or the native goal display cannot be distinguished from typed text.
          WHEN json(t.runSettings)='{}' AND (u.text GLOB '目标 · *' OR (u.text GLOB '/*' AND
            substr(u.text,1,instr(u.text || ' ',' ')-1) NOT GLOB '/*/*')) THEN 'unknown'
          WHEN json_type(t.runSettings,'$.goalObjective') IS NOT NULL THEN 'control'
          WHEN json_type(t.runSettings,'$.slashCommand') IS NULL THEN 'ordinary'
          -- Old /review bubbles did not store the native final findings separately from progress.
          ELSE 'control'
        END AS kind
      FROM tasks t JOIN chats c ON c.id=t.chatId AND c.kind='group'
      JOIN messages u ON u.id=t.messageId AND u.chatId=t.chatId AND u.author='user'
    ), ordinaryRequests AS (
      SELECT messageId,count(*) AS taskCount FROM classified GROUP BY messageId
      HAVING min(kind='ordinary')
    )
    SELECT m.id,m.chatId,m.text FROM messages m
    LEFT JOIN ordinaryRequests u ON m.id=u.messageId
    LEFT JOIN classified r ON r.id=m.taskId AND r.chatId=m.chatId AND r.botId=m.botId
    WHERE (m.author='user' AND CASE WHEN json_valid(m.recipients) THEN
      json_type(m.recipients)='array' AND u.taskCount=json_array_length(m.recipients)
      AND NOT EXISTS (SELECT 1 FROM json_each(m.recipients) WHERE type!='text' OR value='')
    END)
       OR (m.author='bot' AND r.status='done' AND r.kind='ordinary')
    ORDER BY m.rowid`)
  const publish = db.prepare('UPDATE messages SET publishSeq=? WHERE id=?')
  const boundaries = new Map<string,number>()
  for (const { id, chatId, text } of candidates.iterate()) {
    if (!text.trim()) continue
    const next = (boundaries.get(chatId) ?? 0) + 1
    publish.run(next, id)
    boundaries.set(chatId, next)
  }
}

// Only static schema declarations from this module can reach ALTER TABLE.
// Check each column separately so a partially migrated workspace can be opened.
function addColumns(db: DatabaseSync, table: string, definitions: Record<string,string>) {
  const existing = new Set(db.prepare('PRAGMA table_info(' + table + ')').all().map(c => c.name))
  for (const [name, type] of Object.entries(definitions)) {
    if (!existing.has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`)
  }
  return existing
}

const metadataWrites = new Set<string>(Object.values(turnMetadata))

function shortValue(value: unknown) {
  return value === null || typeof value === 'number' || typeof value === 'bigint' ||
    (typeof value === 'string' && value.length <= 512)
}

function cacheableBinding(value: SqlBindings[number]) {
  if (value === null || typeof value !== 'object') return shortValue(value)
  // Named parameters are used repeatedly for Bot and chat lookups. Check
  // plain data properties without evaluating accessors or retaining blobs.
  if (Object.getPrototypeOf(value) !== Object.prototype) return false
  const keys = Object.getOwnPropertyNames(value)
  return keys.length <= 32 && keys.every(key => {
    const field = Object.getOwnPropertyDescriptor(value, key)
    return field && 'value' in field && shortValue(field.value)
  })
}

export class Database {
  readonly db: DatabaseSync
  #statements = new Map<string, Statement>()
  #afterCommit?: (() => void)[]

  constructor(root: string) {
    mkdirSync(root, { recursive: true, mode: 0o700 })
    const path = join(root, 'workspace.sqlite3')
    this.db = new DatabaseSync(path)
    // Keep Date.parse semantics for legacy, offset and local timestamps.
    // Only application queries can call this connection-local function.
    this.db.function('boteam_time_ms', { directOnly: true }, value =>
      typeof value === 'string' ? Date.parse(value) : null)
    chmodSync(path, 0o600)
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY,value TEXT);
      CREATE TABLE IF NOT EXISTS accounts(
        id TEXT PRIMARY KEY, provider TEXT NOT NULL, identity TEXT NOT NULL, info TEXT NOT NULL,
        note TEXT NOT NULL DEFAULT '', UNIQUE(provider,identity)
      );
      CREATE TEMP VIEW account_details AS
        SELECT rowid, id, provider, identity,
          json_extract(fields,'$.cwd') AS cwd, json_extract(fields,'$.source') AS source,
          json_extract(fields,'$.managed') AS managed, json_extract(fields,'$.email') AS email,
          json_extract(fields,'$.status') AS status
        FROM (SELECT rowid,id,provider,identity,CASE WHEN json_valid(info) THEN info END AS fields FROM main.accounts);
      CREATE TABLE IF NOT EXISTS bots(
        id TEXT PRIMARY KEY,accountId TEXT NOT NULL,name TEXT NOT NULL,cwd TEXT NOT NULL,archived INTEGER NOT NULL DEFAULT 0,
        model TEXT NOT NULL DEFAULT '',effort TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE IF NOT EXISTS chats(
        id TEXT PRIMARY KEY, kind TEXT NOT NULL,name TEXT NOT NULL,updatedAt TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS panel_side_chats(
        chatId TEXT PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,parentId TEXT NOT NULL REFERENCES chats(id),
        botId TEXT NOT NULL,accountId TEXT NOT NULL,context TEXT NOT NULL,UNIQUE(parentId,botId,accountId)
      );
      CREATE TABLE IF NOT EXISTS panel_side_requests(
        chatId TEXT NOT NULL REFERENCES panel_side_chats(chatId) ON DELETE CASCADE,requestId TEXT NOT NULL,
        messageId TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,PRIMARY KEY(chatId,requestId)
      );
      CREATE TABLE IF NOT EXISTS projects(
        id TEXT PRIMARY KEY,name TEXT NOT NULL,pinned INTEGER NOT NULL DEFAULT 0,
        sectionId TEXT REFERENCES chat_sections(id) ON DELETE SET NULL
      );
      CREATE TABLE IF NOT EXISTS bot_permission_defaults(
        botId TEXT PRIMARY KEY REFERENCES bots(id) ON DELETE CASCADE,permission TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS project_permission_defaults(
        projectId TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,provider TEXT NOT NULL,permission TEXT NOT NULL,
        PRIMARY KEY(projectId,provider)
      );
      CREATE TABLE IF NOT EXISTS project_folders(
        projectId TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,path TEXT NOT NULL,position INTEGER NOT NULL,
        PRIMARY KEY(projectId,path),UNIQUE(projectId,position)
      );
      CREATE TABLE IF NOT EXISTS chat_projects(
        chatId TEXT PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,
        projectId TEXT REFERENCES projects(id) ON DELETE SET NULL,cwd TEXT
      );
      CREATE TABLE IF NOT EXISTS chat_sections(
        id TEXT PRIMARY KEY,name TEXT NOT NULL COLLATE NOCASE UNIQUE
      );
      CREATE TABLE IF NOT EXISTS chat_organization(
        chatId TEXT PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,
        pinned INTEGER NOT NULL DEFAULT 0,unread INTEGER NOT NULL DEFAULT 0,archived INTEGER NOT NULL DEFAULT 0,
        sectionId TEXT REFERENCES chat_sections(id) ON DELETE SET NULL
      );
      CREATE TABLE IF NOT EXISTS chat_forks(
        chatId TEXT PRIMARY KEY REFERENCES chats(id),sourceChatId TEXT NOT NULL REFERENCES chats(id)
      );
      CREATE TABLE IF NOT EXISTS members(
        chatId TEXT NOT NULL REFERENCES chats(id),botId TEXT NOT NULL REFERENCES bots(id),PRIMARY KEY(chatId,botId)
      );
      CREATE TABLE IF NOT EXISTS chat_agent_permissions(
        chatId TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,botId TEXT NOT NULL,permission TEXT NOT NULL,
        PRIMARY KEY(chatId,botId)
      );
      CREATE TABLE IF NOT EXISTS agent_terminal_chats(
        chatId TEXT PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,permission TEXT NOT NULL,
        localProvider TEXT,sourceChatId TEXT,sourceThreadId TEXT,transcriptChecked INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS claude_terminal_sync(
        terminalChatId TEXT PRIMARY KEY REFERENCES agent_terminal_chats(chatId) ON DELETE CASCADE,
        chatId TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,botId TEXT NOT NULL,accountId TEXT NOT NULL,
        threadId TEXT NOT NULL,cwd TEXT NOT NULL,profile TEXT NOT NULL,device TEXT NOT NULL,inode TEXT NOT NULL,
        cursor INTEGER NOT NULL,skipLine INTEGER NOT NULL,backfill INTEGER NOT NULL,
        strictUntil INTEGER NOT NULL,anchor TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS agent_sessions(
        chatId TEXT PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,provider TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS agent_composer_settings(
        chatId TEXT PRIMARY KEY REFERENCES agent_sessions(chatId) ON DELETE CASCADE,botId TEXT NOT NULL,
        model TEXT,effort TEXT,permission TEXT NOT NULL DEFAULT 'inherit',planMode INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS agent_pending_goals(
        chatId TEXT PRIMARY KEY REFERENCES agent_sessions(chatId) ON DELETE CASCADE,botId TEXT NOT NULL,objective TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS agent_fork_context(
        chatId TEXT PRIMARY KEY REFERENCES agent_sessions(chatId) ON DELETE CASCADE,botId TEXT NOT NULL,
        cwd TEXT NOT NULL,seedMessageId TEXT REFERENCES messages(id) ON DELETE SET NULL
      );
      CREATE TABLE IF NOT EXISTS messages(
        id TEXT PRIMARY KEY,chatId TEXT NOT NULL REFERENCES chats(id),botId TEXT,author TEXT NOT NULL,
        name TEXT NOT NULL,text TEXT NOT NULL,createdAt TEXT NOT NULL,recipients TEXT NOT NULL,taskId TEXT,
        publishSeq INTEGER,replyToMessageId TEXT REFERENCES messages(id),nativeThreadId TEXT
      );
      CREATE TABLE IF NOT EXISTS tasks(
        id TEXT PRIMARY KEY,chatId TEXT NOT NULL REFERENCES chats(id),botId TEXT NOT NULL,accountId TEXT NOT NULL,
        messageId TEXT NOT NULL REFERENCES messages(id),status TEXT NOT NULL,tool TEXT NOT NULL,
        identity TEXT NOT NULL DEFAULT '',error TEXT NOT NULL DEFAULT '',events TEXT NOT NULL DEFAULT '[]',
        approval TEXT,createdAt TEXT NOT NULL,verifiedKey TEXT NOT NULL DEFAULT ''
      );
      CREATE INDEX IF NOT EXISTS tasks_by_context ON tasks(chatId,botId,status);
      CREATE INDEX IF NOT EXISTS tasks_by_message ON tasks(messageId);
      CREATE TABLE IF NOT EXISTS subagent_entries(
        taskId TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        agentId TEXT NOT NULL,entryId TEXT NOT NULL,role TEXT NOT NULL,text TEXT NOT NULL,
        PRIMARY KEY(taskId,agentId,entryId)
      );
      CREATE TABLE IF NOT EXISTS threads(
        chatId TEXT NOT NULL,botId TEXT NOT NULL,accountId TEXT NOT NULL,threadId TEXT NOT NULL,cwd TEXT NOT NULL,
        PRIMARY KEY(chatId,botId), UNIQUE(accountId,threadId)
      );
      CREATE TABLE IF NOT EXISTS group_delivery(
        chatId TEXT NOT NULL REFERENCES chats(id),botId TEXT NOT NULL REFERENCES bots(id),
        threadId TEXT NOT NULL,throughSeq INTEGER NOT NULL,PRIMARY KEY(chatId,botId,threadId)
      );
      CREATE TABLE IF NOT EXISTS composer_settings(
        chatId TEXT NOT NULL REFERENCES chats(id),botId TEXT NOT NULL REFERENCES bots(id),
        model TEXT,effort TEXT,permission TEXT NOT NULL DEFAULT 'default',PRIMARY KEY(chatId,botId)
      );
      CREATE TABLE IF NOT EXISTS context_usage(
        chatId TEXT NOT NULL,botId TEXT NOT NULL,used INTEGER NOT NULL,
        "limit" INTEGER NOT NULL,model TEXT NOT NULL,updatedAt TEXT NOT NULL,PRIMARY KEY(chatId,botId)
      );
      CREATE TABLE IF NOT EXISTS token_metrics(
        chatId TEXT NOT NULL,botId TEXT NOT NULL,lastTaskId TEXT NOT NULL DEFAULT '',
        inputTokens INTEGER NOT NULL DEFAULT 0,cachedInputTokens INTEGER NOT NULL DEFAULT 0,
        cacheCreationTokens INTEGER NOT NULL DEFAULT 0,outputTokens INTEGER NOT NULL DEFAULT 0,
        reasoningTokens INTEGER NOT NULL DEFAULT 0,durationMs INTEGER NOT NULL DEFAULT 0,
        tokensPerSecond REAL,cacheHitPercent REAL,
        priorInputTokens INTEGER NOT NULL DEFAULT 0,priorCachedTokens INTEGER NOT NULL DEFAULT 0,
        priorOutputTokens INTEGER NOT NULL DEFAULT 0,priorDurationMs INTEGER NOT NULL DEFAULT 0,
        turnCount INTEGER NOT NULL DEFAULT 0,model TEXT NOT NULL DEFAULT '',updatedAt TEXT NOT NULL,
        PRIMARY KEY(chatId,botId)
      );
      CREATE TABLE IF NOT EXISTS pending_chat_goals(
        chatId TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,botId TEXT NOT NULL REFERENCES bots(id),
        objective TEXT NOT NULL,PRIMARY KEY(chatId,botId)
      );
      CREATE TABLE IF NOT EXISTS quota_usage(
        accountId TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,model TEXT NOT NULL,
        windows TEXT NOT NULL,updatedAt TEXT NOT NULL,PRIMARY KEY(accountId,model)
      );
      CREATE TABLE IF NOT EXISTS attachments(
        id TEXT PRIMARY KEY,scope TEXT NOT NULL,name TEXT NOT NULL,size INTEGER NOT NULL,
        kind TEXT NOT NULL,messageId TEXT REFERENCES messages(id)
      );
      CREATE INDEX IF NOT EXISTS attachments_by_scope ON attachments(scope,messageId);
      CREATE INDEX IF NOT EXISTS attachments_by_message ON attachments(messageId);
      CREATE TABLE IF NOT EXISTS dispatch_files(
        taskId TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        attachmentId TEXT PRIMARY KEY REFERENCES attachments(id) ON DELETE CASCADE,
        sha256 TEXT NOT NULL, binding TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS dispatch_files_by_task ON dispatch_files(taskId);
      CREATE TABLE IF NOT EXISTS attachment_folders(
        id TEXT PRIMARY KEY REFERENCES attachments(id) ON DELETE CASCADE,
        fileCount INTEGER NOT NULL,skippedCount INTEGER NOT NULL,entries TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS fork_attachments(
        messageId TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
        attachmentId TEXT NOT NULL REFERENCES attachments(id),PRIMARY KEY(messageId,attachmentId)
      );
      CREATE VIEW IF NOT EXISTS message_attachments AS
        SELECT messageId,id AS attachmentId FROM attachments WHERE messageId IS NOT NULL
        UNION ALL SELECT messageId,attachmentId FROM fork_attachments;
      CREATE TABLE IF NOT EXISTS fork_member_context(
        chatId TEXT NOT NULL REFERENCES chats(id),botId TEXT NOT NULL REFERENCES bots(id),
        cwd TEXT NOT NULL,seedMessageId TEXT REFERENCES messages(id),PRIMARY KEY(chatId,botId)
      );
      CREATE INDEX IF NOT EXISTS messages_by_chat ON messages(chatId);
      CREATE VIEW IF NOT EXISTS initial_project_chats AS
        SELECT c.id AS chatId FROM chats c
        WHERE NOT EXISTS(SELECT 1 FROM chat_organization o WHERE o.chatId=c.id AND o.archived=1)
        AND NOT EXISTS(SELECT 1 FROM messages m WHERE m.chatId=c.id)
        AND NOT EXISTS(SELECT 1 FROM tasks t WHERE t.chatId=c.id)
        AND NOT EXISTS(SELECT 1 FROM threads t WHERE t.chatId=c.id)
        AND NOT EXISTS(SELECT 1 FROM chat_forks f WHERE f.chatId=c.id)
        AND NOT EXISTS(SELECT 1 FROM fork_member_context f WHERE f.chatId=c.id);
      UPDATE tasks SET status='interrupted',approval=NULL,error='上次运行因应用关闭而中断，可继续发送消息。'
        WHERE status IN ('running','queued','approval');
    `)
    addColumns(this.db, 'agent_terminal_chats', {
      localProvider: 'TEXT', sourceChatId: 'TEXT', sourceThreadId: 'TEXT', transcriptChecked: 'INTEGER NOT NULL DEFAULT 0',
    })
    this.transaction(() => this.db.exec(`INSERT OR IGNORE INTO agent_sessions(chatId,provider)
      SELECT t.chatId,t.localProvider FROM agent_terminal_chats t WHERE t.localProvider IS NOT NULL
        AND NOT EXISTS(SELECT 1 FROM members m WHERE m.chatId=t.chatId);
      UPDATE chats SET kind='agent' WHERE kind='direct' AND id IN (SELECT chatId FROM agent_sessions)`))
    // Preserve approval prompts for workspaces created before the agent settings page.
    this.db.exec(`INSERT OR IGNORE INTO settings(key,value) SELECT 'local-agent-settings',
      CASE WHEN EXISTS(SELECT 1 FROM accounts) OR EXISTS(SELECT 1 FROM chats)
        OR EXISTS(SELECT 1 FROM settings WHERE key='onboarded' AND value='yes')
        THEN '{"permission":"ask"}' ELSE '{}' END;
      INSERT OR IGNORE INTO chat_agent_permissions(chatId,botId,permission)
        SELECT chatId,botId,'default' FROM members`)
    this.transaction(() => {
      addColumns(this.db, 'tasks', {
        verifiedKey: "TEXT NOT NULL DEFAULT ''", runSettings: "TEXT NOT NULL DEFAULT '{}'",
        startedAt: 'TEXT', completedAt: 'TEXT', authExpired: 'INTEGER NOT NULL DEFAULT 0',
        totalTokens: 'INTEGER', turnStats: 'TEXT', inherited: 'INTEGER', groupCutoff: 'INTEGER', chatItemId: 'TEXT',
      })
      addColumns(this.db, 'composer_settings', { planMode: 'INTEGER NOT NULL DEFAULT 0' })
      addColumns(this.db, 'bots', { model: "TEXT NOT NULL DEFAULT ''", effort: "TEXT NOT NULL DEFAULT ''" })
      addColumns(this.db, 'projects', { sectionId: 'TEXT REFERENCES chat_sections(id) ON DELETE SET NULL' })
      addColumns(this.db, 'subagent_entries', { meta: 'TEXT' })
      // Old backups can also supply rows without the two profile fields. A fork
      // copied the original task timestamps, but allocated new message/task IDs.
      this.db.exec(`UPDATE tasks AS t SET inherited=EXISTS(
        SELECT 1 FROM chat_forks f JOIN tasks p ON p.chatId=f.sourceChatId AND p.botId=t.botId
        WHERE f.chatId=t.chatId AND p.accountId=t.accountId AND p.createdAt=t.createdAt
          AND p.startedAt IS t.startedAt AND p.completedAt IS t.completedAt
      ) WHERE inherited IS NULL;
      UPDATE tasks SET totalTokens=m.inputTokens+m.outputTokens FROM token_metrics m
        WHERE tasks.id=m.lastTaskId AND tasks.totalTokens IS NULL AND tasks.inherited=0;
      UPDATE tasks SET turnStats=json_patch('{}',json_object(
          'model',nullif(m.model,''),'inputTokens',m.inputTokens,
          'outputTokens',m.outputTokens,'cacheHitPercent',m.cacheHitPercent))
        FROM token_metrics m WHERE tasks.id=m.lastTaskId AND tasks.chatId=m.chatId
          AND tasks.botId=m.botId AND tasks.turnStats IS NULL;`)
      if (!this.get("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='chat_title_requests'")) {
        this.db.exec(`CREATE TABLE chat_title_requests(chatId TEXT PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,
          messageId TEXT,botId TEXT);
          INSERT INTO chat_title_requests(chatId)
          SELECT c.id FROM chats c JOIN members m ON c.id=m.chatId JOIN bots b ON b.id=m.botId
          WHERE c.kind='direct' AND c.name=b.name
            AND NOT EXISTS (SELECT 1 FROM messages WHERE chatId=c.id)
            AND NOT EXISTS (SELECT 1 FROM chat_forks WHERE chatId=c.id);`)
      }
      if (!this.get("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='native_fork_attachments'")) {
        this.db.exec(`CREATE TABLE native_fork_attachments(
          chatId TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,botId TEXT NOT NULL,
          attachmentId TEXT NOT NULL REFERENCES attachments(id),PRIMARY KEY(chatId,botId,attachmentId))`)
        // Older /fork branches have native prompts with attachment paths but no
        // copied local bubbles. Their first local turn bounds the inherited files.
        for (const f of this.all<ChatMember & { sourceChatId: string; cutoff: string }>(`SELECT f.*,m.botId,coalesce((SELECT min(createdAt) FROM messages WHERE chatId=c.id),c.updatedAt) AS cutoff
          FROM chat_forks f JOIN chats c ON c.id=f.chatId JOIN members m ON m.chatId=c.id ORDER BY c.rowid`)) {
          this.retainNativeAttachments(f.sourceChatId, f.chatId, f.botId, f.cutoff)
        }
      }
      const messages = addColumns(this.db, 'messages', {
        publishSeq: 'INTEGER', replyToMessageId: 'TEXT REFERENCES messages(id)', nativeThreadId: 'TEXT',
        segments: 'TEXT', terminalParts: 'TEXT', terminalBefore: 'TEXT', inputMeta: 'TEXT',
      })
      if (!messages.has('publishSeq')) publishLegacyGroupHistory(this.db)
      // A terminal exchange recovered after an upgrade belongs before the next
      // desktop message. Keep physical rowids stable for existing activity cursors.
      this.db.exec(`CREATE VIEW IF NOT EXISTS message_timeline AS
        SELECT m.*,m.rowid AS arrival,coalesce(a.rowid,m.rowid) AS position,a.id IS NULL AS atPosition
        FROM messages m LEFT JOIN messages a ON a.id=m.terminalBefore AND a.chatId=m.chatId`)
      this.db.exec(`CREATE INDEX IF NOT EXISTS messages_with_anchor
        ON messages(terminalBefore) WHERE terminalBefore IS NOT NULL`)
      this.db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS messages_by_publication
        ON messages(chatId,publishSeq) WHERE publishSeq IS NOT NULL`)
    })
  }
  retainNativeAttachments(sourceId: string, chatId: string, botId: string, cutoff: string | null = null) {
    this.run(`INSERT OR IGNORE INTO native_fork_attachments(chatId,botId,attachmentId)
      SELECT ?,?,a.attachmentId FROM message_attachments a JOIN messages m ON m.id=a.messageId
      WHERE m.chatId=? AND (? IS NULL OR m.createdAt<=?) AND EXISTS (
        SELECT 1 FROM json_each(m.recipients) WHERE value=?)
      UNION ALL SELECT ?,?,attachmentId FROM native_fork_attachments WHERE chatId=? AND botId=?`,
      chatId, botId, sourceId, cutoff, cutoff, botId, chatId, botId, sourceId, botId)
  }
  groupBoundary(chatId: string) {
    return this.required<{seq: number}>(`SELECT coalesce(max(publishSeq),0) AS seq FROM messages
      WHERE chatId=? AND publishSeq IS NOT NULL`, chatId).seq
  }
  publishGroupMessage(chatId: string, messageId: string) {
    const row = this.get<{publishSeq: number}>(`UPDATE messages SET publishSeq=coalesce(publishSeq,
        (SELECT coalesce(max(publishSeq),0)+1 FROM messages WHERE chatId=? AND publishSeq IS NOT NULL))
      WHERE id=? AND chatId=? AND EXISTS (SELECT 1 FROM chats WHERE id=? AND kind='group')
      RETURNING publishSeq`, chatId, messageId, chatId, chatId)
    if (!row) throw new Error('无法在当前群发布这条消息。')
    return row.publishSeq
  }
  #read(sql: string, args: SqlBindings): Statement {
    if (!/^\s*SELECT\b/i.test(sql) || sql.length > 4096 || !args.every(cacheableBinding))
      return prepare(this.db, sql)
    return this.#cached(sql)
  }
  #cached(sql: string): Statement {
    let query = this.#statements.get(sql)
    if (!query) {
      query = prepare(this.db, sql)
      if (this.#statements.size >= 256) this.#statements.delete(this.#statements.keys().next().value!)
      this.#statements.set(sql, query)
    }
    return query
  }
  get<T extends object = RawRow>(sql: string, ...args: SqlBindings): T | undefined {
    const statement = this.#read(sql, args)
    return statement.get(...args) as T | undefined
  }
  // For aggregate queries and rows whose existence is a transaction invariant.
  required<T extends object = RawRow>(sql: string, ...args: SqlBindings): T {
    const row = this.get<T>(sql, ...args)
    if (!row) throw new Error('工作区记录不存在，刷新后重试。')
    return row
  }
  all<T extends object = RawRow>(sql: string, ...args: SqlBindings): T[] {
    const statement = this.#read(sql, args)
    return statement.all(...args) as T[]
  }
  run(sql: string, ...args: SqlBindings) {
    const statement = metadataWrites.has(sql) && args.every(shortValue) ? this.#cached(sql) : prepare(this.db, sql)
    return statement.run(...args)
  }
  updateTurnStats(taskId: string, stats: TurnStats, totalTokens: number | null = null) {
    this.run(`UPDATE tasks SET turnStats=json_patch(coalesce(turnStats,'{}'),?),
      totalTokens=coalesce(?,totalTokens) WHERE id=?`, JSON.stringify(stats), totalTokens, taskId)
  }
  afterCommit(publish: () => void) {
    if (this.#afterCommit) this.#afterCommit.push(publish)
    else this.#publish(publish)
  }
  #publish(listener: () => void) {
    // A write may already be durable. Don't signal a failed send or prevent
    // the next observer from publishing. Never log the listener payload.
    try { listener() }
    catch { console.warn('Workspace notification failed after commit') }
  }
  transaction<T>(action: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    const pending: (() => void)[] = []
    this.#afterCommit = pending
    let result: T
    try {
      result = action()
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    } finally {
      this.#afterCommit = undefined
    }
    // A listener may immediately start another transaction. In particular,
    // a listener failure must never cause a ROLLBACK after a successful COMMIT.
    for (const publish of pending) this.#publish(publish)
    return result
  }
  account(id: string | null) {
    if (!id) throw new Error('账号已移除。')
    const row = this.get<AccountRow>('SELECT * FROM accounts WHERE id=?', id)
    if (!row) throw new Error('账号已移除。')
    return readAccount(row)
  }
  accounts() {
    return this.all<AccountRow>('SELECT * FROM accounts ORDER BY id').map(readAccount)
  }
  composerSettings() {
    return this.all<ComposerRow>('SELECT * FROM composer_settings UNION ALL SELECT * FROM agent_composer_settings').map(row => ({
      ...row, permission: row.permission === 'inherit' ? null : row.permission, planMode: Boolean(row.planMode) || row.permission === 'plan',
    }))
  }

  history(scope?: ListingScope) {
    const ids = scope ? [JSON.stringify(scope.messages)] : []
    const selected = ' IN (SELECT value FROM json_each(?))'
    const byId = scope ? ' WHERE id' + selected : ''
    // The common case is already in display order. Sorting the full text and
    // joining the entire history is necessary only for recovered terminal turns.
    const anchored = this.get('SELECT 1 FROM messages WHERE terminalBefore IS NOT NULL LIMIT 1')
    const timeline = anchored ? 'message_timeline' + byId + ' ORDER BY position,atPosition,arrival'
      : 'messages' + byId + ' ORDER BY rowid'
    const byMessage = new Map<string, Attachment[]>()
    for (const {messageId, fileCount, skippedCount, ...file} of this.all<Attachment & { messageId: string }>(
      `SELECT ma.messageId,a.id,name,size,kind,fileCount,skippedCount FROM message_attachments ma
       JOIN attachments a ON a.id=ma.attachmentId LEFT JOIN attachment_folders f ON f.id=a.id${scope ? " WHERE ma.messageId" + selected : ""} ORDER BY a.rowid`, ...ids,
    )) {
      if (!byMessage.has(messageId)) byMessage.set(messageId, [])
      byMessage.get(messageId)!.push(file.kind === 'folder' ? { ...file, fileCount, skippedCount } : file)
    }
    return {
      messages: this.all<MessageListing>(`SELECT id,chatId,botId,author,name,text,createdAt,recipients,taskId,
        publishSeq,replyToMessageId,nativeThreadId,segments,inputMeta,terminalParts IS NOT NULL AS terminalInput FROM ${timeline}`, ...ids).map((m): StagedMessage => {
        const recipients = readRecipients(m.recipients)
        return {
          ...m,
          attachments: byMessage.get(m.id) || [],
          recipients: recipients ?? [],
          ...(!recipients && {editable:false}),
          segments: m.segments ? readSegments(m.segments) : null,
        }
      }),
      tasks: this.all<TaskRow>(scope
        ? 'SELECT * FROM tasks WHERE messageId' + selected + ' OR id' + selected + ' ORDER BY rowid'
        : 'SELECT * FROM tasks ORDER BY rowid', ...ids, ...(scope ? [JSON.stringify(scope.tasks)] : [])).map((t): DecodedTask => ({
        ...t,
        turnStats: readTurnStats(t.turnStats),
        authExpired: Boolean(t.authExpired),
        runSettings: readTaskSettings(t.runSettings),
        events: readTaskEvents(t.events) ?? [],
        approval: readApproval(t.approval),
      })),
    }
  }

  snapshot(scope?: ListingScope, selected: Record<string,string> = {}) {
    const accounts = this.accounts().map(({ credentialSource, managed, ...account }) => account)
    const byChat = new Map<string, string[]>()
    for (const { chatId, botId } of this.all<ChatMember>('SELECT * FROM members ORDER BY rowid')) {
      if (!byChat.has(chatId)) byChat.set(chatId, [])
      byChat.get(chatId)!.push(botId)
    }
    const sessions = new Map(this.all<SessionRow & {owner:string|null}>(`SELECT s.chatId,s.provider,a.id AS accountId,old.id AS owner FROM agent_sessions s
      LEFT JOIN accounts a ON a.provider=s.provider AND a.identity='native:' || s.provider
      LEFT JOIN threads t ON s.provider IN ('opencode','opencode2','devin') AND t.chatId=s.chatId AND t.botId='agent:' || s.provider
      LEFT JOIN accounts old ON old.id=t.accountId AND (old.provider=s.provider OR (s.provider='opencode2' AND old.provider='opencode'))`).map(row => {
      const provider = accountProvider(row.provider)
      if (isProfileProvider(provider) && row.owner) row.accountId = row.owner
      else if (Object.hasOwn(selected,provider)) row.accountId = selected[provider]!
      return [row.chatId,row]
    }))
    return {
      botPermissionDefaults: this.all<{botId: string; permission: string}>('SELECT * FROM bot_permission_defaults'),
      projectPermissionDefaults: this.all<{projectId: string; provider: string; permission: string}>('SELECT * FROM project_permission_defaults'),
      composerSettings: this.composerSettings(),
      contextUsage: this.all<import('../shared/renderer-models.mts').ContextUsage>('SELECT * FROM context_usage'),
      tokenMetrics: this.all<MetricsRow>('SELECT * FROM token_metrics').map(row => {
        const sessionInputTokens = (row.priorInputTokens || 0) + (row.inputTokens || 0)
        const sessionCachedTokens = (row.priorCachedTokens || 0) + (row.cachedInputTokens || 0)
        const sessionOutputTokens = (row.priorOutputTokens || 0) + (row.outputTokens || 0)
        const sessionDurationMs = (row.priorDurationMs || 0) + (row.durationMs || 0)
        return {
          chatId: row.chatId,
          botId: row.botId,
          model: row.model,
          updatedAt: row.updatedAt,
          turnCount: row.turnCount || 1,
          inputTokens: row.inputTokens,
          cachedInputTokens: row.cachedInputTokens,
          cacheCreationTokens: row.cacheCreationTokens || 0,
          outputTokens: row.outputTokens,
          reasoningTokens: row.reasoningTokens || 0,
          durationMs: row.durationMs,
          tokensPerSecond: row.tokensPerSecond,
          cacheHitPercent: row.cacheHitPercent,
          sessionInputTokens,
          sessionCachedTokens,
          sessionOutputTokens,
          sessionDurationMs,
          sessionTokensPerSecond:
            sessionOutputTokens > 0 && sessionDurationMs > 0
              ? Math.round((sessionOutputTokens / (sessionDurationMs / 1000)) * 10) / 10
              : null,
          sessionCacheHitPercent:
            sessionInputTokens > 0
              ? Math.round((sessionCachedTokens / sessionInputTokens) * 1000) / 10
              : null,
        }
      }),
      quotas: this.all<QuotaRow>('SELECT * FROM quota_usage').map((q): Quota => ({
        ...q, scope: q.model ? 'model' : 'account',
        windows: readQuotaWindows(q.windows),
      })).filter(q => q.windows.length),
      onboarded: this.get("SELECT value FROM settings WHERE key='onboarded'")?.value === 'yes',
      accounts,
      bots: this.all<BotRow>('SELECT * FROM bots ORDER BY rowid').map((b) => ({
        ...b,
        archived: Boolean(b.archived),
      })),
      chatSections: this.all<NamedEntity>('SELECT id,name FROM chat_sections ORDER BY rowid'),
      projects: projectSnapshot(this),
      chats: this.all<ChatListing>(`SELECT c.*,c.rowid AS creationOrder,p.projectId,p.cwd AS initialProjectCwd,
        EXISTS(SELECT 1 FROM initial_project_chats i WHERE i.chatId=c.id) AS canSelectInitialProject,
        f.sourceChatId,o.sectionId,o.pinned,o.unread,o.archived FROM chats c
        LEFT JOIN chat_forks f ON c.id=f.chatId LEFT JOIN chat_organization o ON c.id=o.chatId
        LEFT JOIN chat_projects p ON p.chatId=c.id
        ORDER BY c.updatedAt DESC,c.rowid DESC`).map((c): Chat => ({
        ...c,
        pinned: Boolean(c.pinned), unread: Boolean(c.unread), archived: Boolean(c.archived),
        canSelectInitialProject: Boolean(c.canSelectInitialProject),
        ...(sessions.has(c.id) && { provider:sessions.get(c.id)!.provider, accountId:sessions.get(c.id)!.accountId,
          actorId:'agent:' + sessions.get(c.id)!.provider }),
        members: byChat.get(c.id) || [],
      })),
      ...this.history(scope),
    }
  }
}

export function projectSnapshot(db: Pick<Database, 'all'>) {
  return db.all<{ id: string; name: string; pinned: number; sectionId: string | null; folders: string }>(`SELECT p.id,p.name,p.pinned,p.sectionId,(SELECT json_group_array(path ORDER BY position)
    FROM project_folders WHERE projectId=p.id) AS folders FROM projects p ORDER BY p.pinned DESC,p.rowid`)
    .map(p => ({ ...p, pinned: Boolean(p.pinned), folders: JSON.parse(p.folders) as string[] }))
}
