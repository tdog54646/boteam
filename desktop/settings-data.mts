import type { ZodType } from 'zod'
import { botConfigSchema, groupModeSchema } from './bot-config.mts'
import { storedTurnFields } from './turn-data.mts'
import { quotaWindowSchema } from './account-data.mts'
import { isStoredEvent, isStoredSegment } from '../shared/timeline-data.mts'
import { isRecord as record, hasKey, isSafeInteger, storedJson } from '../shared/guards.mts'
import type { AccountRow, ThreadRow } from './rows.mts'
import { prepare, type RawRow } from './sqlite.mts'
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import { setImmediate as yieldToApp } from 'node:timers/promises'
import { createHash, randomUUID } from 'node:crypto'
import { constants, lstatSync } from 'node:fs'
import { chmod, lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join, relative, sep } from 'node:path'
import { botAvatarBytes } from '../shared/bot-avatar.mts'
import { isPeerMemberKey } from '../shared/bot-peer-member.mts'
import { storedScheduleRule } from '../shared/schedule-rule.mts'
import { commitmentsSchema } from './bot-item-commitments.mts'
import { itemFields } from './bot-item-data.mts'
import { storedAutomation } from './bot-shared-automations.mts'
import { restoredBotPicture } from './bot-pictures.mts'
import { recoverRecentItemClosures } from './bot-item-journal.mts'
import { botHomesRoot, isBotHomeFolderName, legacyBotFolder, registeredBotHome } from './bot-home-storage.mts'
import { profileKeys, profileNames, readProfileBytes } from './bot-files.mts'
import { readProfileCheckpoint } from './bot-profile-recovery.mts'
import { type TopicGuardRow, backupTopicGuard, installTopicGuard, restoredTopicGuard } from './bot-topic-guard.mts'
import { isTopicNote, readTopicStamp, snapshotTopics, topicStamp } from './bot-turn-recall.mts'

interface Home {botId:string; home:string; folder:string; legacy:string}
type BackupHome = Home & {topics: ReturnType<typeof backupTopicGuard>}
type ProfileRevision = {botId:string; revision:string}
type RestoreJournal = {original:string[]; park?:string | null}
type AttachmentFile = {id:string; name:string; kind:string; size:number}
type Validator = (value: unknown) => boolean

const database = 'workspace.sqlite3'
const folders = ['attachments', 'workspaces']
const sidecars = ['-wal', '-shm', '-journal'].map(suffix => database + suffix)
const pendingName = '.boteam-restore-pending'
const parts = [database, ...sidecars, ...folders]
const chunkSize = 1024 * 1024
const archiveId = 0x42544d31
const supportedTables = new Set((
  'settings accounts bots chats projects project_folders chat_projects chat_sections chat_organization chat_forks ' +
  'members messages tasks subagent_entries threads group_delivery composer_settings context_usage token_metrics ' +
  'pending_chat_goals quota_usage attachments attachment_folders fork_attachments fork_member_context ' +
  'chat_title_requests native_fork_attachments schedules schedule_runs channel_chats channel_deliveries channel_events ' +
  'bot_permission_defaults project_permission_defaults bot_profiles bot_pictures bot_groups bot_items bot_item_events bot_item_requests bot_item_links bot_item_pr_purposes bot_item_commitments bot_item_unconfirmed_prs orchestration_handoffs bot_item_journal_pending bot_suggestions bot_shared_automation bot_memory_tidy_runs bot_memory_versions bot_memory_suggestions bot_side_chats chat_agent_permissions agent_terminal_chats ' +
  'agent_sessions agent_composer_settings agent_pending_goals agent_fork_context panel_side_chats panel_side_requests bot_topic_guard'
).split(' '))
const allowedSetting = (key: unknown) => typeof key === 'string' &&
  (['onboarded', 'scheduleLocalZone'].includes(key) || /^notification\./.test(key))
const sqlName = (name: string) => '"' + name.replaceAll('"','""') + '"'
const tables = (db: DatabaseSync) => prepare<{name:string}>(db, "SELECT name FROM sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*'").all().map(r => r.name)
const corrupt = () => new Error('备份文件损坏或格式不兼容。')
const optionalStat = (path: string) => lstat(path).catch(error => { if (error.code !== 'ENOENT') throw error; return null })

function storedHomes(db: DatabaseSync) {
  if (!db.prepare('PRAGMA table_info(bot_profiles)').all().some(column => column.name === 'homeFolder')) return []
  return prepare<{botId:string; homeFolder:string}>(db, 'SELECT botId,homeFolder FROM bot_profiles WHERE homeFolder IS NOT NULL').all()
}

function managedHomes(db: DatabaseSync, root: string) {
  const homes: Home[] = []
  for (const {botId,homeFolder} of storedHomes(db)) {
    const home = registeredBotHome(root, botId, homeFolder)
    if (home) homes.push({botId, home, folder:basename(home), legacy:legacyBotFolder(root, botId)})
  }
  return homes
}

async function currentHomes(root: string) {
  const file = join(root, database)
  if (!await optionalStat(file)) return []
  const db = new DatabaseSync(file, {readOnly:true})
  try { return managedHomes(db, root) } finally { db.close() }
}

const archivedHome = (botId: string) => legacyBotFolder('',botId).split(sep).join('/')

function checkArchivedHomes(db: DatabaseSync, archive: DatabaseSync) {
  const directory = archive.prepare("SELECT 1 FROM files WHERE path=? AND kind='directory'")
  for (const {botId} of storedHomes(db)) {
    if (!directory.get(archivedHome(botId))) throw new Error('备份缺少 Bot 的工作目录，请检查 Bot 文件后重试。')
  }
}

