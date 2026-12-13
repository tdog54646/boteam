import { isRecord, isSafeInteger, storedJson } from '../../shared/guards.mts'
import type { Database } from '../database.mts'
import type { ChannelAccess as ChannelPolicy } from '../../shared/renderer-models.mts'
import { RE2JS } from 're2js'

function defaults(channel: string): ChannelPolicy {
  return { dmPolicy: 'pairing', allowFrom: [], groups: [],
    delivery: { ackReaction: '', replyMode: 'first', chunkSize: channel === 'discord' ? 2000 : 1800, mentionPatterns: [] } }
}

function identifier(value: unknown) {
  if (typeof value !== 'string' || !value.trim() || value.length > 1024 || /[\u0000-\u001f]/.test(value))
    throw new Error('请输入有效的频道或用户 ID。')
  return value.trim()
}

function identifiers(values: unknown) {
  if (!Array.isArray(values) || values.length > 500) throw new Error('名单最多可包含 500 项。')
  return [...new Set(values.map(identifier))]
}

function normalize(channel: string, input: unknown) {
  if (!isRecord(input)) throw new Error('请选择有效的私聊策略。')
  const {dmPolicy} = input
  if (!(dmPolicy === 'pairing' || dmPolicy === 'allowlist' || dmPolicy === 'disabled' ||
      dmPolicy === 'open' && channel !== 'discord')) throw new Error('请选择有效的私聊策略。')
  const allowFrom = identifiers(input.allowFrom)
  if (!Array.isArray(input.groups) || input.groups.length > 500) throw new Error('最多可配置 500 个群聊。')
  const groups = input.groups.map((group: unknown) => {
    if (!isRecord(group) || typeof group.requireMention !== 'boolean') throw new Error('请选择群聊的提及策略。')
    return { room: identifier(group.room), requireMention: group.requireMention, allowFrom: identifiers(group.allowFrom) }
  })
  if (new Set(groups.map(group => group.room)).size !== groups.length) throw new Error('频道 ID 重复。')
  const { delivery } = defaults(channel)
  let compiled: RE2JS[] = []
  if (channel === 'discord') {
    const value = input.delivery
    if (!isRecord(value) || !isSafeInteger(value.chunkSize) || value.chunkSize < 1 || value.chunkSize > 2000)
      throw new Error('消息长度上限应为 1 至 2000。')
    const {replyMode, ackReaction, mentionPatterns} = value
    if (!(replyMode === 'first' || replyMode === 'all' || replyMode === 'off') ||
        typeof ackReaction !== 'string' || ackReaction.length > 100)
      throw new Error('投递设置无效。')
    if (!Array.isArray(mentionPatterns) || mentionPatterns.length > 12) throw new Error('最多可设置 12 条提及规则。')
    compiled = mentionPatterns.map((pattern: unknown) => {
      if (typeof pattern !== 'string' || !pattern.trim() || pattern.length > 256) throw new Error('提及规则须为 1 至 256 个字符。')
      try { return RE2JS.compile(pattern, RE2JS.CASE_INSENSITIVE) }
      catch { throw new Error('提及规则无效，请输入 RE2 正则表达式。') }
    })
    delivery.replyMode = replyMode
    delivery.chunkSize = value.chunkSize
    delivery.ackReaction = ackReaction.trim()
    delivery.mentionPatterns = mentionPatterns.slice()
  }
  return {policy: {dmPolicy, allowFrom, groups, delivery} satisfies ChannelPolicy, compiled}
}

interface StoredPolicy { key: string, policy: ChannelPolicy, compiled: RE2JS[] }

export class ChannelAccess {
  readonly db: Database
  readonly #policies = new Map<string, StoredPolicy>()

  constructor(db: Database) {
    this.db = db
    db.db.exec('CREATE TABLE IF NOT EXISTS channel_policies(channel TEXT PRIMARY KEY REFERENCES channels(id) ON DELETE CASCADE, policy TEXT NOT NULL)')
  }
  #load(channel: string): StoredPolicy {
    const row = this.db.get<{ policy: string }>('SELECT policy FROM channel_policies WHERE channel=?', channel)
    if (!row) {
      this.#policies.delete(channel)
      return {key:'', policy:defaults(channel), compiled:[]}
    }
    const saved = this.#policies.get(channel)
    if (saved?.key === row.policy) return saved
    let next: StoredPolicy
    try {
      next = {key:row.policy, ...normalize(channel, storedJson(row.policy))}
    } catch {
      // Keep the damaged record. A previously paired sender must not bypass it.
      next = {key:row.policy, policy:{...defaults(channel), dmPolicy:'disabled'}, compiled:[]}
    }
    this.#policies.set(channel,next)
    return next
  }
  read(channel: string): ChannelPolicy {
    return structuredClone(this.#load(channel).policy)
  }
  save(channel: string, input: ChannelPolicy, expectedAccess?: ChannelPolicy) {
    if (expectedAccess && JSON.stringify(normalize(channel, expectedAccess).policy) !== JSON.stringify(this.#load(channel).policy))
      throw new Error('其他窗口已更改频道设置，请检查最新配置后再保存。')
    const next = normalize(channel, input)
    const key = JSON.stringify(next.policy)
    this.db.run('INSERT OR REPLACE INTO channel_policies(channel,policy) VALUES(?,?)', channel, key)
    this.#policies.set(channel, {key, ...next})
  }
  delivery(channel: string) { return this.read(channel).delivery }
  decision(channel: string, event: { group: boolean, room: string, sender: string, paired: boolean, mentioned?: boolean, text?: string }): 'allow' | 'deny' | 'pair' {
    const {policy:access, compiled} = this.#load(channel)
    if (event.group) {
      if (channel === 'discord' && access.dmPolicy === 'disabled') return 'deny'
      const group = access.groups.find(entry => entry.room === event.room)
      // Keep grants from older BoTeam workspaces until a group policy is explicitly saved.
      if (!group) return event.paired && !this.db.get('SELECT 1 FROM channel_policies WHERE channel=?', channel) ? 'allow' : 'deny'
      if (group.allowFrom.length && !group.allowFrom.includes(event.sender)) return 'deny'
      if (!group.requireMention || event.mentioned) return 'allow'
      return compiled.some(pattern => pattern.test(event.text || '')) ? 'allow' : 'deny'
    }
    if (access.dmPolicy === 'disabled') return 'deny'
    if (access.dmPolicy === 'open' || event.paired || access.allowFrom.includes(event.sender)) return 'allow'
    return access.dmPolicy === 'pairing' ? 'pair' : 'deny'
  }
}
