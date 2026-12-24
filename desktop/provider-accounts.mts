import { z } from 'zod'
import { storedJson } from '../shared/guards.mts'
import { accountProvider, isManagedProvider, orderedAccounts, savedProviderAccount,
  type ProviderAccountChange, type ProviderAccountSettings } from '../shared/provider-accounts.mts'
import type { Database } from './database.mts'

// Preferences are local to this installation, outside exported workspace settings.
// Only IDs and scheduling information belong here. Logins stay with the native adapters.
const settingsKey = 'provider-accounts'
const id = z.string().min(1).max(256)
const policy = z.enum(['ask','keep','restart'])
const settings = z.object({
  automatic: z.boolean().default(false),
  selected: z.record(z.string(),id).default({}),
  order: z.record(z.string(),z.array(id)).default({}),
  paused: z.record(z.string(),z.array(id)).default({}),
  cooldowns: z.array(z.object({
    accountId:id, scope:z.string(), until:z.number().int(), estimated:z.boolean(), recordedAt:z.number().int(),
  })).default([]),
  claudeUsage: z.boolean().default(true),
  running: z.object({claude:policy,antigravity:policy}).default({claude:'ask',antigravity:'ask'}),
  revision: z.number().int().default(0),
}) satisfies z.ZodType<ProviderAccountSettings>

export function readProviderAccounts(db: Database): ProviderAccountSettings {
  const row = db.get<{value:string}>('SELECT value FROM settings WHERE key=?', settingsKey)
  const value = settings.safeParse(row ? storedJson(row.value) : {}).data ?? settings.parse({claudeUsage:false})
  value.cooldowns = value.cooldowns.filter(c => c.until > Date.now())
  return value
}

export function writeProviderAccounts(db: Database, value: ProviderAccountSettings, manual = true) {
  if (manual) value.revision++
  db.run('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)',settingsKey,JSON.stringify(value))
}

export function selectedAccount(db: Database, id: string) {
  const provider=accountProvider(id)
  if (!isManagedProvider(provider)) return
  const selected = readProviderAccounts(db).selected[provider]
  if (!selected) return
  const account = db.account(selected)
  if (!savedProviderAccount(account,provider)) throw new Error('所选账户与提供商不匹配，请重新选择。')
  return account
}

export function rememberProviderAccount(db: Database, provider: string, accountId: string) {
  if (!isManagedProvider(provider)) return
  const value = readProviderAccounts(db)
  const saved = orderedAccounts(db.accounts(),provider,value.order[provider])
  value.order[provider] = [...saved.filter(a => a.id !== accountId).map(a => a.id),accountId]
  writeProviderAccounts(db,value)
}

export function forgetProviderAccount(db: Database, provider: string, accountId: string) {
  if (!isManagedProvider(provider)) return
  const value = readProviderAccounts(db)
  if (value.selected[provider] === accountId) delete value.selected[provider]
  for (const list of [value.order,value.paused]) {
    if (list[provider]) list[provider] = list[provider].filter(id => id !== accountId)
  }
  value.cooldowns = value.cooldowns.filter(c => c.accountId !== accountId)
  writeProviderAccounts(db,value)
}

const invalid = () => new Error('账户设置无效或列表已变更，请刷新后重试。')

export function configureProviderAccounts(db: Database, change: ProviderAccountChange) {
  if (!change || typeof change !== 'object') throw invalid()
  return db.transaction(() => {
    const value = readProviderAccounts(db)
    if (change.action === 'automatic' || change.action === 'claudeUsage') {
      if (typeof change.enabled !== 'boolean') throw invalid()
      value[change.action] = change.enabled
    } else {
      if (!('provider' in change) || !isManagedProvider(change.provider)) throw invalid()
      const {provider} = change
      if (change.action === 'select' && change.terminals !== undefined &&
          ((provider!=='claude' && provider!=='antigravity') || !['keep','restart'].includes(change.terminals))) throw invalid()
      if (change.action==='running') {
        if ((provider!=='claude' && provider!=='antigravity') || !policy.safeParse(change.mode).success) throw invalid()
        value.running[provider] = change.mode
      } else if (change.action === 'order') {
        const {accountIds} = change
        if (!Array.isArray(accountIds)) throw invalid()
        const ids = new Set(accountIds)
        const saved = orderedAccounts(db.accounts(),provider)
        if (ids.size !== accountIds.length || saved.length !== ids.size || saved.some(a => !ids.has(a.id))) throw invalid()
        value.order[provider] = [...accountIds]
      } else if (change.action === 'select' && change.accountId === null) {
        delete value.selected[provider]
      } else {
        if (!id.safeParse(change.accountId).success) throw invalid()
        const account = db.account(change.accountId!)
        if (!savedProviderAccount(account,provider)) throw invalid()
        if (change.action === 'select') {
          if (account.status !== 'ready' || account.loginState === 'signed-out')
            throw new Error('请先重新授权此账户。')
          value.selected[provider] = account.id
        } else if (change.action === 'pause' && typeof change.paused === 'boolean') {
          const paused = new Set(value.paused[provider])
          if (change.paused) paused.add(account.id)
          else paused.delete(account.id)
          value.paused[provider] = [...paused]
        } else throw invalid()
      }
    }
    writeProviderAccounts(db,value)
    return value
  })
}
