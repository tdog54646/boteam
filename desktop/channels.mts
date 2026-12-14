import type { Channel } from '../shared/renderer-models.mts'
import type { SafeStorage } from 'electron'
import type { WorkspaceResources, ActorDirectory } from './workspace-resources.mts'
import type { PermissionContext } from './channels/permissions.mts'
import type { BotProfiles } from './bot-profiles.mts'
import type { ManagedSlack } from './bot-managed-slack.mts'
import type { Submission } from '../shared/chat-commands.mts'
import type { ExternalOrigin, EnqueueOptions } from './workspace-types.mts'
import type { Database } from './database.mts'
import type {
  ChannelAction, ChannelContext, ChannelCredentials, ChannelEvent, ChannelIdentity, ChannelOptions,
  ChannelPermission, ChannelRow, ChannelSession, ChannelStatus, PairRequest, SenderGrant, SlackApp,
} from './channels/types.mts'
import { randomInt, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { slack, revokeSlackInstallation } from './channels/slack.mts'
import { platformById, platformType } from '../shared/channel-catalog.mts'
import { readChannelFields, readCredentials } from './channels/fields.mts'
import { ChannelAccess } from './channels/access.mts'
import { ChannelPermissions } from './channels/permissions.mts'
import { ChannelError, PairingExpired, PairingRestart, chunks } from './channels/transport.mts'
import { telegram, dingtalk, discord } from './channels/gateways.mts'
import { wecom, feishu, whatsapp, qq } from './channels/clients.mts'
import { wechat } from './channels/wechat.mts'
import { antigravityLocationMessage } from '../shared/antigravity-errors.mts'

type ChannelHost = PermissionContext & Pick<WorkspaceResources, 'lanes'> & Pick<ActorDirectory, 'chatBot'> & {
  botProfiles: Pick<BotProfiles, 'config' | 'row' | 'configure' | 'allows' | 'forgetChannelMembers'>
  botServices: {slack: Pick<ManagedSlack, 'channel' | 'run'>}
  send(input: Submission, goal: undefined, slash: undefined, first: EnqueueOptions['first'], origin: ExternalOrigin): string
}

const adapters = { slack, telegram, dingtalk, discord, qq, wechat, wecom, feishu, whatsapp }
const diagnostic = (e: unknown) => e instanceof ChannelError ? e.message : '请检查网络、平台凭据与机器人配置。'
class ChannelStorageError extends ChannelError {
  constructor() { super('无法访问频道凭据。请解锁系统钥匙串或密钥环，允许 BoTeam 访问后再刷新频道。') }
}
const missingBot = '频道已连接，尚未绑定可用 Bot。请在频道配置中选择接收消息的 Bot。'
const expiredPairing = '有配对申请已过期。请让发送者重新发一条消息以获得新配对码。'
const undeliveredCode = '配对码未能送达，请让发送者再发一条私信重试。'
const displayName = (value: unknown) => String(value).replace(/[\x00-\x1f\x7f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, ' ').trim().slice(0, 120)
const identifier = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 1024 && !value.includes('\0')

function discordChunks(text: string, limit: number) {
  const parts = []
  let current = ''
  for (const codepoint of text) {
    if (codepoint.length > limit) throw new ChannelError('此回复含有需要两个 UTF-16 单元的字符，请将 Discord 分段长度设为至少 2。')
    if (current && current.length + codepoint.length > limit) { parts.push(current); current = '' }
    current += codepoint
  }
  if (current) parts.push(current)
  return parts
}

export class Channels {
  readonly workspace: ChannelHost
  readonly db: Database
  readonly safeStorage: SafeStorage | undefined
  readonly revokeSlack: typeof revokeSlackInstallation
  readonly slackRevocations: Set<string>
  readonly connectors: NonNullable<ChannelOptions['connectors']>
  readonly sessions: Map<string, ChannelSession>
  readonly setups: Map<string, ChannelSession & {setupId:string}>
  readonly access: ChannelAccess
  readonly permissions: ChannelPermissions
  closed: boolean

  constructor(workspace: ChannelHost, { safeStorage, connectors = adapters }: ChannelOptions = {}) {
    this.workspace = workspace
    this.db = workspace.db
    this.safeStorage = safeStorage
    this.revokeSlack = revokeSlackInstallation
    this.slackRevocations = new Set()
    this.connectors = connectors
    this.sessions = new Map()
    this.setups = new Map()
    this.closed = false
    this.db.db.exec(`
      CREATE TABLE IF NOT EXISTS channels(
        id TEXT PRIMARY KEY, botId TEXT NOT NULL, enabled INTEGER NOT NULL, credentials BLOB NOT NULL, generation TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS channel_slack_apps(
        channel TEXT PRIMARY KEY REFERENCES channels(id) ON DELETE CASCADE, appId TEXT NOT NULL UNIQUE,
        teamId TEXT NOT NULL, teamName TEXT NOT NULL, botUserId TEXT NOT NULL, owner TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS channel_identities(
        channel TEXT PRIMARY KEY REFERENCES channels(id) ON DELETE CASCADE, nativeId TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS channel_public(
        channel TEXT PRIMARY KEY REFERENCES channels(id) ON DELETE CASCADE, fields TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS channel_keys(
        channel TEXT REFERENCES channels(id) ON DELETE CASCADE, key TEXT NOT NULL, value BLOB NOT NULL, PRIMARY KEY(channel,key));
      CREATE TABLE IF NOT EXISTS channel_access(
        id TEXT PRIMARY KEY, channel TEXT REFERENCES channels(id) ON DELETE CASCADE, identity TEXT NOT NULL,
        room TEXT NOT NULL, sender TEXT NOT NULL, name TEXT NOT NULL, UNIQUE(channel,identity,room,sender));
      CREATE TABLE IF NOT EXISTS channel_chats(
        channel TEXT NOT NULL, identity TEXT NOT NULL, room TEXT NOT NULL, sender TEXT NOT NULL, botId TEXT NOT NULL,
        chatId TEXT PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE);
      CREATE INDEX IF NOT EXISTS channel_peer ON channel_chats(channel,identity,room,sender,botId);
      CREATE TABLE IF NOT EXISTS channel_events(
        channel TEXT NOT NULL, identity TEXT NOT NULL, room TEXT NOT NULL, event TEXT NOT NULL,
        received INTEGER NOT NULL, PRIMARY KEY(channel,identity,room,event));
      CREATE TABLE IF NOT EXISTS channel_deliveries(
        messageId TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
        chatId TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE, channel TEXT NOT NULL, state TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS channel_deliveries_by_chat ON channel_deliveries(chatId,state);`)
    this.access = new ChannelAccess(this.db)
    this.permissions = new ChannelPermissions(workspace)
    // An interrupted send has an unknown outcome. Keep the reply available
    // locally without automatically repeating a potentially delivered message.
    this.db.run("UPDATE channel_deliveries SET state='unconfirmed' WHERE state='pending'")
    this.db.run('DELETE FROM channel_events WHERE received < ?', Date.now() - 30 * 86400_000)
  }
  startConfigured() {
    for (const row of this.db.all<{ id: string }>('SELECT id FROM channels WHERE enabled=1')) this.start(row.id)
  }
  requireStorage() {
    if (!this.safeStorage?.isEncryptionAvailable() ||
        (process.platform === 'linux' && this.safeStorage.getSelectedStorageBackend?.() === 'basic_text'))
      throw new Error('请解锁系统钥匙串或密钥环后再连接频道。')
  }
  seal(text: string) { this.requireStorage(); return this.safeStorage!.encryptString(text) }
  unseal(bytes: Uint8Array) { this.requireStorage(); return this.safeStorage!.decryptString(Buffer.from(bytes)) }
  async useAsyncStorage<T>(operation: (storage: SafeStorage) => Promise<T>) {
    const storage = this.safeStorage
    try {
      if (!storage || !await storage.isAsyncEncryptionAvailable() ||
          (process.platform === 'linux' && storage.getSelectedStorageBackend?.() === 'basic_text'))
        throw new ChannelStorageError()
      return await operation(storage)
    } catch { throw new ChannelStorageError() }
  }
  async unsealAsync(bytes: Uint8Array) {
    const {result} = await this.useAsyncStorage(storage => storage.decryptStringAsync(Buffer.from(bytes)))
    return result
  }
  snapshot(): Channel[] {
    const sessions = this.db.all<{ channel: string, id: string, name: string, updatedAt: string, unconfirmed: number }>(`SELECT cc.channel,c.id,c.name,c.updatedAt,
      (SELECT count(*) FROM channel_deliveries d WHERE d.chatId=c.id AND d.state='unconfirmed') AS unconfirmed
      FROM channel_chats cc JOIN chats c ON c.id=cc.chatId
      LEFT JOIN chat_organization o ON c.id=o.chatId WHERE coalesce(o.archived,0)=0 ORDER BY c.updatedAt DESC`)
    const configs = new Map(this.db.all<{ id: string, botId: string, enabled: number, fields: string | null, activeBot: string | null }>(`SELECT c.id,c.botId,c.enabled,p.fields,b.id AS activeBot FROM channels c
      LEFT JOIN channel_public p ON c.id=p.channel LEFT JOIN bots b ON b.id=c.botId AND b.archived=0`).map(c => [c.id, c]))
    const ids = new Set([...configs.keys(), ...this.setups.keys(), ...sessions.map(s => s.channel)])
    return [...ids].map((id): Channel => {
      const config = configs.get(id), live = this.sessions.get(id), setup = this.setups.get(id)
      return {
        id, ...(platformType(id) === 'slack' && {slack:this.db.get<SlackApp>('SELECT appId,teamId,teamName,botUserId,owner FROM channel_slack_apps WHERE channel=?',id)}),
        access: this.access.read(id), ...this.permissions.read(id),
        configured: !!config, botId: config?.botId || '', fields: readChannelFields(config?.fields),
        enabled: !!config?.enabled, status: live?.status || 'disconnected',
        detail: live?.detail || (live?.status === 'connected' && !config?.activeBot ? missingBot : ''),
        account: live?.label || '', qr: live?.qr || '', pending: [...(live?.pending.values() || [])].filter(req => req.expiresAt > Date.now()),
        setup: setup ? { setupId: setup.setupId, status: setup.status, qr: setup.qr || '', detail: setup.detail } : null,
        allowed: this.db.all<{ id: string, room: string, sender: string, name: string }>('SELECT id,room,sender,name FROM channel_access WHERE channel=?', id),
        chats: sessions.filter(chat => chat.channel === id),
      }
    })
  }
  validBot(value: string | null): string {
    if (value === '' || value === null) return ''
    return this.workspace.chatBot(value).id
  }
  grantConnector(botId: string, channel: string) {
    const profiles = this.workspace.botProfiles
    const {connectors} = profiles.config(profiles.row(botId))
    if (!connectors.includes(channel)) profiles.configure({id:botId, connectors:[...connectors,channel]})
  }
  approveBotSender(channel: string, sender: string, p: Partial<SenderGrant>) {
    const botId = this.validBot(p.grantBotId ?? null)
    if (!botId || typeof p.expectedRevision !== 'string') throw new Error('请重新检查接收消息的 Bot。')
    this.permissions.binding(channel, botId, p.expectedRevision)
    const profiles = this.workspace.botProfiles
    const {access, connectors} = profiles.config(profiles.row(botId))
    const newList = access.mode === 'owner' && !access.members.length
    const enabled = connectors.includes(channel)
    if (access.mode !== p.expectedAccessMode || (!newList && access.mode !== 'allowlist') ||
        (!enabled && !(newList && p.grantConnector === true)))
      throw new Error('Bot 的访问设置已更改，请检查连接器和允许提问的成员后重试。')
    const members = access.members.some(m => m.channel === channel && m.sender === sender)
      ? access.members : [...access.members, {channel,sender}]
    profiles.configure({id:botId, access:{mode:'allowlist',members},
      ...(!enabled && {connectors:[...connectors,channel]})})
  }
  action(...[method, p, owner, removingManaged]: ChannelAction): ChannelPermission | undefined | Promise<void> {
    if (method === 'channelRefresh' && p.id == null) {
      for (const [id, live] of this.sessions) if (live.status === 'error') this.start(id)
      this.workspace.notify()
      return
    }
    const platform = platformById(p.id!)
    const id = platform.id
    const row = this.db.get<ChannelRow>('SELECT * FROM channels WHERE id=?', id)
    const isSlack = platformType(id) === 'slack'
    if (isSlack && !removingManaged && ['channelSave','channelSetBot','channelDisconnect','channelRemove','channelBeginSetup'].includes(method) && this.workspace.botServices?.slack?.channel(id))
      throw new Error('请在 Bot 的 Slack 连接器中管理托管工作区。')
    const fields = () => readChannelFields(this.db.get<{ fields: string }>('SELECT fields FROM channel_public WHERE channel=?',id)?.fields)
    if (isSlack && this.slackRevocations.has(id)) throw new Error('正在撤销 Slack 授权。')
    if (isSlack && p.expectedSlackRevision !== undefined && p.expectedSlackRevision !== fields().slackRevision)
      throw new Error('Slack 连接已更改，请重新打开配置。')
    if (isSlack && method === 'channelRemove' && p.revokeSlack && row) {
      const installed = this.db.get<SlackApp>('SELECT * FROM channel_slack_apps WHERE channel=?',id)
      if (!installed || !p.expectedSlackRevision) throw new Error('请重新确认要撤销的 Slack 工作区。')
      const {token} = readCredentials(this.unseal(row.credentials))
      if (!token) throw new ChannelError('频道凭据损坏，请重新连接频道。')
      this.db.run('UPDATE channels SET enabled=0 WHERE id=?',id)
      this.stop(id)
      this.slackRevocations.add(id)
      this.workspace.notify()
      return this.revokeSlack(token,installed,this.workspace.lifetime.signal).then(() => {
        this.slackRevocations.delete(id)
        this.workspace.lifetime.signal.throwIfAborted()
        this.action(method,{...p,revokeSlack:false},owner)
      }).finally(() => this.slackRevocations.delete(id))
    }
    let initialBotId
    if ('initialBotId' in p && p.initialBotId !== undefined) {
      if (!['channelBeginSetup','channelSave'].includes(method) || row)
        throw new Error('频道配置已更改，请重新打开连接器。')
      initialBotId = this.validBot(p.initialBotId)
      if (!initialBotId) throw new Error('请选择 Bot。')
    }
    if (method === 'channelBeginSetup') {
      if (!platform.qr || !identifier(p.setupId)) throw new Error('频道配对会话无效。')
      const previous = this.setups.get(id)
      if (previous && previous.owner !== owner) throw new Error('另一个窗口正在配置此频道。')
      if (previous?.setupId === p.setupId && !p.refresh) return
      this.cancelSetup(id)
      const live = Object.assign(this.createLive(), { setupId: p.setupId, owner, keys: new Map<string, string>() })
      this.setups.set(id, live)
      this.run({ id, botId: initialBotId || row?.botId || '', generation: randomUUID() }, live)
        .catch(() => { if (!live.controller.signal.aborted) this.workspace.notify() })
    } else if (method === 'channelCancelSetup') {
      const setup = this.setups.get(id)
      if (setup && setup.setupId === p.setupId && setup.owner === owner) this.cancelSetup(id)
    } else if (method === 'channelSetAccess' && row) {
      this.access.save(id, p.access, p.expectedAccess)
      const live = this.sessions.get(id)
      if (live) for (const [key, req] of live.pending) {
        if (this.access.decision(id, { ...req, group: false, paired: false }) !== 'pair') live.pending.delete(key)
      }
    } else if (method === 'channelSetBot' && row) {
      if ((p.expectedBotId !== undefined && p.expectedBotId !== row.botId) ||
        (p.expectedRevision !== undefined && p.expectedRevision !== this.permissions.read(id)?.permissionRevision))
        throw new Error('频道绑定或操作权限已更改，请检查最新设置后重试。')
      const botId = this.validBot(p.botId)
      this.db.transaction(() => {
        this.db.run('UPDATE channels SET botId=? WHERE id=?', botId, id)
        if (botId && (p.grantConnector === true || (p.grantConnector === undefined && botId !== row.botId)))
          this.grantConnector(botId,id)
      })
      const live = this.sessions.get(id)
      if (botId && live?.detail === missingBot) live.detail = ''
    } else if (method === 'channelSave') {
      if (platform.qr && !row) throw new Error('请打开频道配置，扫码完成配对。')
      const botId = initialBotId || (p.botId === undefined ? row?.botId || '' : this.validBot(p.botId))
      const previous = row && !platform.qr ? readCredentials(this.unseal(row.credentials)) : {}
      const credentials: ChannelCredentials = {}
      for (const key of platform.fields) {
        const input = p.fields?.[key]
        if (input !== undefined && typeof input !== 'string') throw new Error('频道配置格式无效。')
        if (key === 'owner') {
          const owner = input === undefined ? (previous.owner || '') : input.trim()
          if (owner && !/^[UW][A-Z0-9]{1,63}$/.test(owner)) throw new Error('请输入有效的 Slack 主人 ID。')
          credentials.owner = owner
          continue
        }
        const value = input?.trim() || previous[key] || (key === 'region' && 'feishu')
        if (typeof value !== 'string' || !value || value.length > 4000 ||
            (key === 'region' && !['feishu', 'lark'].includes(value))) throw new Error('请填写完整的平台凭据。')
        credentials[key] = value
      }
      const changed = !row || (!isSlack && platform.fields.some(key => credentials[key] !== previous[key]))
      const sealed = platform.qr ? row!.credentials : this.seal(JSON.stringify(credentials))
      this.cancelSetup(id)
      this.stop(id)
      this.db.transaction(() => {
        this.db.run(`INSERT INTO channels VALUES (?,?,1,?,?) ON CONFLICT(id) DO UPDATE SET
          botId=excluded.botId,enabled=1,credentials=excluded.credentials,generation=excluded.generation`,
          id, botId, sealed, changed ? randomUUID() : row.generation)
        if (botId && botId !== row?.botId) this.grantConnector(botId,id)
        const { id: appId, region } = credentials
        this.db.run('INSERT OR REPLACE INTO channel_public VALUES(?,?)', id, JSON.stringify({ id: appId, region, owner:credentials.owner, ...(isSlack && {slackRevision:randomUUID()}) }))
        if (changed) {
          if (row) this.workspace.botProfiles.forgetChannelMembers(id)
          this.db.run('DELETE FROM channel_keys WHERE channel=?', id)
          this.db.run('DELETE FROM channel_access WHERE channel=?', id)
          this.db.run('DELETE FROM channel_policies WHERE channel=?', id)
          this.db.run('DELETE FROM channel_identities WHERE channel=?', id)
        }
      })
      this.start(id)
    } else if (method === 'channelDisconnect' && row) {
      this.cancelSetup(id)
      this.db.run('UPDATE channels SET enabled=0 WHERE id=?', id)
      this.stop(id)
    } else if (method === 'channelRemove' && row) {
      this.cancelSetup(id)
      this.stop(id)
      this.db.transaction(() => {
        this.workspace.botProfiles.forgetChannelMembers(id)
        this.db.run('DELETE FROM channels WHERE id=?', id)
      })
    } else if (method === 'channelRefresh') {
      if (row?.enabled && this.sessions.get(id)?.status !== 'connected') this.start(id)
    } else if (method === 'channelGrantSender' && row) {
      this.db.transaction(() => {
        const access = this.access.read(id)
        const native = this.db.get<{ nativeId: string }>('SELECT nativeId FROM channel_identities WHERE channel=?', id)
        const listed = p.grantId === undefined ? access.allowFrom.includes(p.sender)
          : native && this.db.get('SELECT 1 FROM channel_access WHERE id=? AND channel=? AND identity=? AND sender=?',
            p.grantId, id, JSON.stringify([row.generation,native.nativeId]), p.sender)
        if (access.dmPolicy === 'disabled' || !identifier(p.sender) || !listed)
          throw new Error('此发送者已不在频道的有效私信名单中，请检查最新设置。')
        this.approveBotSender(id, p.sender, p)
      })
    } else if (method === 'channelPair' && (row || p.setupId)) {
      const live = p.setupId ? this.setups.get(id) : this.sessions.get(id)
      if (p.setupId && (live?.setupId !== p.setupId || live.owner !== owner || p.pin === undefined))
        throw new Error('当前配对会话已结束。')
      if (p.pin !== undefined) {
        if (!/^\d{4,12}$/.test(p.pin) || !live?.pin) throw new Error('请输入手机上显示的验证码。')
        live.pin(p.pin)
      } else if (p.revoke === true) {
        this.db.run('DELETE FROM channel_access WHERE channel=? AND id=?', id, p.requestId!)
      } else {
        const entry = live?.pending.get(p.requestId!)
        if (!row || !live || !entry || entry.expiresAt <= Date.now() || live.status !== 'connected' || !live.identity) throw new Error('配对请求已过期，请重新发送消息。')
        this.db.transaction(() => {
          if (this.access.decision(id, { ...entry, group:false, paired:false }) !== 'pair')
            throw new Error('频道已更改私信策略，请检查后重试。')
          if (p.expectedBotId !== undefined) {
            if (p.expectedBotId !== row.botId || p.expectedRevision !== this.permissions.read(id)?.permissionRevision)
              throw new Error('接收消息的 Bot 或权限已更改，请检查最新设置后重试。')
            if (row.botId && p.grantBotId === undefined && !this.workspace.botProfiles.allows(row.botId,id,entry.sender))
              throw new Error('Bot 的访问设置已更改，请检查连接器和允许提问的成员后重试。')
          }
          if (p.grantBotId !== undefined) this.approveBotSender(id, entry.sender, p)
          this.db.run('INSERT OR IGNORE INTO channel_access VALUES(?,?,?,?,?,?)',
            entry.id, id, live.identity!, entry.room, entry.sender, entry.name)
        })
        live.pending.delete(entry.id)
      }
    } else throw new Error('频道操作无效。')
    this.workspace.notify()
    return method === 'channelSetBot' ? this.permissions.read(id) : undefined
  }
  createLive(): ChannelSession {
    return { controller: new AbortController(), status: 'connecting', pending: new Map<string, PairRequest>(), detail: '', pendingReplies: 0 }
  }
  cancelSetup(id: string) {
    const setup = this.setups.get(id)
    if (!setup) return
    this.setups.delete(id)
    setup.controller.abort()
    setup.keys?.clear()
  }
  cancelSetupsForWindow(owner: unknown) {
    let changed = false
    for (const [id, setup] of this.setups) if (setup.owner === owner) {
      this.cancelSetup(id)
      changed = true
    }
    if (changed) this.workspace.notify()
  }
  commitSetup(row: ChannelIdentity, live: ChannelSession, nativeId: string) {
    if (!live.keys || live !== this.setups.get(row.id)) throw new ChannelError('配对会话已取消。')
    const previous = this.db.get<{ botId: string, generation: string, nativeId: string | null }>(`SELECT c.botId,c.generation,i.nativeId FROM channels c
      LEFT JOIN channel_identities i ON i.channel=c.id WHERE c.id=?`, row.id)
    const sameAccount = previous?.nativeId === nativeId
    if (sameAccount) row.generation = previous.generation
    const credentials = this.seal('{}')
    const keys = [...live.keys].map(([key, value]) => ({key, value:this.seal(value)}))
    this.db.transaction(() => {
      this.db.run(`INSERT INTO channels VALUES(?,?,1,?,?) ON CONFLICT(id) DO UPDATE SET
        enabled=1,credentials=excluded.credentials,generation=excluded.generation`, row.id, previous?.botId ?? this.validBot(row.botId), credentials, row.generation)
      if (!previous && row.botId) this.grantConnector(row.botId,row.id)
      this.db.run('DELETE FROM channel_keys WHERE channel=?', row.id)
      if (!sameAccount) {
        if (previous) this.workspace.botProfiles.forgetChannelMembers(row.id)
        this.db.run('DELETE FROM channel_access WHERE channel=?', row.id)
        this.db.run('DELETE FROM channel_policies WHERE channel=?', row.id)
      }
      this.db.run('INSERT OR REPLACE INTO channel_identities VALUES(?,?)', row.id, nativeId)
      for (const {key, value} of keys) this.db.run('INSERT INTO channel_keys VALUES(?,?,?)', row.id, key, value)
    })
    this.stop(row.id)
    this.setups.delete(row.id)
    live.keys.clear()
    delete live.keys
    delete live.owner
    live.setupId = null
    row.credentials = credentials
    this.sessions.set(row.id, live)
  }
  stop(id: string) {
    const live = this.sessions.get(id)
    if (!live) return
    this.sessions.delete(id)
    clearTimeout(live.pendingTimer ?? undefined)
    live.controller.abort()
    this.db.run("UPDATE channel_deliveries SET state='unconfirmed' WHERE channel=? AND state='pending'", id)
  }
  schedulePendingExpiry(live: ChannelSession) {
    if (live.pendingTimer || !live.pending.size) return
    const due = Math.min(...[...live.pending.values()].map(entry => entry.expiresAt))
    live.pendingTimer = setTimeout(() => {
      live.pendingTimer = null
      const count = live.pending.size
      for (const [key, entry] of live.pending) if (entry.expiresAt <= Date.now()) live.pending.delete(key)
      if (count !== live.pending.size) {
        if (!live.detail && live.status === 'connected') live.detail = expiredPairing
        this.workspace.notify()
      }
      this.schedulePendingExpiry(live)
    }, Math.max(0, due - Date.now())).unref()
  }
  start(id: string) {
    this.stop(id)
    const row = this.db.get<ChannelRow>('SELECT * FROM channels WHERE id=?', id)
    if (!row?.enabled || this.closed) return
    const live = this.createLive()
    this.sessions.set(id, live)
    this.run(row, live).catch(() => {})
  }
  async run(row: ChannelIdentity, live: ChannelSession) {
    const signal = live.controller.signal
    // A newly paired session already uses the synchronous keyring to commit its keys.
    // Restored WeChat sessions use the asynchronous keyring for both reads and cursor writes.
    const asyncWechatKeys = row.id === 'wechat' && !live.keys && !!this.safeStorage?.decryptStringAsync
    let retry = 1000
    while (!signal.aborted) {
      const attempt = new AbortController()
      const current = AbortSignal.any([signal, attempt.signal])
      const update = (status: ChannelStatus, detail = '') => {
        if (current.aborted || (status === live.status && detail === live.detail)) return
        live.status = status
        live.detail = detail
        this.workspace.notify()
      }
      let qrGeneration = 0, holdSetup = false
      const ctx: ChannelContext = {
        signal: current, deliverySignal:signal, status: update, canStartPairing: !!live.keys,
        ready: (label, identity = label) => {
          if (current.aborted || !identifier(identity)) return
          if (live.keys) {
            try { this.commitSetup(row, live, identity) }
            catch {
              holdSetup = true
              live.qr = ''
              update('error', '无法保存已配对的频道。请检查系统钥匙串和工作区存储后重试。')
              attempt.abort()
              return
            }
          }
          qrGeneration++
          const scope = JSON.stringify([row.generation, identity])
          if (live.identity !== scope) {
            const previous = this.db.get<{ nativeId: string }>('SELECT nativeId FROM channel_identities WHERE channel=?', row.id)
            this.db.transaction(() => {
              if (previous && previous.nativeId !== identity) {
                this.workspace.botProfiles.forgetChannelMembers(row.id)
                this.db.run('DELETE FROM channel_access WHERE channel=?', row.id)
                this.db.run('DELETE FROM channel_policies WHERE channel=?', row.id)
                this.permissions.reset(row.id)
              }
              this.db.run('INSERT OR REPLACE INTO channel_identities VALUES(?,?)', row.id, identity)
            })
            live.pending.clear()
          }
          live.identity = scope
          live.label = label
          live.qr = ''
          retry = 1000
          if (live.status !== 'connected') update('connected')
        },
        checkSlackApp: app => {
          current.throwIfAborted()
          const previous = this.db.get<SlackApp>('SELECT * FROM channel_slack_apps WHERE channel=?',row.id)
          if (previous && (previous.teamId !== app.teamId || previous.appId !== app.appId || previous.botUserId !== app.botUserId))
            throw new ChannelError('该连接已绑定其他 Slack 身份，请单独添加新工作区。')
          if (this.db.get('SELECT 1 FROM channel_slack_apps WHERE appId=? AND channel<>?',app.appId,row.id))
            throw new ChannelError('此 Slack 应用已绑定，请打开已有连接。')
        },
        recordSlackApp: app => {
          ctx.checkSlackApp(app)
          this.db.run('INSERT OR REPLACE INTO channel_slack_apps VALUES(?,?,?,?,?,?)',row.id,app.appId,app.teamId,app.teamName,app.botUserId,app.owner)
          live.slackOwner = app.owner
        },
        hasSlackThread: room => !!live.identity && !!this.db.get(`SELECT 1 FROM channel_chats cc JOIN channels c ON c.id=cc.channel
          LEFT JOIN chat_organization o ON o.chatId=cc.chatId WHERE cc.channel=? AND cc.identity=? AND cc.room=? AND c.botId=cc.botId AND coalesce(o.archived,0)=0`,
          row.id,live.identity,room),
        uninstallSlackApp: () => {
          if (!current.aborted) this.action('channelRemove',{id:row.id})
        },
        recordedSlackEvent: (room,id) => !!live.identity && !!this.db.get('SELECT 1 FROM channel_events WHERE channel=? AND identity=? AND room=? AND event=?',row.id,live.identity,room,id),
        receive: event => {
          if (current.aborted || live.status !== 'connected') return
          return this.receive(row, live, event, platformType(row.id) === 'slack' ? signal : current).catch(() => update('connected', '处理频道消息失败，请查看本地会话。'))
        },
        qr: async value => {
          if (!live.keys) throw new PairingExpired('请打开频道配置，重新扫码配对。')
          const sequence = ++qrGeneration
          if (typeof value !== 'string' || !value.length || value.length > 4000) throw new ChannelError('二维码无效。')
          const { toDataURL } = await import('qrcode')
          const image = await toDataURL(value, { margin: 2, width: 240 })
          if (!current.aborted && sequence === qrGeneration) { live.qr = image; live.status = 'pairing'; live.detail = ''; this.workspace.notify() }
        },
        requestPin: async () => {
          current.throwIfAborted()
          const { promise, resolve, reject } = Promise.withResolvers<string>()
          const abort = () => reject(current.reason)
          live.pin = resolve
          current.addEventListener('abort', abort, { once: true })
          update('pin')
          try { return await promise } finally { current.removeEventListener('abort', abort); live.pin = null }
        },
        load: key => {
          if (current.aborted) return null
          if (live.keys) return live.keys.get(key) ?? null
          const result = this.db.get<{ value: Uint8Array }>('SELECT value FROM channel_keys WHERE channel=? AND key=?', row.id, key)
          if (!result) return null
          return asyncWechatKeys ? this.unsealAsync(result.value) : this.unseal(result.value)
        },
        store: (key, value) => {
          if (current.aborted) return
          if (live.keys) {
            if (value == null) live.keys.delete(key)
            else live.keys.set(key, value)
            return
          }
          if (value == null) this.db.run('DELETE FROM channel_keys WHERE channel=? AND key=?', row.id, key)
          else if (asyncWechatKeys) {
            return this.useAsyncStorage(storage => storage.encryptStringAsync(value)).then(sealed => {
              if (!current.aborted) this.db.run('INSERT OR REPLACE INTO channel_keys VALUES(?,?,?)', row.id, key, sealed)
            })
          } else this.db.run('INSERT OR REPLACE INTO channel_keys VALUES(?,?,?)', row.id, key, this.seal(value))
          return undefined
        },
        clearKeys: () => {
          if (current.aborted) return
          if (live.keys) live.keys.clear()
          else this.db.run('DELETE FROM channel_keys WHERE channel=?', row.id)
        },
        transaction: callback => { if (!current.aborted) return live.keys ? callback() : this.db.transaction(callback) },
      }
      try {
        const managed = platformType(row.id) === 'slack' && this.workspace.botServices?.slack?.channel(row.id)
        if (managed) {
          await this.workspace.botServices.slack.run(ctx,managed)
        } else {
          let credentials: ChannelCredentials = {}
          if (!live.keys && !platformById(row.id).qr) {
            if (!row.credentials) throw new ChannelStorageError()
            credentials = readCredentials(this.safeStorage?.decryptStringAsync
              ? await this.unsealAsync(row.credentials)
              : this.unseal(row.credentials))
            if (current.aborted) return
          }
          const connector = this.connectors[platformType(row.id)]
          if (!connector) throw new ChannelError('请选择支持的频道。')
          await connector(ctx, credentials)
        }
      } catch (e) {
        if (!current.aborted) {
          live.qr = ''
          if (e instanceof PairingRestart) update('scanned')
          else {
            holdSetup = !!live.keys || e instanceof PairingExpired || e instanceof ChannelStorageError
            update(e instanceof PairingExpired ? 'expired' : 'error', diagnostic(e))
          }
        }
      } finally {
        attempt.abort()
        if (!signal.aborted && !live.keys && platformType(row.id) !== 'slack') this.db.run("UPDATE channel_deliveries SET state='unconfirmed' WHERE channel=? AND state='pending'", row.id)
      }
      if (holdSetup) return
      if (!signal.aborted) {
        await delay(retry, undefined, { signal, ref: false }).catch(() => {})
        retry = Math.min(60_000, retry * 2)
      }
    }
  }
  async receive(row: ChannelIdentity, live: ChannelSession, event: ChannelEvent, signal: AbortSignal) {
    const { id, room, sender, text, reply } = event
    if (!identifier(id) || !identifier(room) || !identifier(sender) || typeof text !== 'string' ||
      !text.trim() || text.length > 200_000 || typeof reply !== 'function') return
    const identity = live.identity
    if (!identity) return
    const args = [row.id, identity, room, sender]
    const paired = () => !!this.db.get('SELECT id FROM channel_access WHERE channel=? AND identity=? AND room=? AND sender=?', ...args)
    const slackOwner = () => platformType(row.id) === 'slack' && !!live.slackOwner && live.slackOwner === sender
    const policy = () => {
      if(event.managedSlack){
        const profile=this.workspace.botProfiles.config(this.workspace.botProfiles.row(row.botId))
        const listed=profile.access.mode!=='owner' && profile.access.members.some(m=>m.channel===row.id && m.sender===sender)
        if(event.group && (slackOwner() || listed))return event.mentioned ? 'allow' : 'deny'
        if(!event.group && listed)return 'allow'
      }
      return this.access.decision(row.id, { ...event, room, sender, text, paired: paired() || (!event.group && slackOwner()) })
    }
    const bot = this.db.get<{ id: string }>(`SELECT b.id FROM channels c JOIN bots b ON b.id=c.botId
      WHERE c.id=? AND c.enabled=1 AND b.archived=0`, row.id)
    if (this.db.get('SELECT 1 FROM channel_events WHERE channel=? AND identity=? AND room=? AND event=?', row.id, identity, room, id)) return
    const recordEvent = () => this.db.run('INSERT INTO channel_events VALUES(?,?,?,?,?)', row.id, identity, room, id, Date.now())
    const decision = policy()
    if (decision === 'deny') { recordEvent(); return }
    // Pairing identifies a DM sender to the desktop owner. Only subsequent
    // messages are eligible to run, after both channel and Bot checks pass.
    if (decision === 'pair') {
      const now = Date.now()
      for (const [key, req] of live.pending) if (req.expiresAt <= now) live.pending.delete(key)
      recordEvent()
      if (live.pending.size >= 32) return
      if (![...live.pending.values()].some(req => req.room === room && req.sender === sender)) {
        const code = String(randomInt(100000, 1000000))
        const req = { id: randomUUID(), room, sender, code, name: displayName(event.name || sender), expiresAt: now + 30 * 60000 }
        live.pending.set(req.id, req)
        if ([expiredPairing, undeliveredCode].includes(live.detail)) live.detail = ''
        this.schedulePendingExpiry(live)
        this.workspace.notify()
        try {
          await reply('BoTeam 配对码 ' + code + '。请在桌面端核对此码并批准访问，批准后再发送消息。')
        } catch {
          if (live.pending.delete(req.id) && !signal.aborted) {
            live.detail = undeliveredCode
            this.workspace.notify()
          }
        }
      }
      return
    }
    if (!bot) {
      recordEvent()
      if (live.detail !== missingBot) { live.detail = missingBot; this.workspace.notify() }
      return
    }
    const botId = bot.id
    const allowed = () => {
      if (!slackOwner()) return this.workspace.botProfiles.allows(botId,row.id,sender)
      const profile = this.workspace.botProfiles.config(this.workspace.botProfiles.row(botId))
      return !profile.paused && profile.connectors.includes(row.id)
    }
    if (!allowed()) { recordEvent(); return }
    const { permission, permissionRevision } = this.permissions.read(row.id)!
    const checkAccess = () => {
      if (signal.aborted || live.identity !== identity || !this.db.get(
        'SELECT 1 FROM channels c JOIN bots b ON b.id=c.botId WHERE c.id=? AND c.enabled=1 AND b.id=? AND b.archived=0', row.id, botId))
        throw new ChannelError('频道连接或绑定的 Bot 已更改。')
      if (!allowed() || policy() !== 'allow') throw new ChannelError('发送者授权已撤销。')
    }
    if (live.pendingReplies >= 32) {
      recordEvent()
      live.detail = '频道队列已满，已让发送者稍后重试。'
      this.workspace.notify()
      try { await reply('BoTeam 队列繁忙，这条消息尚未执行，请稍后重试。') }
      catch { if (!signal.aborted) { live.detail = '频道队列已满，提醒未送达。'; this.workspace.notify() } }
      return
    }
    // DM authorizations are scoped to the sender. Registered group members
    // share one native thread for the room. An empty sender marks a room
    // binding and never matches old per-sender histories.
    const binding = [row.id, identity, event.conversation || room, event.group ? '' : sender, botId]
    const previous = this.db.get<{ chatId: string }>(`SELECT cc.chatId FROM channel_chats cc
      LEFT JOIN chat_organization o ON o.chatId=cc.chatId WHERE channel=? AND identity=? AND room=? AND sender=? AND botId=?
      AND coalesce(o.archived,0)=0 ORDER BY cc.rowid DESC LIMIT 1`, ...binding)
    const chatId = previous?.chatId || randomUUID()
    const who = displayName(event.name || sender)
    const senderName = event.group ? (who === sender ? who : who + ' (' + displayName(sender) + ')') : undefined
    const topic = event.group ? displayName(event.roomName || room) : who
    const title = (platformById(row.id).name + ' · ' + topic).slice(0, 120)
    const first: import('./workspace-types.mts').EnqueueOptions['first'] = previous ? undefined : { scope: 'channel:' + chatId,
      draft: { kind: event.group ? 'group' : 'direct', members: [botId], id: chatId, name: title },
      apply: () => {
        // Legacy unconfigured channels keep the pre-settings approval policy for incoming messages.
        if (permission === null) this.db.run("UPDATE chat_agent_permissions SET permission='default' WHERE chatId=? AND botId=?",chatId,botId)
        this.db.run('INSERT INTO channel_chats VALUES(?,?,?,?,?,?)', ...binding, chatId)
        this.db.run('UPDATE chats SET name=? WHERE id=?', title, chatId)
        this.db.run('DELETE FROM chat_title_requests WHERE chatId=?', chatId)
      },
    }
    const messageId = this.workspace.send({ chatId, recipients: [botId], text }, undefined, undefined, first, {
      senderName, checkAccess, permission,
      validatePermission: permission === null ? undefined : () => this.permissions.validate(row.id, botId, permission, permissionRevision, signal),
      checkPermission: () => this.permissions.binding(row.id, botId, permissionRevision),
      onEnqueued: (localId: string) => {
        recordEvent()
        event.onAccepted?.(chatId)
        this.db.run("INSERT INTO channel_deliveries VALUES(?,?,?,'pending')", localId, chatId, row.id)
      },
    })
    live.pendingReplies++
    const delivery = this.access.delivery(row.id)
    if (delivery.ackReaction && event.acknowledge) {
      Promise.resolve().then(() => {
        checkAccess()
        return event.acknowledge?.(delivery.ackReaction)
      }).catch(() => {})
    }
    try {
      await this.workspace.lanes.get(chatId + '/' + botId)
      if (signal.aborted) return
      checkAccess()
      const result = this.db.get<{ status: string, error: string, text: string | null }>(`SELECT t.status,t.error,m.text FROM tasks t LEFT JOIN messages m ON m.taskId=t.id
        WHERE t.messageId=? AND t.botId=?`, messageId, botId)
      let output = 'BoTeam 未生成回复，请在桌面端查看任务状态。'
      if (result?.status === 'done' && result.text) output = result.text
      if (result?.status === 'failed' && result.error === antigravityLocationMessage)
        output = 'Google 拒绝了当前地区的 Antigravity 请求。请联系工作台管理员，在频道配置中选择其他可用的 Bot 后重新发送。'
      const parts = row.id === 'discord' ? discordChunks(output, delivery.chunkSize) : chunks(output)
      for (const [i, part] of parts.entries()) {
        if (signal.aborted) return
        checkAccess()
        await reply(part, { reference: delivery.replyMode === 'all' || (i === 0 && delivery.replyMode === 'first'), beforeSend: checkAccess })
      }
      if (!signal.aborted) this.db.run('DELETE FROM channel_deliveries WHERE messageId=?', messageId)
    } catch (e) {
      if (!signal.aborted) {
        this.db.run("UPDATE channel_deliveries SET state='unconfirmed' WHERE messageId=?", messageId)
        live.detail = '回复投递失败。' + diagnostic(e)
        this.workspace.notify()
      }
    } finally { live.pendingReplies-- }
  }
  close() {
    this.closed = true
    for (const id of this.setups.keys()) this.cancelSetup(id)
    for (const id of this.sessions.keys()) this.stop(id)
  }
}
