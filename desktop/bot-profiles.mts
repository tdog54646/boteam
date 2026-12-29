import type { Bot } from '../shared/renderer-models.mts'
import { defaultGroupMode } from '../shared/initial-recipients.mts'
import type { AccountOperations, ActorDirectory, TaskControl, WorkspaceResources } from './workspace-resources.mts'
import type { Accounts } from './accounts.mts'
import type { PatrolSource } from './bot-service-types.mts'
import type { ChannelPermissions } from './channels/permissions.mts'
import type { ChatCreation } from '../shared/chat-commands.mts'
import type { UsageLimitRuns } from './usage-limit-runs.mts'
import type { Database } from './database.mts'
import type { BotRow } from './rows.mts'
import type { BotItem } from './bot-item-types.mts'
import type {
  AvatarColumns, BotConfig, BotConfigPatch, BotFilePatch, BotFiles, BotGroupInput, BotGroupMode,
  BotHome, BotProfileAction, BotProfileRow, BotPromptOptions, BotWorkspaceKind, PeerMember,
} from './bot-types.mts'
import { errorMessage } from './errors.mts'
import { randomUUID } from 'node:crypto'
import { basename, join } from 'node:path'
import { realpathSync, statSync } from 'node:fs'
import { soulSpecialty } from './bot-soul-draft.mts'
import { botHomesRoot, ensureBotHomeDirectory, registeredBotHome } from './bot-home-storage.mts'
import { ensureBotHomeTemplate } from './bot-home-template.mts'
import { flushItemJournal, installItemJournal } from './bot-item-journal.mts'
import { botFiles, saveBotFiles, readProfileBytes } from './bot-files.mts'
import { BotSoulSetup } from './bot-soul-setup.mts'
import { BotTurnMemory } from './bot-turn-memory.mts'
import { quickAddMemory } from './bot-turn-merge.mts'
import { editMemoryFact, memoryFacts } from './bot-memory-facts.mts'
import { memoryDate } from './bot-memory-archive.mts'
import { BotMaintenance } from './bot-maintenance.mts'
import { installMaintenanceResults, maintenanceRuns } from './bot-maintenance-results.mts'
import { recallPrompt } from './bot-turn-recall.mts'
import { BotPictures } from './bot-pictures.mts'
import { BotItems } from './bot-items.mts'
import { BotSuggestions, type BotSuggestion } from './bot-suggestions.mts'
import { changeBotConfig, groupModeSchema, readBotConfig, readGroupMode, storedBotConfig } from './bot-config.mts'
import { agentCatalog, agentsById } from '../shared/agent-catalog.mts'
import { nativeLoginMessage } from '../shared/auth-errors.mts'
import { readAgentSettings } from './agent-settings.mts'

type ProfileContext = AccountOperations & Pick<ActorDirectory, 'bot' | 'chatBot'> & Pick<TaskControl, 'event' | 'interruptTask'> &
  Pick<WorkspaceResources, 'db' | 'lifetime' | 'notify' | 'root' | 'closed' | 'threadEdits' | 'adapters' | 'bindingRevisions'> & {
    accounts: Pick<Accounts, 'locateSystem' | 'systemDefault' | 'current' | 'updating'>
    botServices: PatrolSource
    channels: {permissions: Pick<ChannelPermissions, 'reset'>}
    peerGroups: { save(chatId: string, members: PeerMember[]): void }
    usageLimits: Pick<UsageLimitRuns, 'itemsChanged'>
    members(ids: string[]): BotRow[]
    agentPermission(provider: string): string
    insertChat(id: string, data: ChatCreation, group?: {lead:string}): void
  }

const invalid = () => new Error('Bot 设置无效，请检查选项。')
const active = "('queued','running','approval')"
const bounded = (value: unknown, max: number): value is string => typeof value === 'string' && !value.includes('\0') && value.length <= max

export class BotProfiles {
  readonly workspace: ProfileContext
  readonly db: Database
  readonly homeErrors: Map<string, string>
  readonly pictures: BotPictures
  readonly items: BotItems
  readonly suggestions: BotSuggestions
  readonly turnMemory: BotTurnMemory
  readonly maintenance: BotMaintenance
  readonly soulSetup: BotSoulSetup