function stableBotFiles(home: string) {
  const before = Object.values(profileNames).map(name => {
    const path = join(home,name)
    return {path, stat: lstatSync(path)}
  })
  if (before.some(({stat}) => !stat.isFile())) throw new Error('备份期间 Bot 文件路径已变化。')
  const profile = Object.fromEntries(Object.entries(profileNames).map(([key,name])=>[key,readProfileBytes(join(home,name))]))
  for (const {path, stat} of before) {
    const after = lstatSync(path)
    if (stat.dev !== after.dev || stat.ino !== after.ino || stat.ctimeMs !== after.ctimeMs || stat.mtimeMs !== after.mtimeMs)
      throw new Error('备份期间 Bot 文件已变化，请在编辑结束后重试。')
  }
  return profile
}

// Freeze each bounded pair before yielding to the app. A native writer may start
// or settle while we stream the rest of the workspace, even within one backup.
function snapshotBotProfiles(root: string, homes: Home[], pending: ProfileRevision[], archive: DatabaseSync) {
  const revisions = new Map(pending.map(row => [row.botId,row.revision]))
  const insert = archive.prepare("INSERT INTO files VALUES(?,'file',?,?,0)")
  const put = archive.prepare('INSERT INTO chunks VALUES(?,0,?)')
  for (const {botId,home} of homes) {
    const revision = revisions.get(botId)
    const profile = revision !== undefined ? readProfileCheckpoint(root,botId,revision) : stableBotFiles(home)
    revisions.delete(botId)
    for (const key of profileKeys) {
      const name = profileNames[key]
      const path = archivedHome(botId) + '/' + name
      const bytes = Buffer.from(profile[key])
      insert.run(path,bytes.length,createHash('sha256').update(bytes).digest('hex'))
      if (bytes.length) put.run(path,bytes)
    }
  }
  if (revisions.size) throw new Error('备份缺少待确认的 Bot 工作目录，请检查 Bot 文件后重试。')
}

const matches = (type: ZodType): Validator => value => type.safeParse(value).success
const listOf = (predicate: Validator): Validator => value => Array.isArray(value) && value.every(predicate)

function archivedJSON(text: unknown): Record<string,unknown>
function archivedJSON(text: unknown, valid: Validator): unknown
function archivedJSON(text: unknown, valid: Validator = record): unknown {
  if (typeof text !== 'string') throw corrupt()
  let value: unknown
  try { value = JSON.parse(text) } catch { throw corrupt() }
  if (!valid(value)) throw corrupt()
  return value
}

// These values are parsed as soon as a window requests a snapshot. Reject
// malformed data during staging, while the current workspace is still intact.
const stringList = listOf(value => typeof value === 'string')
const records = listOf(record)
const archiveFields: Record<string, Record<string, Validator>> = {
  messages: { recipients: stringList, segments: listOf(isStoredSegment), inputMeta: matches(storedTurnFields.inputMeta) },
  tasks: { events: listOf(isStoredEvent), runSettings: matches(storedTurnFields.runSettings),
    approval: matches(storedTurnFields.approval), turnStats: matches(storedTurnFields.turnStats) },
  quota_usage: { windows: listOf(matches(quotaWindowSchema)) },
  attachment_folders: { entries: listOf(item => record(item) && safeRelative(item.path)) },
  bot_profiles: { config: matches(botConfigSchema), memoryCheckpoint: record },
  bot_groups: { replyMode: matches(groupModeSchema) },
  bot_item_commitments: { criteria: matches(commitmentsSchema) },
  bot_items: { options: matches(itemFields.options), questionState: matches(itemFields.questionState) },
  bot_item_events: { changes: matches(itemFields.changes), attachmentIds: matches(itemFields.attachmentIds) },
  bot_memory_tidy_runs: { summary: record, fileCopies: record },
  bot_memory_suggestions: { proof: records },
}

function archiveRow(name: string, cells: unknown): RawRow {
  const row = archivedJSON(cells)
  if (!scalarRow(row)) throw corrupt()
  if (name==='orchestration_handoffs' && (row.binding!=='' || row.messageId!==null ||
      row.requireReport!==undefined && row.requireReport!==0 && row.requireReport!==1 ||
      row.accepted!==0 && row.accepted!==1 || !Number.isSafeInteger(row.createdAt) ||
      typeof row.goalId!=='string' || !row.goalId || typeof row.sourceItem!=='string' || !row.sourceItem ||
      row.recipientItem!==null && typeof row.recipientItem!=='string')) throw corrupt()
  if (name==='schedules' && (
      row.groupId!=null && (typeof row.groupId!=='string' || !row.groupId.trim() || row.groupId.length>160) ||
      row.condition!==undefined && !['always','new_commits','pending_review'].includes(String(row.condition)) ||
      row.condition==='new_commits' && (typeof row.projectId!=='string' || !row.projectId))) throw corrupt()
  if (name==='schedule_runs' && (
      [row.chatId,row.messageId].some(value=>value!=null && (typeof value!=='string' || !value || value.length>160)) ||
      row.commitHead!=null && (typeof row.commitHead!=='string' || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(row.commitHead)) ||
      row.commitScope!=null && (typeof row.commitScope!=='string' || row.commitScope.length>1200))) throw corrupt()
  if (name === 'schedules' && (typeof row.rule !== 'string' || !storedScheduleRule(row.rule))) throw corrupt()
  for (const [key, valid] of Object.entries(archiveFields[name] || {})) {
    // Older records omit columns. SQLite supplies their local schema defaults.
    if (row[key] == null || (key === 'questionState' && row[key] === '')) continue
    archivedJSON(row[key], valid)
  }
  return row
}

function scalarRow(row: Record<string,unknown>): row is RawRow {
  return Object.values(row).every(value => value === null || typeof value === 'string' ||
    (typeof value === 'number' && Number.isFinite(value)))
}

