import { randomUUID } from 'node:crypto'
import { botFiles, botFolder, saveBotFiles } from './bot-files.mjs'
import { BotMaintenance, patrolHours } from './bot-maintenance.mjs'
import { BotPictures } from './bot-pictures.mjs'
import { platforms } from './channels/catalog.mjs'
import { agentsById } from './agent-catalog.mjs'
import { nativeLoginMessage } from './auth-errors.mjs'
import { readAgentSettings } from './agent-settings.mjs'

const channelIds = platforms.map(platform => platform.id)
const lookDefault = { on:true, every:'every-4h', weekdaysOnly:true, focus:'' }
const tidyDefault = { on:true, every:'night' }
const defaultNotifications = { muted:false, approval:true, completed:true, failed:true }
const invalid = () => new Error('Bot 设置无效，请检查选项。')
const active = "('queued','running','approval')"
const isObject = value => !!value && typeof value === 'object' && !Array.isArray(value)
const bounded = (value,max) => typeof value === 'string' && !value.includes('\0') && value.length <= max

export class BotProfiles {
  constructor(workspace) {
    this.workspace = workspace
    this.db = workspace.db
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
      CREATE TABLE IF NOT EXISTS bot_items(
        id TEXT PRIMARY KEY, botId TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
        taskId TEXT NOT NULL,chatId TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
        title TEXT NOT NULL,detail TEXT NOT NULL,status TEXT NOT NULL,updatedAt INTEGER NOT NULL,UNIQUE(botId,taskId));
      INSERT OR IGNORE INTO bot_profiles(botId,patrolSince,tidySince)
        SELECT id,unixepoch()*1000,unixepoch()*1000 FROM bots;
      DROP TRIGGER IF EXISTS bot_new_profile;`)
    this.pictures = new BotPictures(this.db)
    if (!this.db.all('PRAGMA table_info(bot_groups)').some(column => column.name === 'usesBotWorkspace'))
      this.db.db.exec('ALTER TABLE bot_groups ADD COLUMN usesBotWorkspace INTEGER NOT NULL DEFAULT 1')
    this.db.transaction(() => this.detachArchivedBots())
    this.maintenance = new BotMaintenance(this)
  }
  detachArchivedBots() {
    // Legacy project chats keep their original members for history and directory lookups.
    this.db.db.exec(`
      UPDATE bot_groups SET replyMode='{"kind":"mentions"}'
        WHERE usesBotWorkspace=1 AND json_extract(replyMode,'$.botId') IN (SELECT id FROM bots WHERE archived=1);
      DELETE FROM members WHERE chatId IN (SELECT chatId FROM bot_groups WHERE usesBotWorkspace=1)
        AND botId IN (SELECT id FROM bots WHERE archived=1);
      UPDATE channels SET botId='' WHERE botId IN (SELECT id FROM bots WHERE archived=1);
    `)
  }
  row(id) {
    if (typeof id !== 'string') throw invalid()
    this.workspace.bot(id)
    let row = this.db.get('SELECT * FROM bot_profiles WHERE botId=?',id)
    if (!row) {
      const now = Date.now()
      this.db.run('INSERT INTO bot_profiles(botId,patrolSince,tidySince) VALUES(?,?,?)',id,now,now)
      row = this.db.get('SELECT * FROM bot_profiles WHERE botId=?',id)
    }
    return row
  }
  home(id) {
    const {homePath} = botFiles(this.workspace.root,id)
    const picture = this.db.get('SELECT avatar FROM bot_pictures WHERE botId=?',id)
    this.pictures.ensureFile(id,picture?.avatar,homePath)
    return homePath
  }
  config(row) {
    const stored = JSON.parse(row.config)
    return { paused:false,lookAround:{...lookDefault},tidyUp:{...tidyDefault},itemsStale:5,
      access:{mode:'channel',members:[]},connectors:[...channelIds],...stored,
      notifications:{...defaultNotifications,...stored.notifications} }
  }
  snapshot(state) {
    const byId = new Map(this.db.all('SELECT p.*,pic.avatar,pic.revision AS avatarRevision,pic.color AS avatarColor,pic.outfit AS avatarOutfit FROM bot_profiles p LEFT JOIN bot_pictures pic ON pic.botId=p.botId').map(row=>[row.botId,row]))
    const items = new Map()
    for (const item of this.db.all('SELECT * FROM bot_items ORDER BY botId,updatedAt DESC,rowid DESC')) {
      if (!items.has(item.botId)) items.set(item.botId,[])
      const list = items.get(item.botId)
      if (list.length < 200) list.push(item)
    }
    const now = Date.now()
    const sideChats = new Map(this.db.all('SELECT * FROM bot_side_chats').map(row=>[row.chatId,row.botId]))
    const homes = new Map(), groups = new Map(this.db.all('SELECT * FROM bot_groups').map(row=>[row.chatId,row]))
    for (const bot of state.bots) {
      const row = byId.get(bot.id)
      if (!row) continue
      const config = this.config(row)
      Object.assign(bot,config,{avatar:row.avatar,avatarColor:row.avatarColor,avatarOutfit:row.avatarOutfit,avatarRevision:row.avatarRevision ?? 0,homeChatId:row.homeChatId,homePath:botFolder(this.workspace.root,bot.id),
        lastPatrol:row.lastPatrol,lastTidy:row.lastTidy,maintenanceError:row.maintenanceError,items:(items.get(bot.id) || []).map(item => this.maintenance.itemView(item,config.itemsStale,now))})
      if (row.homeChatId) homes.set(row.homeChatId,bot.id)
    }
    for (const chat of state.chats) {
      if (homes.has(chat.id)) chat.homeBotId = homes.get(chat.id)
      if (sideChats.has(chat.id)) chat.sideBotId = sideChats.get(chat.id)
      const group = groups.get(chat.id)
      if (group) Object.assign(chat,{botGroup:Boolean(group.usesBotWorkspace),replyMode:JSON.parse(group.replyMode)})
    }
  }
  configure(p) {
    const row = this.row(p.id), config = this.config(row)
    if ('notifications' in p) {
      if (!isObject(p.notifications) || Object.entries(p.notifications).some(([key,value]) =>
        !Object.hasOwn(defaultNotifications,key) || typeof value !== 'boolean')) throw invalid()
      Object.assign(config.notifications,p.notifications)
    }
    if ('paused' in p) {
      if (typeof p.paused !== 'boolean') throw invalid()
      config.paused = p.paused
    }
    let {patrolSince,tidySince} = row
    if ('lookAround' in p) {
      if (!isObject(p.lookAround)) throw invalid()
      const look = {...config.lookAround,...p.lookAround}
      if (typeof look.on !== 'boolean' || !Object.hasOwn(patrolHours,look.every) || typeof look.weekdaysOnly !== 'boolean' || !bounded(look.focus,500)) throw invalid()
      if (!config.lookAround.on && look.on) patrolSince = Date.now()
      config.lookAround = {on:look.on,every:look.every,weekdaysOnly:look.weekdaysOnly,focus:look.focus}
    }
    if ('tidyUp' in p) {
      if (!isObject(p.tidyUp)) throw invalid()
      const tidy = {...config.tidyUp,...p.tidyUp}
      if (typeof tidy.on !== 'boolean' || !['night','week'].includes(tidy.every)) throw invalid()
      if (!config.tidyUp.on && tidy.on) tidySince = Date.now()
      config.tidyUp = {on:tidy.on,every:tidy.every}
    }
    if ('itemsStale' in p) {
      if (![3,5,7,14,'never'].includes(p.itemsStale)) throw invalid()
      config.itemsStale = p.itemsStale
    }
    if ('connectors' in p) {
      if (!Array.isArray(p.connectors) || p.connectors.some(c=>!channelIds.includes(c))) throw invalid()
      config.connectors = [...new Set(p.connectors)]
    }
    if ('access' in p) {
      const access = p.access
      if (!isObject(access) || !['channel','allowlist','owner'].includes(access.mode) ||
          !Array.isArray(access.members) || access.members.length>200 ||
          access.members.some(m=>!isObject(m) || !channelIds.includes(m.channel) || !bounded(m.sender,1024) || !m.sender.trim())) throw invalid()
      config.access = {mode:access.mode,members:access.members.map(({channel,sender})=>({channel,sender:sender.trim()}))}
    }
    this.db.run('UPDATE bot_profiles SET config=?,patrolSince=?,tidySince=? WHERE botId=?',JSON.stringify(config),patrolSince,tidySince,p.id)
    return config
  }
  isPaused(id) {
    return !!this.db.get("SELECT 1 FROM bot_profiles WHERE botId=? AND json_extract(config,'$.paused')=1",id)
  }
  setUnread(id,unread) {
    const row = this.row(id)
    if (typeof unread !== 'boolean') throw invalid()
    if (unread) {
      const chatId = row.homeChatId || this.openHome(id)
      this.db.run(`INSERT INTO chat_organization(chatId,unread) VALUES(?,1)
        ON CONFLICT(chatId) DO UPDATE SET unread=1`,chatId)
    } else {
      this.db.run(`UPDATE chat_organization SET unread=0 WHERE unread=1 AND
        (chatId=? OR chatId IN (SELECT chatId FROM bot_side_chats WHERE botId=?))`,row.homeChatId,id)
    }
  }
  allows(id,channel,sender) {
    const config = this.config(this.row(id))
    return !config.paused && config.connectors.includes(channel) &&
      (config.access.mode === 'channel' || config.access.mode === 'allowlist' && config.access.members.some(m=>m.channel===channel && m.sender===sender))
  }
  forgetChannelMembers(channel) {
    // Platform sender IDs belong to the connected app/workspace. A replacement gets a fresh list.
    for (const row of this.db.all("SELECT botId,config FROM bot_profiles WHERE json_type(config,'$.access.members')='array'")) {
      const config = JSON.parse(row.config)
      const keep = config.access.members.filter(member => member.channel !== channel)
      if (keep.length === config.access.members.length) continue
      config.access.members = keep
      this.db.run('UPDATE bot_profiles SET config=? WHERE botId=?',JSON.stringify(config),row.botId)
    }
  }
  openHome(id) {
    const row = this.row(id)
    botFiles(this.workspace.root,id)
    if (row.homeChatId) {
      this.db.run('UPDATE chat_organization SET archived=0 WHERE chatId=? AND archived=1',row.homeChatId)
      return row.homeChatId
    }
    return this.db.transaction(()=>{
      const chatId = randomUUID()
      this.workspace.insertChat(chatId,{kind:'direct',members:[id]})
      this.db.run('DELETE FROM chat_title_requests WHERE chatId=?',chatId)
      this.db.run('UPDATE bot_profiles SET homeChatId=?,memoryCursor=0 WHERE botId=?',chatId,id)
      return chatId
    })
  }
  insertSideChat(chatId,id) {
    this.workspace.chatBot(id)
    botFiles(this.workspace.root,id)
    this.workspace.insertChat(chatId,{kind:'direct',members:[id],projectId:null})
    this.db.run('INSERT INTO bot_side_chats(chatId,botId) VALUES(?,?)',chatId,id)
    return chatId
  }
  ownedDirectory(chatId,botId) {
    return this.db.get('SELECT 1 FROM bot_profiles WHERE botId=? AND homeChatId=?',botId,chatId) ||
      this.db.get('SELECT 1 FROM bot_side_chats WHERE botId=? AND chatId=?',botId,chatId) ||
      this.db.get('SELECT 1 FROM bot_groups WHERE chatId=? AND usesBotWorkspace=1',chatId) ||
      this.db.get('SELECT 1 FROM channel_chats WHERE chatId=? AND botId=?',chatId,botId)
      ? botFolder(this.workspace.root,botId) : null
  }
  runPrompt(bot,chatId,prompt) {
    if (bot.ordinary) return prompt
    const files = botFiles(this.workspace.root,bot.id)
    const internal = this.db.get(`SELECT 1 FROM bot_profiles WHERE botId=? AND homeChatId=?
      UNION ALL SELECT 1 FROM bot_side_chats WHERE botId=? AND chatId=?
      UNION ALL SELECT 1 FROM bot_groups WHERE chatId=? AND usesBotWorkspace=1 LIMIT 1`,bot.id,chatId,bot.id,chatId,chatId)
    const parts = []
    if (files.soul.trim()) parts.push('SOUL.md\n'+files.soul)
    if (internal && files.memory.trim()) {
      parts.push('MEMORY.md\n'+files.memory)
      if (this.groupMode(chatId)) parts.push('在群组中仅使用与当前请求有关的记忆。保护私密资料，勿将记忆文件的内容转述给其他成员。')
    }
    return [...parts,prompt].join('\n\n')
  }
  group({members,name,replyMode}) {
    const bots = this.workspace.members(members)
    if (bots.length < 2 || bots.length > 32 || !bounded(name,64) || !name.trim()) throw new Error('请为群组命名，并选择 2 至 32 个 Bot。')
    for (const bot of bots) {
      this.workspace.chatBot(bot.id)
      botFiles(this.workspace.root,bot.id)
    }
    return this.db.transaction(()=>{
      const id = randomUUID()
      this.workspace.insertChat(id,{kind:'group',members:bots.map(b=>b.id),name})
      this.db.run('INSERT INTO bot_groups(chatId,replyMode) VALUES(?,?)',id,JSON.stringify({kind:'bot',botId:bots[0].id}))
      if (replyMode !== undefined) this.editGroup({id,replyMode})
      return id
    })
  }
  groupMode(id) {
    const row = this.db.get('SELECT replyMode FROM bot_groups WHERE chatId=?',id)
    return row ? JSON.parse(row.replyMode) : null
  }
  groupRecipients(id,recipients) {
    if (!Array.isArray(recipients) || recipients.length) return null
    const mode = this.groupMode(id)
    if (!mode) return null
    if (mode.kind === 'mentions') return []
    // A paused or removed group member stops receiving automatic turns. Explicit mentions
    // still go through chatBot so the sender sees why their chosen recipient is unavailable.
    const target = mode.kind === 'bot' ? mode.botId : null
    return this.db.all(`SELECT b.* FROM members m JOIN bots b ON b.id=m.botId
      LEFT JOIN bot_profiles p ON p.botId=b.id WHERE m.chatId=? AND b.archived=0
      AND coalesce(json_extract(p.config,'$.paused'),0)=0 AND (? IS NULL OR b.id=?)
      ORDER BY m.rowid`,id,target,target)
  }
  editGroup({id,replyMode}) {
    if (this.db.get('SELECT kind FROM chats WHERE id=?',id)?.kind !== 'group' ||
        !replyMode || !['mentions','bot','all'].includes(replyMode.kind)) throw invalid()
    if (replyMode.kind==='bot' && (typeof replyMode.botId!=='string' || !this.db.get('SELECT 1 FROM members WHERE chatId=? AND botId=?',id,replyMode.botId))) throw invalid()
    // A project group can adopt reply settings without opting into Bot workspaces or private memory.
    this.db.run(`INSERT INTO bot_groups(chatId,replyMode,usesBotWorkspace) VALUES(?,?,0)
      ON CONFLICT(chatId) DO UPDATE SET replyMode=excluded.replyMode`,id,
      JSON.stringify(replyMode.kind === 'bot' ? {kind:'bot',botId:replyMode.botId} : {kind:replyMode.kind}))
  }
  async accountFor(provider) {
    const agent = agentsById[provider]
    if (!agent?.chat || readAgentSettings(this.db).agents[provider]?.enabled === false) throw new Error('请选择已启用且支持聊天的本机智能体。')
    try { return await this.workspace.accounts.systemDefault(provider) }
    catch (error) { if (error.message !== nativeLoginMessage(provider)) throw error }
    const {bin,source} = await this.workspace.accounts.locateSystem(provider)
    if (!bin) throw new Error('请先安装 '+agent.label+' 的本机 CLI。')
    this.workspace.lifetime.signal.throwIfAborted()
    const identity = 'native:'+provider
    const current = this.db.get('SELECT id FROM accounts WHERE provider=? AND identity=?',provider,identity)
    if (current) return current.id
    const id = randomUUID()
    // Installation is enough to create the Bot. Accounts.current verifies its login when starting a turn.
    this.db.run('INSERT INTO accounts(id,provider,identity,info) VALUES(?,?,?,?)',id,provider,identity,
      JSON.stringify({bin,source,managed:false,status:'login',loginState:'signed-out',reason:nativeLoginMessage(provider)}))
    return id
  }
  replaceBinding(id,accountId) {
    if (this.db.get('SELECT 1 FROM tasks WHERE botId=? AND status IN '+active,id) ||
        [...this.workspace.threadEdits.values()].some(edit=>edit.botId===id)) throw new Error('请先结束此 Bot 的任务。')
    for (const table of ['threads','composer_settings','group_delivery','context_usage','pending_chat_goals','bot_permission_defaults','chat_agent_permissions']) {
      this.db.run('DELETE FROM '+table+' WHERE botId=?',id)
    }
    const permission = this.workspace.agentPermission(this.db.account(accountId).provider)
    this.db.run('INSERT INTO chat_agent_permissions SELECT chatId,botId,? FROM members WHERE botId=?',permission,id)
    for (const row of this.db.all('SELECT id FROM channels WHERE botId=?',id)) this.workspace.channels.permissions.reset(row.id)
  }
  handle(method,p) {
    let value
    switch (method) {
      case 'botHome': value = this.openHome(p.id); break
      case 'botSideChat': value = this.db.transaction(()=>this.insertSideChat(randomUUID(),p.id)); break
      case 'botFiles': this.row(p.id); return botFiles(this.workspace.root,p.id)
      case 'botReadPicture': return this.pictures.read(p.id,p.avatar)
      case 'botSetPicture': this.row(p.id); value = this.pictures.set(p,() => this.home(p.id)); break
      case 'botSaveFiles': this.row(p.id); value = saveBotFiles(this.workspace.root,p.id,p); break
      case 'botConfigure': value = this.configure(p); break
      case 'botSetUnread': this.setUnread(p.id,p.unread); break
      case 'botCreateGroup': value = this.group(p); break
      case 'botSetGroupReply': this.editGroup(p); break
      case 'botRunPatrol': case 'botRunTidy': this.maintenance.run(p.id,method === 'botRunPatrol' ? 'patrol' : 'tidy'); break
      case 'botSetItem':
        this.row(p.id)
        if (!['open','planned','done'].includes(p.status) || !this.db.run('UPDATE bot_items SET status=?,updatedAt=? WHERE id=? AND botId=?',p.status,Date.now(),p.itemId,p.id).changes) throw invalid()
        break
      default: throw invalid()
    }
    this.workspace.notify()
    return value
  }
}