  constructor(workspace: ProfileContext) {
    this.workspace = workspace
    this.db = workspace.db
    this.homeErrors = new Map()
    // Channel, peer, webhook and group queries share the same fallback as the UI.
    this.db.db.function('bot_paused', {deterministic:true, directOnly:true}, text =>
      text == null || text === '{}' ? 0 : Number(typeof text !== 'string' || readBotConfig(text).paused))
    this.db.db.exec(`
      CREATE TABLE IF NOT EXISTS bot_profiles(
        botId TEXT PRIMARY KEY REFERENCES bots(id) ON DELETE CASCADE,
        homeChatId TEXT UNIQUE REFERENCES chats(id) ON DELETE SET NULL, config TEXT NOT NULL DEFAULT '{}',
        patrolSince INTEGER NOT NULL,tidySince INTEGER NOT NULL,lastPatrol INTEGER NOT NULL DEFAULT 0,
        lastTidy INTEGER NOT NULL DEFAULT 0,memoryCursor INTEGER NOT NULL DEFAULT 0,maintenanceError TEXT NOT NULL DEFAULT '');
      CREATE TABLE IF NOT EXISTS bot_side_chats(
        chatId TEXT PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,botId TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE);
      CREATE TABLE IF NOT EXISTS bot_groups(
        chatId TEXT PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,replyMode TEXT NOT NULL,
        usesBotWorkspace INTEGER NOT NULL DEFAULT 1);
      INSERT OR IGNORE INTO bot_profiles(botId,patrolSince,tidySince)
        SELECT id,unixepoch()*1000,unixepoch()*1000 FROM bots;
      DROP TRIGGER IF EXISTS bot_new_profile;`)
    this.pictures = new BotPictures(this.db)
    this.items = new BotItems(this.db,id=>{
      this.syncJournal(id)
      this.workspace.usageLimits?.itemsChanged()
    },id=>this.workspace.interruptTask(id))
    installItemJournal(this.db)
    this.suggestions = new BotSuggestions(this.db)
    if (!this.db.all('PRAGMA table_info(bot_groups)').some(column => column.name === 'usesBotWorkspace'))
      this.db.db.exec('ALTER TABLE bot_groups ADD COLUMN usesBotWorkspace INTEGER NOT NULL DEFAULT 1')
    if (!this.db.all('PRAGMA table_info(bot_profiles)').some(column => column.name === 'homeFolder'))
      this.db.db.exec('ALTER TABLE bot_profiles ADD COLUMN homeFolder TEXT')
    this.turnMemory = new BotTurnMemory(this)
    installMaintenanceResults(this.db)
    this.maintenance = new BotMaintenance(this)
    // Give active Bots first choice of the plain name when an archived Bot shares it.
    for (const {id} of this.db.all<{ id: string }>('SELECT id FROM bots ORDER BY archived,rowid')) {
      try { this.home(id) }
      catch (error) { this.homeErrors.set(id,errorMessage(error).slice(0,350)) }
    }
    this.db.transaction(() => {
      // Only backfill pre-policy local groups once. A later policy removal
      // must not re-enable delegation when the workspace reopens.
      if (this.db.run("INSERT OR IGNORE INTO settings(key,value) VALUES('group-collaboration-defaults','1')").changes)
        this.db.run(`INSERT OR IGNORE INTO bot_groups(chatId,replyMode,usesBotWorkspace)
          SELECT c.id,?,0 FROM chats c WHERE c.kind='group'
            AND NOT EXISTS(SELECT 1 FROM channel_chats cc WHERE cc.chatId=c.id)`,JSON.stringify(defaultGroupMode))
      this.detachArchivedBots()
    })
    this.soulSetup = new BotSoulSetup(this)
  }
  detachArchivedBots() {
    // Legacy project chats keep their original members for history and directory lookups.
    this.db.db.exec(`
      UPDATE bot_groups SET replyMode=json_remove(json_set(replyMode,'$.kind','mentions'),'$.botId')
        WHERE usesBotWorkspace=1 AND json_valid(replyMode) AND json_extract(replyMode,'$.kind')='bot'
          AND json_extract(replyMode,'$.botId') IN (SELECT id FROM bots WHERE archived=1);
      DELETE FROM members WHERE chatId IN (SELECT chatId FROM bot_groups WHERE usesBotWorkspace=1)
        AND botId IN (SELECT id FROM bots WHERE archived=1);
      UPDATE channels SET botId='' WHERE botId IN (SELECT id FROM bots WHERE archived=1);
    `)
  }
  row(id: string): BotProfileRow {
    if (typeof id !== 'string') throw invalid()
    this.workspace.bot(id)
    let row = this.db.get<BotProfileRow>('SELECT * FROM bot_profiles WHERE botId=?',id)
    if (!row) {
      const now = Date.now()
      this.db.run('INSERT INTO bot_profiles(botId,patrolSince,tidySince) VALUES(?,?,?)',id,now,now)
      row = this.db.get<BotProfileRow>('SELECT * FROM bot_profiles WHERE botId=?',id)
    }
    if (!row) throw invalid()
    return row
  }
  home(id: string): string {
    const bot = this.db.get<BotHome>(`SELECT b.id,b.name,b.archived,b.accountId,a.provider,p.homeFolder,pic.avatar,pic.revision AS avatarRevision,pic.color AS avatarColor,pic.outfit AS avatarOutfit FROM bots b
      LEFT JOIN bot_pictures pic ON pic.botId=b.id
      LEFT JOIN accounts a ON a.id=b.accountId LEFT JOIN bot_profiles p ON p.botId=b.id WHERE b.id=?`, id)
    if (!bot || (!bot.archived && !bot.provider)) throw invalid()
    if (bot.archived && !bot.provider) {
      const last = this.db.get<{ tool: string }>('SELECT tool FROM tasks WHERE botId=? AND accountId=? ORDER BY rowid DESC LIMIT 1',id,bot.accountId)
      const candidates = agentCatalog.filter(agent => agent.chat && agent.command === basename(last?.tool || ''))
      bot.provider = candidates.length === 1 ? candidates[0]?.id ?? null : null
    }
    if (!bot.homeFolder) this.db.run(`INSERT OR IGNORE INTO bot_profiles(botId,patrolSince,tidySince)
      VALUES(?,unixepoch()*1000,unixepoch()*1000)`,id)
    const reserved = this.db.all<{ homeFolder: string }>('SELECT homeFolder FROM bot_profiles WHERE homeFolder IS NOT NULL AND botId<>?',id)
    const {homePath,folder,legacyPath} = ensureBotHomeDirectory(this.workspace.root,bot,bot.homeFolder,reserved.map(row=>row.homeFolder))
    this.pictures.ensureFile(id,bot.avatar,homePath)
    ensureBotHomeTemplate(homePath,bot,new Date(),{seedEmptyProfileFiles:!bot.homeFolder})
    if (folder !== bot.homeFolder) {
      // Bound native threads keep the launch path. Delegation also pins the physical directory.
      const canonical = realpathSync(homePath), stat = statSync(canonical,{bigint:true})
      for (const table of ['bot_delegations','group_reviews']) {
        if (this.db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?",table))
          this.db.run('UPDATE '+table+' SET canonicalCwd=? WHERE cwd=? AND canonicalCwd=? AND directoryIdentity=?',
            canonical,legacyPath,legacyPath,stat.dev+':'+stat.ino)
      }
      this.db.run('UPDATE bot_profiles SET homeFolder=? WHERE botId=?',folder,id)
    }
    const {active,recovery}=this.turnMemory
    if (recovery.pending.has(id) && !active.get(id)?.writers) {
      recovery.recover(id,homePath)
      this.maintenance.memory.recover(id)
    }
    this.homeErrors.delete(id)
    try { flushItemJournal(this.db,id,homePath) }
    catch { this.homeErrors.set(id,'事项日志尚未写入，将在下次访问时重试。') }
    return homePath
  }
  syncJournal(id: string) {
    if (this.db.db.isTransaction || !this.db.get('SELECT 1 FROM bot_item_journal_pending WHERE botId=? LIMIT 1',id)) return
    try { this.home(id) }
    catch { this.homeErrors.set(id,'事项日志尚未写入，请检查 Bot 工作目录。') }
  }
  specialty(id: string) {
    const live=this.turnMemory.active.get(id)
    if (live?.writers) return soulSpecialty(live.soul)
    if (this.turnMemory.recovery.pending.has(id)) return null
    const row=this.db.get<{homeFolder:string|null}>('SELECT homeFolder FROM bot_profiles WHERE botId=?',id)
    try {
      const path=row?.homeFolder && registeredBotHome(this.workspace.root,id,row.homeFolder)
      if (!path) return null
      const text=new TextDecoder('utf-8',{fatal:true}).decode(readProfileBytes(join(path,'SOUL.md')))
      if (registeredBotHome(this.workspace.root,id,row.homeFolder)!==path) return null
      return soulSpecialty(text)
    } catch { return null }
  }
  files(id: string): BotFiles { return botFiles(this.home(id)) }
  // A native agent may have changed the shared files before its turn is
  // accepted. Neither the settings editor nor history may bless those bytes.
  trustedFiles(id: string): BotFiles { return this.turnMemory.forRecall(id,this.files(id)) }
  writableFiles(id: string): BotFiles {
    const files=this.files(id)
    if (this.turnMemory.forRecall(id,files).revision!==files.revision)
      throw new Error('Bot 正在更新灵魂或记忆，请在本轮结束后再试。')
    return files
  }
  saveProfile(id: string, patch: BotFilePatch) {
    this.row(id)
    const before=this.writableFiles(id)
    const after=saveBotFiles(before.homePath,patch)
    if (before.soul!==after.soul) this.turnMemory.trustedSoul(id,after.soul)
    if (before.soul!==after.soul) this.db.run('UPDATE bot_profiles SET soulPending=0 WHERE botId=?',id)
    if (before.memory!==after.memory) {
      this.turnMemory.trustedMemory(id,after.memory)
      this.maintenance.memory.commitChange(id,before,after.memory,{source:'manual'},after)
    }
    return after
  }
  config(row: Pick<BotProfileRow, 'config'>): BotConfig {
    return readBotConfig(row.config)
  }
  snapshot(state: Pick<ReturnType<Database['snapshot']>, 'bots' | 'chats'>) {
    const byId = new Map(this.db.all<BotProfileRow & AvatarColumns>('SELECT p.*,pic.avatar,pic.revision AS avatarRevision,pic.color AS avatarColor,pic.outfit AS avatarOutfit FROM bot_profiles p LEFT JOIN bot_pictures pic ON pic.botId=p.botId').map(row=>[row.botId,row]))
    const memoryVersions=new Map(this.db.all<{ botId: string, version: number, undone: number }>(`SELECT botId,max(rowid) AS version,sum(state='undone') AS undone
      FROM bot_memory_tidy_runs GROUP BY botId`).map(r=>[r.botId,r.version+'-'+r.undone]))
    const listed = this.items.list()
    const liveTasks = new Set(listed.length ? this.db.all<{ id: string }>(`SELECT id FROM tasks WHERE status IN ${active}
      UNION SELECT d.parentTaskId FROM bot_delegations d JOIN bot_delegation_children c ON c.delegationId=d.id
        JOIN tasks t ON t.id=c.childTaskId WHERE d.stopped=0 AND t.status IN ${active}
      UNION SELECT d.parentTaskId FROM group_reviews d JOIN group_review_children c ON c.delegationId=d.id
        JOIN tasks t ON t.id=c.taskId WHERE d.stopped=0 AND t.status IN ${active}`).map(task => task.id) : [])
    const liveItems = new Set(listed.length ? this.db.all<{ chatItemId: string }>(`SELECT chatItemId FROM tasks WHERE chatItemId IS NOT NULL AND status IN ${active}`).map(task => task.chatItemId) : [])
    const items = new Map<string, BotItem[]>()
    for (const item of listed) {
      if (!items.has(item.botId)) items.set(item.botId,[])
      items.get(item.botId)!.push(item)
    }
    const now = Date.now()
    const suggestions = new Map<string, BotSuggestion[]>()
    for (const entry of this.suggestions.listed(now)) {
      if (!suggestions.has(entry.botId)) suggestions.set(entry.botId,[])
      suggestions.get(entry.botId)!.push(entry)
    }
    const sideChats = new Map(this.db.all<{ chatId: string, botId: string }>('SELECT * FROM bot_side_chats').map(row=>[row.chatId,row.botId]))
    const channels = new Map(this.db.all<{ chatId: string, botId: string }>('SELECT chatId,botId FROM channel_chats').map(row=>[row.chatId,row.botId]))
    const homes = new Map<string, string>(), groups = new Map(this.db.all<{ chatId: string, replyMode: string, usesBotWorkspace: number }>('SELECT * FROM bot_groups').map(row=>[row.chatId,row]))
    const bots = state.bots.map((bot): Bot => {
      const row: Partial<BotProfileRow & AvatarColumns> = byId.get(bot.id) ?? {}
      const config = this.config({config:row.config ?? '{}'})
      if (row.homeChatId) homes.set(row.homeChatId,bot.id)
      return Object.assign(bot,config,{avatar:row.avatar,avatarColor:row.avatarColor,avatarOutfit:row.avatarOutfit,avatarRevision:row.avatarRevision ?? 0,homeChatId:row.homeChatId ?? null,homePath:row.homeFolder ? join(botHomesRoot(this.workspace.root),row.homeFolder) : null,
        suggestions:suggestions.get(bot.id) || [],homeError:this.homeErrors.has(bot.id),
        patrolRunning:this.maintenance.looking.has(bot.id),tidyRunning:this.maintenance.tidyRunning(bot.id),tidyStopped:!!row.tidyStopped,
        soulPending:Boolean(row.soulPending && config.tidyUp.autoLearn),
        lastPatrol:row.lastPatrol ?? null,lastTidy:row.lastTidy ?? null,memoryVersion:memoryVersions.get(bot.id),soulVersion:this.turnMemory.soulVersions.get(bot.id),
        patrolRuns:maintenanceRuns(row.patrolRuns),tidyRuns:maintenanceRuns(row.tidyRuns),
        items:(items.get(bot.id) || []).map(item => this.maintenance.itemView(item,config.itemsStale,now,!!item.delivery?.active || liveTasks.has(item.taskId) || liveItems.has(item.id) || item.links.some(link => link.kind==='dispatch' && liveTasks.has(link.ref))))})
    })
    for (const chat of state.chats) {
      if (homes.has(chat.id)) chat.homeBotId = homes.get(chat.id)
      if (sideChats.has(chat.id)) chat.sideBotId = sideChats.get(chat.id)
      if (channels.has(chat.id)) chat.channelBotId = channels.get(chat.id)
      const group = groups.get(chat.id)
      if (group) Object.assign(chat,{botGroup:Boolean(group.usesBotWorkspace),replyMode:readGroupMode(group.replyMode)})
    }
    return bots
  }
  configure(p: BotConfigPatch) {
    const row = this.row(p.id), previous = this.config(row)
    const config = changeBotConfig(previous,p)
    const patrolSince = !previous.lookAround.on && config.lookAround.on ? Date.now() : row.patrolSince
    const restart = !previous.tidyUp.on && config.tidyUp.on
    const tidySince = restart ? Date.now() : row.tidySince
    // Do not backfill private statements sent while the owner had opted out.
    if (!previous.tidyUp.autoLearn && config.tidyUp.autoLearn)
      config.autoLearnAfter = {at:new Date().toISOString(),
        seq:this.db.required<{ seq: number }>('SELECT coalesce(max(rowid),0) AS seq FROM messages').seq}
    this.db.run(`UPDATE bot_profiles SET config=?,patrolSince=?,tidySince=?,
      tidyFailures=CASE WHEN ? THEN 0 ELSE tidyFailures END,tidyStopped=CASE WHEN ? THEN 0 ELSE tidyStopped END
      WHERE botId=?`,JSON.stringify(config),patrolSince,tidySince,+restart,+restart,p.id)
    return config
  }
  isPaused(id: string) {
    return !!this.db.get("SELECT 1 FROM bot_profiles WHERE botId=? AND bot_paused(config)=1",id)
  }
  setUnread(id: string, unread: boolean) {
    const row = this.row(id)
    if (typeof unread !== 'boolean') throw invalid()
    if (unread) {
      const chatId = row.homeChatId || this.openHome(id)
      this.db.run(`INSERT INTO chat_organization(chatId,unread) VALUES(?,1)
        ON CONFLICT(chatId) DO UPDATE SET unread=1`,chatId)
    } else {
      this.db.transaction(() => {
        this.db.run(`UPDATE chat_organization SET unread=0 WHERE unread=1 AND
          (chatId=? OR chatId IN (SELECT chatId FROM bot_side_chats WHERE botId=?))`,row.homeChatId,id)
        this.db.run(`UPDATE group_review_children SET unread=0 WHERE unread=1 AND
          taskId IN (SELECT id FROM tasks WHERE botId=?)`,id)
      })
    }
  }
  allows(id: string, channel: string, sender: string) {
    const config = this.config(this.row(id))
    return !config.paused && config.connectors.includes(channel) &&
      (config.access.mode === 'channel' || config.access.mode === 'allowlist' && config.access.members.some(m=>m.channel===channel && m.sender===sender))
  }
  forgetChannelMembers(channel: string) {
    // Platform sender IDs belong to the connected app/workspace. A replacement gets a fresh list.
    for (const row of this.db.all<Pick<BotProfileRow, 'botId' | 'config'>>('SELECT botId,config FROM bot_profiles')) {
      const config = storedBotConfig(row.config)
      if (!config) continue
      const keep = config.access.members.filter(member => member.channel !== channel)
      if (keep.length === config.access.members.length) continue
      config.access.members = keep
      this.db.run('UPDATE bot_profiles SET config=? WHERE botId=?',JSON.stringify(config),row.botId)
    }
  }
  openHome(id: string): string {
    const row = this.row(id)
    this.home(id)
    if (row.homeChatId) {
      this.db.run('UPDATE chat_organization SET archived=0 WHERE chatId=? AND archived=1',row.homeChatId)
      return row.homeChatId
    }
    const createHome = () => {
      const chatId = randomUUID()
      this.workspace.insertChat(chatId,{kind:'direct',members:[id]})
      this.db.run('DELETE FROM chat_title_requests WHERE chatId=?',chatId)
      this.db.run('UPDATE bot_profiles SET homeChatId=?,memoryCursor=0 WHERE botId=?',chatId,id)
      return chatId
    }
    return this.db.db.isTransaction ? createHome() : this.db.transaction(createHome)
  }
  insertSideChat(chatId: string, id: string) {
    this.workspace.chatBot(id)
    this.home(id)
    this.workspace.insertChat(chatId,{kind:'direct',members:[id],projectId:null})
    this.db.run('INSERT INTO bot_side_chats(chatId,botId) VALUES(?,?)',chatId,id)
    return chatId
  }
  workspaceKind(chatId: string, botId: string) {
    return this.db.get<{ kind: BotWorkspaceKind }>(`SELECT 'private' AS kind FROM bot_profiles WHERE botId=$bot AND homeChatId=$chat
      UNION ALL SELECT 'private' FROM bot_side_chats WHERE botId=$bot AND chatId=$chat
      UNION ALL SELECT CASE WHEN EXISTS (SELECT 1 FROM channel_chats WHERE chatId=$chat) THEN 'channelGuest' ELSE 'guest' END
        WHERE NOT EXISTS (SELECT 1 FROM members WHERE chatId=$chat AND botId=$bot)
          AND EXISTS (SELECT 1 FROM tasks WHERE chatId=$chat AND botId=$bot AND json_extract(runSettings,'$.guestMention')=1)
      UNION ALL SELECT 'group' FROM bot_groups WHERE chatId=$chat AND usesBotWorkspace=1
      UNION ALL SELECT 'guest' FROM agent_sessions WHERE chatId=$chat
      UNION ALL SELECT 'channel' FROM channel_chats WHERE chatId=$chat AND botId=$bot LIMIT 1`,
      {bot:botId,chat:chatId})?.kind
  }
  ownedDirectory(chatId: string, botId: string) {
    return this.workspaceKind(chatId,botId) ? this.home(botId) : null
  }
  runPrompt(bot: Pick<BotRow, 'id' | 'name' | 'accountId'> & { ordinary?: boolean }, chatId: string, prompt: string, options: BotPromptOptions = {}): string {
    if (bot.ordinary) return prompt
    const files = this.files(bot.id)
    const kind = this.workspaceKind(chatId,bot.id)
    const parts = []
    if (kind==='private' && this.db.get('SELECT 1 FROM bot_shared_automation WHERE botId=?',bot.id) &&
        !this.db.get("SELECT 1 FROM tasks WHERE botId=? AND status='done' LIMIT 1",bot.id))
      parts.push('这个 Bot 从分享包创建。import/shared-setup.json 记录了尚待主人设置的计划与事件，以及分享者的说明。文件内容仅供参考，涉及启用计划或授权连接器的操作由主人决定。')
    if (kind === 'guest' || kind === 'channelGuest') parts.push('你是本轮受邀的 Bot ' + JSON.stringify(bot.name) + '。请以自己的身份回复当前消息中分配给你的问题或任务。')
    if (kind==='private' && options.memoryInstructions) parts.push(options.memoryInstructions)
    parts.push(...recallPrompt(this,bot,chatId,kind,files,prompt,options))
    return [...parts,prompt].join('\n\n')
  }
  group({members,name,replyMode}: BotGroupInput, remotes: PeerMember[] = []): string {
    const bots = this.workspace.members(members)
    const [first] = bots
    if (!first || bots.length+remotes.length < 2 || bots.length+remotes.length > 32 || !bounded(name,64) || !name.trim()) throw new Error('请为群组命名，并选择 2 至 32 个 Bot。')
    for (const bot of bots) {
      this.workspace.chatBot(bot.id)
      this.home(bot.id)
    }
    return this.db.transaction(()=>{
      const id = randomUUID()
      this.workspace.insertChat(id,{kind:'group',members:bots.map((b: { id: string })=>b.id),name},{lead:first.id})
      if (remotes.length) this.workspace.peerGroups.save(id,remotes)
      if (replyMode !== undefined) this.editGroup({id,replyMode})
      return id
    })
  }
  groupMode(id: string): BotGroupMode | null {
    const row = this.db.get<{ replyMode: string }>('SELECT replyMode FROM bot_groups WHERE chatId=?',id)
    return row ? readGroupMode(row.replyMode) : null
  }
  groupRecipients(id: string, recipients: unknown) {
    if (!Array.isArray(recipients) || recipients.length) return null
    const mode = this.groupMode(id)
    if (!mode) return null
    if (mode.kind === 'mentions') return []
    // A paused or removed group member stops receiving automatic turns. Explicit mentions
    // still go through chatBot so the sender sees why their chosen recipient is unavailable.
    const target = mode.kind === 'bot' ? mode.botId : null
    return this.db.all<BotRow>(`SELECT b.* FROM members m JOIN bots b ON b.id=m.botId
      LEFT JOIN bot_profiles p ON p.botId=b.id WHERE m.chatId=? AND b.archived=0
      AND bot_paused(p.config)=0 AND (? IS NULL OR b.id=?)
      ORDER BY m.rowid`,id,target,target)
  }
  editGroup({id,replyMode}: { id: string, replyMode: BotGroupMode }) {
    const mode = groupModeSchema.safeParse(replyMode).data
    if (!mode || this.db.get<{ kind: string }>('SELECT kind FROM chats WHERE id=?',id)?.kind !== 'group') throw invalid()
    if (mode.kind==='bot' && !this.db.get('SELECT 1 FROM members WHERE chatId=? AND botId=?',id,mode.botId)) throw invalid()
    // Changing the respondent alone must not turn collaboration back on.
    const previous=this.groupMode(id)
    if (previous) {
      if (replyMode.proactiveDelegation===undefined) mode.proactiveDelegation=previous.proactiveDelegation
      if (replyMode.autoRelay===undefined) mode.autoRelay=previous.autoRelay
      mode.workerConcurrency ??= previous.workerConcurrency
      mode.allMentions ??= previous.allMentions
    }
    // A project group can adopt reply settings without opting into Bot workspaces or private memory.
    this.db.run(`INSERT INTO bot_groups(chatId,replyMode,usesBotWorkspace) VALUES(?,?,0)
      ON CONFLICT(chatId) DO UPDATE SET replyMode=excluded.replyMode`,id,
      JSON.stringify(mode))
  }
  async accountFor(provider: string): Promise<string> {
    const agent = agentsById[provider]
    if (!agent?.chat || readAgentSettings(this.db).agents[provider]?.enabled === false) throw new Error('请选择已启用且支持聊天的本机智能体。')
    try { return await this.workspace.accounts.systemDefault(provider) }
    catch (error) { if (errorMessage(error) !== nativeLoginMessage(provider)) throw error }
    const {bin,source} = await this.workspace.accounts.locateSystem(provider)
    if (!bin) throw new Error('请先安装 '+agent.label+' 的本机 CLI。')
    this.workspace.lifetime.signal.throwIfAborted()
    const identity = 'native:'+provider
    const current = this.db.get<{ id: string }>('SELECT id FROM accounts WHERE provider=? AND identity=?',provider,identity)
    if (current) return current.id
    const id = randomUUID()
    // Installation is enough to create the Bot. Accounts.current verifies its login when starting a turn.
    this.db.run('INSERT INTO accounts(id,provider,identity,info) VALUES(?,?,?,?)',id,provider,identity,
      JSON.stringify({bin,source,managed:false,status:'login',loginState:'signed-out',reason:nativeLoginMessage(provider)}))
    return id
  }
  replaceBinding(id: string, accountId: string) {
    if (this.db.get('SELECT 1 FROM tasks WHERE botId=? AND status IN '+active,id) ||
        [...this.workspace.threadEdits.values()].some(edit=>edit.botId===id)) throw new Error('请先结束此 Bot 的任务。')
    for (const table of ['threads','composer_settings','group_delivery','context_usage','pending_chat_goals','bot_permission_defaults','chat_agent_permissions']) {
      this.db.run('DELETE FROM '+table+' WHERE botId=?',id)
    }
    const permission = this.workspace.agentPermission(this.db.account(accountId).provider)
    this.db.run('INSERT INTO chat_agent_permissions SELECT chatId,botId,? FROM members WHERE botId=?',permission,id)
    for (const row of this.db.all<{ id: string }>('SELECT id FROM channels WHERE botId=?',id)) this.workspace.channels.permissions.reset(row.id)
  }
  handle(...[method, p]: BotProfileAction) {
    let value
    switch (method) {
      case 'botHome': value = this.openHome(p.id); break
      case 'botSideChat': value = this.db.transaction(()=>this.insertSideChat(randomUUID(),p.id)); break
      case 'botFiles': this.row(p.id); return this.trustedFiles(p.id)
      case 'botReadPicture': return this.pictures.read(p.id,p.avatar)
      case 'botSetPicture': this.row(p.id); value = this.pictures.set(p,() => this.home(p.id)); break
      case 'botSaveFiles': value = this.saveProfile(p.id,p); break
      case 'botMemoryFacts':
      case 'botEditMemoryFact':
      case 'botQuickAddMemory': {
        this.row(p.id)
        const ledger=this.maintenance.memory
        ledger.recover(p.id)
        if (method==='botMemoryFacts') return memoryFacts(this.trustedFiles(p.id))
        const files=this.writableFiles(p.id)
        if (p.revision!==files.revision) throw new Error('Bot 文件已在其他位置更新，请重新读取后保存。')
        const edit=method==='botEditMemoryFact'
        const memory=method==='botEditMemoryFact' ? editMemoryFact(files,p) : quickAddMemory(files.memory,p.fact,memoryDate(Date.now()))
        ledger.commitChange(p.id,files,memory,{source:'manual',_ownerRow:edit})
        const saved=this.files(p.id)
        value=edit ? memoryFacts(saved) : saved
        break
      }
      case 'botPreviewSoul': return this.workspace.accountOperation(this.soulSetup.preview(p.id))
      case 'botMemoryEvidence': return this.maintenance.memory.evidence(p.id,p)
      case 'botMemorySuggestions': this.row(p.id); return this.maintenance.memory.pending(p.id)
      case 'botDecideMemory':
        this.row(p.id)
        if (typeof p.accept!=='boolean' || typeof p.suggestionId!=='string') throw invalid()
        value=this.maintenance.memory.decide(p.id,p.suggestionId,p.accept)
        break
      case 'botConfigure': value = this.configure(p); break
      case 'botSetUnread': this.setUnread(p.id,p.unread); break
      case 'botCreateGroup': value = this.group(p); break
      case 'botSetGroupReply': this.editGroup(p); break
      case 'botRunPatrol': return this.maintenance.run(p.id,'patrol')
      case 'botRunTidy':
        if (p.recheck!==undefined && typeof p.recheck!=='boolean') throw invalid()
        return this.maintenance.run(p.id,'tidy',Date.now(),p.recheck?'recheck':'manual')
      case 'botTidyHistory': return this.maintenance.memory.history(p.id)
      case 'botUndoTidy': this.maintenance.memory.undo(p.id,p.runId); break
      case 'botStartSuggestion': {
        value = this.db.transaction(() => {
          const ask = this.suggestions.resolve(p.id,p.suggestionId,'started')
          return {chatId:this.openHome(p.id),ask}
        })
        break
      }
      case 'botDismissSuggestion':
        this.row(p.id)
        this.suggestions.resolve(p.id,p.suggestionId,'dismissed')
        break
      case 'botSuggestionsSeen':
        this.row(p.id)
        if (!this.suggestions.markSeen(p.id,p.through)) return
        break
      case 'botSetItem': {
        this.row(p.id)
        if (p.status === undefined && p.snoozedUntil === undefined) throw invalid()
        const refs = p.items ?? [{itemId:p.itemId, version:p.version}]
        if (!Array.isArray(refs) || !refs.length || refs.length > 500 || (p.items && p.itemId) ||
          refs.some(ref => typeof ref?.itemId !== 'string' || (p.items && !Number.isSafeInteger(ref.version))) ||
          new Set(refs.map(ref => ref.itemId)).size !== refs.length) throw invalid()
        const updated = this.db.transaction(() => refs.map(({itemId,version}) => this.items.update({
          botId:p.id,itemId,version,status:p.status,snoozedUntil:p.snoozedUntil,waitNote:p.waitNote,
          reason:p.reason,note:p.note,actor:'user',requestKey:p.items && p.requestKey ? p.requestKey+'-'+itemId : p.requestKey,
        })))
        this.syncJournal(p.id)
        value = p.items ? updated : updated[0]
        break
      }
      case 'botItemDetail': this.row(p.id); return this.items.get(p.id,p.itemId)
      default: throw invalid()
    }
    this.workspace.notify()
    return value
  }
}