function safeAccount(info: unknown, provider: unknown, identity: unknown) {
  if (typeof identity !== 'string' || typeof provider !== 'string') throw corrupt()
  const data = archivedJSON(info)
  if (provider === 'claude' && identity.startsWith('gateway:')) {
    return JSON.stringify({name:data.name,gatewayUrl:data.gatewayUrl,model:data.model,
      status:'login',reason:'请在远程 Claude 连接中重新填写此设备的网关密钥。'})
  }
  if (provider==='antigravity' && identity.startsWith('agy-cloud:')) {
    const sourceKind=data.sourceKind
    if (typeof sourceKind!=='string' || !['oauth-business','agent-platform','gemini-api-key'].includes(sourceKind)) throw corrupt()
    return JSON.stringify({sourceKind,organization:data.organization,status:'login',reason:'请在「AI 提供商账户」中重新授权该连接。'})
  }
  const { email, plan, organization } = data
  const reason = identity === 'native:' + provider
    ? '请在本机安装并登录该智能体后重试。'
    : '请在「我的 Bot」中为原先绑定的账号重新授权。'
  return JSON.stringify({ email, plan, organization, status: 'login', reason })
}

async function diskSize(path: string, signal?: AbortSignal) {
  signal?.throwIfAborted()
  const stat = await optionalStat(path)
  if (!stat || stat.isSymbolicLink()) return 0
  if (stat.isFile()) return stat.size
  if (!stat.isDirectory()) return 0
  let bytes = 0
  const children = await readdir(path).catch(error => { if (error.code !== 'ENOENT') throw error; return [] })
  for (const name of children) bytes += await diskSize(join(path, name), signal)
  return bytes
}

export async function readStorageUsage(root: string, signal?: AbortSignal) {
  root = await realpath(root)
  const result = { database: 0, attachments: 0, workspaces: 0, worktrees: 0, profiles: 0, other: 0, total: 0 }
  const homes = await currentHomes(root)
  const botRoot = botHomesRoot(root)
  const localBotRoot = dirname(botRoot) === root
  for (const name of await readdir(root)) {
    if (localBotRoot && name === basename(botRoot) && (await optionalStat(botRoot))?.isDirectory()) {
      const owned = new Set(homes.map(({folder}) => folder))
      for (const folder of await readdir(botRoot)) {
        const bytes = await diskSize(join(botRoot, folder), signal)
        result[owned.has(folder) ? 'workspaces' : 'other'] += bytes
        result.total += bytes
      }
      continue
    }
    const bytes = await diskSize(join(root, name), signal)
    result.total += bytes
    if (name === database || sidecars.includes(name)) result.database += bytes
    else if (hasKey(result,name) && [...folders, 'worktrees', 'profiles'].includes(name)) result[name] += bytes
    else result.other += bytes
  }
  if (!localBotRoot) for (const {home} of homes) {
    const bytes = await diskSize(home, signal)
    result.workspaces += bytes
    result.total += bytes
  }
  return result
}

function safeRelative(path: unknown): path is string {
  if (typeof path !== 'string' || path.length > 8192 || path.includes('\0')) return false
  if (process.platform === 'win32' && /[\\:\x00-\x1f<>|"?*]/.test(path)) return false
  return path.split('/').every(part => part && part !== '.' && part !== '..')
}

// Synthetic Worker IDs may appear in inert history. They never authorize
// native thread restoration or serve as a Bot directory or membership key.
const workerId = /^worker:[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u
function safeIdentifier(id: unknown) {
  return safeRelative(id) && !/[\\/:\x00-\x1f]/.test(id)
}

async function walkSnapshot(target: string, path: string, archive: DatabaseSync, signal?: AbortSignal,
  botHome?: BackupHome, attachmentIds?: ReadonlySet<string>) {
  signal?.throwIfAborted()
  const stat = await optionalStat(target)
  if (!stat || stat.isSymbolicLink() || !(stat.isDirectory() || stat.isFile())) return
  if (!safeRelative(path) || await realpath(target) !== target) throw new Error('备份期间工作文件路径已变化。')
  const insert = archive.prepare('INSERT INTO files(path,kind,size,digest,executable) VALUES(?,?,?,?,?)')
  if (stat.isDirectory()) {
    insert.run(path, 'directory', 0, '', 0)
    const entries = await readdir(target)
    for (const name of entries) {
      if (path==='attachments' && attachmentIds && !attachmentIds.has(name)) continue
      if ((path === 'workspaces' && name === '.catalog') || (path === 'workspaces/.bots' && name === '.owners')) continue
      // A case-sensitive volume may also hold an unrelated lowercase note.
      const profile = botHome?.home === target && Object.values(profileNames).find(file => file.toLowerCase() === name.toLowerCase())
      if (profile && (name === profile || !entries.includes(profile))) continue
      await walkSnapshot(join(target, name), path + '/' + name, archive, signal, botHome)
    }
    return
  }
  const put = archive.prepare('INSERT INTO chunks(path,position,bytes) VALUES(?,?,?)')
  const source = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const before = await source.stat()
    if (!before.isFile() || stat.ino !== before.ino || stat.dev !== before.dev) throw new Error('备份期间工作文件已变化。')
    const hash = createHash('sha256')
    const buffer = Buffer.allocUnsafe(chunkSize)
    let position = 0
    for (;;) {
      signal?.throwIfAborted()
      const { bytesRead } = await source.read(buffer)
      if (!bytesRead) break
      const data = buffer.subarray(0, bytesRead)
      put.run(path, position, data)
      hash.update(data)
      position += bytesRead
    }
    const after = await source.stat()
    if (position !== before.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs)
      throw new Error('备份期间工作文件已变化，请在编辑结束后重试。')
    const digest = hash.digest('hex')
    if (botHome && dirname(dirname(target)) === botHome.home && basename(dirname(target)).toLowerCase() === 'memory' && isTopicNote(basename(target)))
      botHome.topics.observe(basename(target),topicStamp(before,digest))
    insert.run(path, 'file', position, digest, before.mode & 0o111 ? 1 : 0)
  } finally { await source.close() }
}

export async function exportWorkspaceBackup(root: string, destination: string, signal?: AbortSignal) {
  const profileRoot = root
  root = await realpath(root)
  const parent = await realpath(dirname(destination))
  if ([root, botHomesRoot(root)].some(dir => parent === dir || parent.startsWith(dir + sep)))
    throw new Error('请选择工作台数据目录以外的备份位置。')
  const temporary = join(parent, '.boteam-export-' + randomUUID())
  const file = await open(temporary, 'wx', 0o600)
  await file.close()
  let source, archive
  try {
    source = new DatabaseSync(join(root, database), { readOnly: true })
    archive = new DatabaseSync(temporary)
    archive.exec(`PRAGMA journal_mode=OFF; PRAGMA application_id=${archiveId}; PRAGMA user_version=1;
      CREATE TABLE metadata(root TEXT NOT NULL);
      CREATE TABLE records(name TEXT NOT NULL, cells TEXT NOT NULL);
      CREATE TABLE files(path TEXT PRIMARY KEY, kind TEXT NOT NULL, size INTEGER NOT NULL, digest TEXT NOT NULL, executable INTEGER NOT NULL);
      CREATE TABLE chunks(path TEXT NOT NULL,position INTEGER NOT NULL,bytes BLOB NOT NULL,PRIMARY KEY(path,position));
      BEGIN;`)
    archive.prepare('INSERT INTO metadata VALUES(?)').run(root)
    source.exec('BEGIN')
    const homes = managedHomes(source, root)
    const names = tables(source)
    const pending = names.includes('bot_profile_pending') ? prepare<ProfileRevision>(source, 'SELECT * FROM bot_profile_pending').all() : []
    snapshotBotProfiles(root, homes, pending, archive)
    const guards = names.includes('bot_topic_guard')
      ? prepare<TopicGuardRow>(source, 'SELECT * FROM bot_topic_guard WHERE botId=?') : null
    const backupHomes = homes.map(item => ({
      ...item, topics: backupTopicGuard(guards?.get(item.botId),snapshotTopics(item.home)),
    }))
    // Encode managed cwd values through the portable legacy path understood by older snapshots.
    const portablePaths = homes.flatMap(({home,folder,legacy}) =>
      [home, join(botHomesRoot(profileRoot),folder), join(profileRoot,relative(root,legacy))]
      .map(path => [path,legacy] as const))
    // Include only snapshots in the portable database. Staged files and
    // recipient-specific copies must not outlive their local task grants.
    const attachmentIds = new Set<string>()
    const put = archive.prepare('INSERT INTO records VALUES(?,?)')
    let processed = 0
    for (const name of names.filter(name => supportedTables.has(name) && name !== 'bot_topic_guard')) {
      for (const row of source.prepare('SELECT * FROM ' + sqlName(name) + ' ORDER BY rowid').iterate()) {
        if (name==='attachments') {
          if (typeof row.scope==='string' && row.scope.startsWith('dispatch:')) continue
          if (typeof row.id!=='string' || !safeIdentifier(row.id)) throw corrupt()
          attachmentIds.add(row.id)
        }
        if (name === 'threads' && typeof row.botId==='string' && workerId.test(row.botId)) continue
        if (name === 'bot_pictures' && row.png !== null) {
          if (!(row.png instanceof Uint8Array) || row.png.length > botAvatarBytes) throw corrupt()
          row.png = Buffer.from(row.png).toString('base64')
        }
        // Transfer edges express obligations only. A portable archive
        // cannot reauthorize a sender, recipient or an invitation.
        if (name==='orchestration_handoffs') { row.messageId=null; row.binding='' }
        if (name === 'accounts') row.info = safeAccount(row.info, row.provider, row.identity)
        if (name === 'settings' && !allowedSetting(row.key)) continue
        for (const key of ['path','cwd']) {
          const value = row[key]
          if (typeof value !== 'string') continue
          const from = portablePaths.find(([path]) => value === path || value.startsWith(path + sep))
          if (from) row[key] = from[1] + value.slice(from[0].length)
        }
        put.run(name, JSON.stringify(row))
        if (++processed % 128 === 0) {
          await yieldToApp()
          signal?.throwIfAborted()
        }
      }
    }
    for (const path of folders) await walkSnapshot(join(root, path), path, archive, signal, undefined, attachmentIds)
    // Snapshot verified physical homes under their portable keys; never follow filesystem links.
    for (const item of backupHomes) {
      await walkSnapshot(item.home, archivedHome(item.botId), archive, signal, item)
      const {denied} = item.topics
      if (denied.size) put.run('bot_topic_guard',JSON.stringify({botId:item.botId,pending:null,denied:JSON.stringify([...denied])}))
    }
    checkArchivedHomes(source, archive)
    const storedFile = archive.prepare('SELECT kind,size FROM files WHERE path=?')
    for (const row of source.prepare('SELECT id,name,kind,size FROM attachments').iterate()) {
      if (typeof row.id!=='string' || !attachmentIds.has(row.id)) continue
      const file = storedFile.get(['attachments',row.id,row.name].join('/'))
      if (!file || (row.kind === 'folder' ? file.kind !== 'directory' : file.kind !== 'file' || row.size !== file.size))
        throw new Error('附件快照缺失或正在更改，请检查附件后重试。')
    }
    signal?.throwIfAborted()
    archive.exec('COMMIT')
    archive.close(); archive = null
    await rename(temporary, destination)
  } finally {
    source?.close(); archive?.close()
    await rm(temporary, { force: true })
  }
}

async function unpackFiles(archive: DatabaseSync, incoming: string, signal?: AbortSignal) {
  const chunks = archive.prepare('SELECT position,bytes FROM chunks WHERE path=? ORDER BY position')
  for (const entry of prepare<{path:string; kind:string; size:number; digest:string; executable:number}>(archive, 'SELECT * FROM files ORDER BY path').iterate()) {
    signal?.throwIfAborted()
    const { path, kind, size, digest } = entry
    if (!safeRelative(path) || !folders.includes(path.split('/', 1)[0] ?? '') ||
        /^workspaces\/\.bots\/\.owners(?:\/|$)/i.test(path.normalize('NFC')) ||
        !Number.isSafeInteger(size) || size < 0) throw corrupt()
    const target = join(incoming, path)
    if (kind === 'directory' && !size) { await mkdir(target, {recursive: true, mode: 0o700}); continue }
    if (kind !== 'file' || !path.includes('/')) throw corrupt()
    const output = await open(target,'wx',0o600)
    try {
      let offset = 0
      const hash = createHash('sha256')
      for (const row of chunks.iterate(path)) {
        if (!(row.bytes instanceof Uint8Array) || row.bytes.length > chunkSize || row.position !== offset) throw corrupt()
        signal?.throwIfAborted()
        await output.writeFile(row.bytes)
        offset += row.bytes.length
        hash.update(row.bytes)
      }
      if (offset !== size || hash.digest('hex') !== digest) throw corrupt()
    } finally { await output.close() }
    if (path.startsWith('attachments/')) await chmod(target,0o400)
    else if (entry.executable === 1) await chmod(target,0o700)
  }
}

// A native thread cannot be rewound. Reuse it only if this installation still
// has the same account binding and the entire local conversation at backup time.
async function sameHistory(source: DatabaseSync, staged: DatabaseSync, chatId: string, signal?: AbortSignal) {
  let compared = 0
  for (const table of ['messages', 'tasks']) {
    const query = 'SELECT * FROM ' + sqlName(table) + ' WHERE chatId=? ORDER BY rowid'
    const local = source.prepare(query).iterate(chatId), saved = staged.prepare(query).iterate(chatId)
    try {
      while (true) {
        const current = local.next(), expected = saved.next()
        if (current.done !== expected.done) return false
        if (current.done || expected.done) break
        // A migration can enrich local turn statistics without advancing native history.
        if (table === 'tasks') {
          delete current.value.turnStats
          delete expected.value.turnStats
        }
        if (JSON.stringify(current.value) !== JSON.stringify(expected.value)) return false
        if (++compared % 128 === 0) {
          await yieldToApp()
          signal?.throwIfAborted()
        }
      }
    } finally { local.return?.(); saved.return?.() }
  }
  return true
}

// A local database supplies the schema. The backup only supplies scalar field values.
async function loadRecords(source: DatabaseSync, staged: DatabaseSync, archive: DatabaseSync, oldRoot: string, root: string, signal?: AbortSignal) {
  const archiveSep = /^([A-Za-z]:\\|\\\\)/.test(oldRoot) ? '\\' : '/'
  const workspacePrefix = oldRoot + archiveSep + 'workspaces' + archiveSep
  const localTables = tables(staged)
  const localBindings = prepare<Pick<AccountRow, 'info'>>(source, 'SELECT info FROM accounts WHERE provider=? AND identity=?')
  // Device credentials never enter the archive. A restore on the same machine
  // keeps its current key only for the very same connection and account ID.
  const localGateway = localTables.includes('claude_gateway_credentials') && prepare<{sealed:Uint8Array}>(source,
    'SELECT c.sealed FROM claude_gateway_credentials c JOIN accounts a ON a.id=c.accountId WHERE a.id=? AND a.provider=? AND a.identity=?')
  const localCloud=localTables.includes('antigravity_connections') && prepare<{config:string;sealed:Uint8Array|null}>(source,
    'SELECT c.config,c.sealed FROM antigravity_connections c JOIN accounts a ON a.id=c.accountId WHERE a.id=? AND a.provider=? AND a.identity=?')
  type Binding = Pick<AccountRow, 'provider' | 'identity'>
  const savedBinding = prepare<Binding>(staged, 'SELECT provider,identity FROM accounts WHERE id=?')
  const knownThread = prepare<Binding & Pick<ThreadRow, 'cwd'>>(source, `SELECT a.provider,a.identity,t.cwd FROM threads t JOIN accounts a ON a.id=t.accountId
    WHERE t.threadId=? AND t.accountId=? AND t.botId=? AND t.chatId=?`)
  const inserts = new Map<string, {keys:string[]; primary:string[]; statement:StatementSync}>()
  let processed = 0
  staged.exec('PRAGMA foreign_keys=OFF; BEGIN')
  const journalTrigger = prepare<{sql:string}>(staged, "SELECT sql FROM sqlite_schema WHERE type='trigger' AND name='bot_item_closed'").get()
  // Import preserves pending closes from the source. Replaying every historic event
  // through the live trigger would incorrectly journal years of work afresh.
  if (journalTrigger) staged.exec('DROP TRIGGER bot_item_closed')
  for (const { name, cells } of archive.prepare('SELECT name,cells FROM records ORDER BY rowid').iterate()) {
    if (++processed % 128 === 0) {
      await yieldToApp()
      signal?.throwIfAborted()
    }
    if (typeof name !== 'string' || !supportedTables.has(name) || !localTables.includes(name)) throw corrupt()
    const row = archiveRow(name, cells)
    for (const key of ['id','botId','chatId','accountId','attachmentId','messageId','projectId','sourceChatId']) {
      if (row[key] == null || safeIdentifier(row[key])) continue
      // Provider actor IDs are database keys and never used as filesystem components.
      if (key === 'botId' && typeof row[key] === 'string' && /^agent:[a-z0-9-]+$/.test(row[key])) continue
      if (name === 'messages' && key === 'botId' && row.author === 'bot' && isPeerMemberKey(row.botId)) continue
      if (key==='botId' && typeof row[key]==='string' && workerId.test(row[key]) &&
          (name==='messages' && row.author==='bot' || ['tasks','context_usage','token_metrics'].includes(name))) continue
      throw corrupt()
    }
    if (name === 'bot_shared_automation') {
      const draft = storedAutomation(row.draft)
      if (!draft) throw corrupt()
      row.draft = JSON.stringify(draft)
    }
    if (name === 'bot_topic_guard') {
      const denied = archivedJSON(row.denied, Array.isArray)
      if (row.pending !== null || !Array.isArray(denied) || denied.some(entry => !Array.isArray(entry) ||
        entry.length !== 2 || typeof entry[0] !== 'string' || !/^[a-f0-9]{64}$/.test(entry[0]) || typeof entry[1] !== 'string')) throw corrupt()
    }
    let cloud: {id:string;config:string;sealed:Uint8Array|null} | undefined
    let gateway: {id:string; sealed:Uint8Array} | undefined
    if (name === 'accounts') {
      const {id, provider, identity} = row
      if (typeof id !== 'string' || typeof provider !== 'string' || typeof identity !== 'string') throw corrupt()
      const binding = localBindings.get(provider, identity)
      row.info = binding?.info || safeAccount(row.info, provider, identity)
      if (provider==='antigravity' && identity.startsWith('agy-cloud:')) {
        if (identity!=='agy-cloud:'+id) throw corrupt()
        const credential=localCloud && localCloud.get(id,provider,identity)
        if (credential && binding) cloud={id,...credential}
        else row.info=safeAccount(row.info,provider,identity)
      }
      if (provider === 'claude' && identity === 'gateway:' + id && localGateway) {
        const credential = localGateway.get(id, provider, identity)
        if (credential) gateway = {id, sealed: credential.sealed}
        else row.info = safeAccount(row.info, provider, identity)
      }
    }
    if (name === 'settings' && !allowedSetting(row.key)) throw corrupt()
    if (name === 'bot_pictures') {
      const {avatar,revision,png,color,outfit} = row
      if (typeof avatar !== 'string' || !isSafeInteger(revision) || (png !== null && typeof png !== 'string') ||
          (color != null && typeof color !== 'string') || (outfit != null && typeof outfit !== 'string')) throw corrupt()
      row.png = restoredBotPicture({avatar,revision,png,color,outfit})
    }
    if (name === 'bot_profiles' && row.homeFolder != null && !isBotHomeFolderName(row.homeFolder)) throw corrupt()
    if (name === 'threads') {
      const {threadId, accountId, botId, chatId} = row
      if (typeof threadId !== 'string' || typeof accountId !== 'string' ||
          typeof botId !== 'string' || typeof chatId !== 'string') throw corrupt()
      const known = knownThread.get(threadId, accountId, botId, chatId)
      const saved = savedBinding.get(accountId)
      if (!known || !saved || known.provider !== saved.provider || known.identity !== saved.identity) continue
      row.cwd = known.cwd
    }
    if (name === 'schedules') row.enabled = 0
    if (name === 'tasks' && typeof row.status === 'string' && ['queued','running','approval','quota','waiting_parent'].includes(row.status)) {
      row.status = 'interrupted'; row.approval = null
    }
    if (name === 'attachments' && (!safeIdentifier(row.name) || typeof row.scope!=='string' || row.scope.startsWith('dispatch:'))) throw corrupt()
    for (const key of ['cwd','path']) {
      if (name === 'threads' && key === 'cwd') continue
      if (typeof row[key] === 'string' && row[key].startsWith(workspacePrefix)) {
        const rel = row[key].slice(oldRoot.length + 1).split(archiveSep).join('/')
        if (!safeRelative(rel)) throw corrupt()
        row[key] = join(root,rel)
      }
    }
    let insert = inserts.get(name)
    if (!insert) {
      const columns = prepare<{name:string; type:string; pk:number}>(staged, 'PRAGMA table_info(' + sqlName(name) + ')').all()
      const keys = Object.keys(row)
      if (!keys.length || keys.some(key => !columns.some(column => column.name === key))) throw corrupt()
      // SQLite permits NULL in a non-integer PRIMARY KEY unless NOT NULL is explicit.
      const primary = columns.filter(column => column.pk && column.type === 'TEXT').map(column => column.name)
      insert = { keys, primary, statement: staged.prepare(`INSERT INTO ${sqlName(name)}(${keys.map(sqlName)}) VALUES(${keys.map(() => '?')})`) }
      inserts.set(name,insert)
    }
    if (Object.keys(row).length !== insert.keys.length || insert.primary.some(key => typeof row[key] !== 'string')) throw corrupt()
    insert.statement.run(...insert.keys.map(key => {
      const value = row[key]
      if (value === undefined || !Object.hasOwn(row,key)) throw corrupt()
      return value
    }))
    if (cloud) staged.prepare('INSERT INTO antigravity_connections(accountId,config,sealed) VALUES(?,?,?)').run(cloud.id,cloud.config,cloud.sealed)
    if (gateway) staged.prepare('INSERT INTO claude_gateway_credentials(accountId,sealed) VALUES(?,?)').run(gateway.id, gateway.sealed)
  }
  // These connections are independent of any chat or archived account. Only
  // the live device database can supply them, never records in the import.
  if (localTables.includes('provider_usage_credentials')) {
    const add=staged.prepare('INSERT INTO provider_usage_credentials(provider,auth,region,workspace,sealed) VALUES(?,?,?,?,?)')
    type DeviceUsage = {provider:string;auth:string;region:string|null;workspace:string|null;sealed:Uint8Array}
    for (const row of prepare<DeviceUsage>(source,'SELECT provider,auth,region,workspace,sealed FROM provider_usage_credentials').all())
      add.run(row.provider,row.auth,row.region,row.workspace,row.sealed)
  }
  if (journalTrigger) {
    staged.exec(journalTrigger.sql)
    recoverRecentItemClosures(staged)
  }
  for (const { chatId } of prepare<{chatId:string}>(staged, 'SELECT DISTINCT chatId FROM threads').all()) {
    if (!await sameHistory(source, staged, chatId, signal)) staged.prepare('DELETE FROM threads WHERE chatId=?').run(chatId)
  }
  staged.exec(`DELETE FROM group_delivery WHERE NOT EXISTS (
    SELECT 1 FROM threads t WHERE t.chatId=group_delivery.chatId AND t.botId=group_delivery.botId AND t.threadId=group_delivery.threadId
  )`)
  if (staged.prepare('PRAGMA foreign_key_check').get()) throw corrupt()
  staged.exec('COMMIT')
}

// Early backups copied the Bot directory (including its versioned manifest and picture)
// but omitted bot_pictures. Reconstruct only a matching, verified image from the staged directory.
async function restoreLegacyPictures(db: DatabaseSync,incoming: string,signal?: AbortSignal) {
  if (!tables(db).includes('bot_pictures')) return
  const known = db.prepare('SELECT 1 FROM bot_pictures WHERE botId=?')
  const withLook = db.prepare('PRAGMA table_info(bot_pictures)').all().some(c=>c.name==='outfit')
  const save = db.prepare(withLook ? 'INSERT INTO bot_pictures(botId,avatar,revision,png,color,outfit) VALUES(?,?,?,?,?,?)' :
    'INSERT INTO bot_pictures(botId,avatar,revision,png) VALUES(?,?,?,?)')
  for (const {botId} of storedHomes(db)) {
    signal?.throwIfAborted()
    if (known.get(botId)) continue
    const home = legacyBotFolder(incoming,botId)
    const path = join(home,'bot.json')
    const stat = await optionalStat(path)
    if (!stat?.isFile() || stat.size > 128*1024) continue
    const saved = storedJson(await readFile(path,'utf8'))
    if (!record(saved) || saved.id !== botId || typeof saved.avatar !== 'string' || !isSafeInteger(saved.avatarRevision) ||
      saved.avatarRevision < 1) continue
    if (saved.avatarColor != null && typeof saved.avatarColor !== 'string' ||
        saved.avatarOutfit != null && typeof saved.avatarOutfit !== 'string') throw corrupt()
    let png = null
    if (saved.avatar.startsWith('upload:')) {
      const image = join(home,'avatar.png')
      const file = await optionalStat(image)
      if (!file?.isFile() || file.size > botAvatarBytes) throw corrupt()
      png = (await readFile(image)).toString('base64')
    }
    const decoded = restoredBotPicture({avatar:saved.avatar,revision:saved.avatarRevision,png,color:saved.avatarColor,outfit:saved.avatarOutfit})
    save.run(botId,saved.avatar,saved.avatarRevision,decoded,...(withLook ? [saved.avatarColor ?? null,saved.avatarOutfit ?? null] : []))
  }
}

export async function stageWorkspaceRestore(root: string, path: string, canCommit = () => true, signal?: AbortSignal) {
  root = await realpath(root)
  const pending = join(root, pendingName)
  if (await optionalStat(pending)) throw new Error('已有待恢复的备份，请重新启动应用。')
  if (!(await lstat(path)).isFile()) throw corrupt()
  const stage = await mkdtemp(join(root, '.boteam-import-'))
  const incoming = join(stage, 'incoming')
  let archive, source, staged
  try {
    await mkdir(incoming, {mode: 0o700})
    for (const folder of folders) await mkdir(join(incoming,folder), {mode: 0o700})
    archive = new DatabaseSync(path,{readOnly:true})
    archive.exec('PRAGMA trusted_schema=OFF; BEGIN')
    if (archive.prepare('PRAGMA application_id').get()?.application_id !== archiveId ||
        archive.prepare('PRAGMA user_version').get()?.user_version !== 1) throw corrupt()
    const actual = prepare<{name:string; type:string; sql:string}>(archive, "SELECT name,type,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'").all()
    if (actual.length !== 4 || actual.some(row => row.type !== 'table' || !/^CREATE TABLE /i.test(row.sql) ||
        !['metadata','records','files','chunks'].includes(row.name))) throw corrupt()
    const oldRoot = archive.prepare('SELECT root FROM metadata').get()?.root
    if (typeof oldRoot !== 'string' || !oldRoot) throw corrupt()
    source = new DatabaseSync(join(root, database), {readOnly:true})
    const initialVersion = source.prepare('PRAGMA data_version').get()?.data_version
    const output = join(incoming, database)
    const empty = await open(output,'wx',0o600)
    await empty.close()
    staged = new DatabaseSync(output)
    source.exec('BEGIN')
    // Copy definitions from this installation, never triggers or SQL from the chosen file.
    const schema = prepare<{sql:string}>(source, `SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL AND name NOT GLOB 'sqlite_*'
      ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'view' THEN 1 WHEN 'index' THEN 2 ELSE 3 END,rowid`)
    for (const entry of schema.iterate()) staged.exec(entry.sql)
    installTopicGuard(staged)
    await loadRecords(source, staged, archive, oldRoot, root, signal)
    checkArchivedHomes(staged, archive)
    await unpackFiles(archive, incoming, signal)
    const updateGuard = staged.prepare('UPDATE bot_topic_guard SET denied=? WHERE botId=?')
    for (const row of prepare<TopicGuardRow & {botId:string}>(staged, 'SELECT * FROM bot_topic_guard').all()) {
      signal?.throwIfAborted()
      // An isolated note can enter the first 100 after other files are moved.
      const folder = join(legacyBotFolder(incoming,row.botId),'memory')
      const denied = await restoredTopicGuard(row,await readdir(folder),async name => {
        signal?.throwIfAborted()
        const path = join(folder,name), info = await lstat(path)
        if (!info.isFile() || info.nlink !== 1) throw corrupt()
        return readTopicStamp(path,info)
      })
      updateGuard.run(denied,row.botId)
    }
    await restoreLegacyPictures(staged,incoming,signal)
    for (const row of prepare<AttachmentFile>(staged, 'SELECT id,name,kind,size FROM attachments').iterate()) {
      const file = await optionalStat(join(incoming, 'attachments', row.id, row.name))
      if (!file || (row.kind === 'folder' ? !file.isDirectory() : !file.isFile() || file.size !== row.size)) throw corrupt()
    }
    source.exec('COMMIT')
    signal?.throwIfAborted()
    if (source.prepare('PRAGMA data_version').get()?.data_version !== initialVersion || !canCommit())
      throw new Error('工作台数据正在更新，请等待当前操作结束后再恢复。')
    staged.close(); staged = null
    source.close(); source = null
    archive.close(); archive = null
    await rename(stage,pending)
  } finally {
    staged?.close(); source?.close(); archive?.close()
    await rm(stage,{recursive:true,force:true})
  }
}

// An interrupted restore is retried before opening the live database. Validate the
// entire journal first, including the legacy array format, before moving a file.
function restoreJournal(text: string): RestoreJournal {
  const saved = archivedJSON(text, value => record(value) || Array.isArray(value))
  const data = Array.isArray(saved) ? {original:saved} : saved
  if (!record(data) || !Array.isArray(data.original) ||
      !data.original.every(name => typeof name === 'string' && parts.includes(name)) ||
      new Set(data.original).size !== data.original.length) throw corrupt()
  const park = data.park
  if (park != null && (typeof park !== 'string' || !/^\.boteam-restore-[0-9a-f-]{36}$/.test(park)))
    throw corrupt()
  return {original:data.original,park}
}

// Called before SQLite or the native adapters open. Each rename stays on the same volume.
// The journal also lets a subsequent launch roll back an interrupted directory swap.
export async function applyWorkspaceRestore(root: string) {
  const info = await optionalStat(join(root,pendingName))
  if (!info) return
  if (!info.isDirectory() || info.isSymbolicLink()) throw corrupt()
  root = await realpath(root)
  const pending = join(root,pendingName)
  const previous = join(pending,'previous'), incoming = join(pending,'incoming')
  const journal = join(pending,'applying.json')
  const botRoot = botHomesRoot(root)
  const journalInfo = await optionalStat(journal)
  if (journalInfo && !journalInfo.isFile()) throw corrupt()
  const record = journalInfo ? restoreJournal(await readFile(journal,'utf8')) : null
  async function parkedDirectory(record: RestoreJournal | null) {
    if (!record?.park) return null
    if (await realpath(botRoot) !== botRoot) throw corrupt()
    const park = join(botRoot, record.park)
    const stat = await optionalStat(park)
    if (!stat) return null
    if (!stat.isDirectory()) throw corrupt()
    return park
  }
  async function cleanup(record: RestoreJournal | null) {
    const park = await parkedDirectory(record)
    if (park) await rm(park,{recursive:true})
    await rm(pending,{recursive:true,force:true})
  }
  const done = join(pending,'done')
  const completed = await optionalStat(done)
  if (completed) {
    if (!completed.isFile() || await readFile(done,'utf8') !== '1') throw corrupt()
    await cleanup(record)
    return
  }
  const staged = await optionalStat(incoming)
  if (staged && !staged.isDirectory()) throw corrupt()
  async function rollBack(record: RestoreJournal) {
    const {original} = record
    const park = await parkedDirectory(record)
    const prior = await optionalStat(previous)
    if (!prior?.isDirectory()) throw corrupt()
    const parked = park ? await readdir(park) : []
    if (park) for (const folder of parked) {
      if (!isBotHomeFolderName(folder) || !(await lstat(join(park,folder))).isDirectory()) throw corrupt()
      if (await optionalStat(join(botRoot,folder))) throw new Error('Bot 目录在恢复期间被占用，请移开该目录后重新启动。')
    }
    // Validate the full swap before deleting a live file. An interrupted rollback
    // may already have moved some originals back into the profile.
    const changes = []
    for (const name of parts) {
      const old = join(previous,name), target = join(root,name)
      const saved = await optionalStat(old), live = await optionalStat(target)
      if (saved && !original.includes(name)) throw corrupt()
      if (original.includes(name) && !saved && !live) throw corrupt()
      if (saved && !(folders.includes(name) ? saved.isDirectory() : saved.isFile())) throw corrupt()
      if (!saved && original.includes(name)) continue
      if (live && (name === database && !saved || await optionalStat(join(incoming,name)))) throw corrupt()
      changes.push({target, original: saved ? old : null})
    }
    for (const change of changes) {
      await rm(change.target,{recursive:true,force:true})
      if (change.original) await rename(change.original,change.target)
    }
    if (park) for (const folder of parked) await rename(join(park,folder),join(botRoot,folder))
    await cleanup(record)
  }
  if (record) { await rollBack(record); return }
  const prior = await optionalStat(previous)
  if (!staged || (prior && (!prior.isDirectory() || (await readdir(previous)).length))) throw corrupt()
  for (const name of [database,...folders]) {
    const item = await optionalStat(join(incoming,name))
    if (item && !(name === database ? item.isFile() : item.isDirectory())) throw corrupt()
  }
  const homes = await currentHomes(root)
  const original = []
  for (const name of parts) if (await optionalStat(join(root,name))) original.push(name)
  const next = {original, park:homes.length ? '.boteam-restore-' + randomUUID() : null}
  await mkdir(previous, {recursive:true, mode:0o700})
  const temporary = join(pending,'journal.tmp')
  await rm(temporary,{force:true})
  await writeFile(temporary,JSON.stringify(next),{mode:0o600, flag:'wx'})
  await rename(temporary,journal)
  try {
    if (next.park) {
      // Keep this swap on the Bot volume even if the Electron profile is mounted elsewhere.
      const park = join(botRoot,next.park)
      await mkdir(park, {mode:0o700})
      for (const {home,folder} of homes) await rename(home,join(park,folder))
    }
    for (const name of original) await rename(join(root,name),join(previous,name))
    for (const name of [database,...folders]) await rename(join(incoming,name),join(root,name))
    await writeFile(temporary,'1',{mode:0o600, flag:'wx'})
    await rename(temporary,done)
  } catch (error) {
    await rollBack(next)
    throw new Error('恢复失败，已恢复原工作台。',{cause:error})
  }
  await cleanup(next)
}
