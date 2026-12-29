import { z } from 'zod'
import { hasKey, isRecord, storedJson } from '../shared/guards.mts'
import { platforms, slackInstallation } from '../shared/channel-catalog.mts'
import type { BotConfigPatch } from './bot-types.mts'

const workerConcurrency = z.number().int().min(1).max(4).optional()
// Old settings omit these keys. Apply defaults only inside a valid profile
// or group mode. Missing rows and damaged data must not grant permission.
const enabled = z.boolean().default(true)
const collaborationEnabled = enabled.optional()
const collaboration = {workerConcurrency,allMentions:z.boolean().optional(),proactiveDelegation:collaborationEnabled,autoRelay:collaborationEnabled}
export const groupModeSchema = z.union([
  z.object({...collaboration,kind:z.literal('bot'), botId:z.string().min(1)}),
  z.object({...collaboration,kind:z.enum(['mentions','all'])}),
])
export type BotGroupMode = z.infer<typeof groupModeSchema>

export function readGroupMode(text: string): BotGroupMode {
  // A damaged default must never widen the audience of an unaddressed note.
  return groupModeSchema.safeParse(storedJson(text)).data ?? {kind:'mentions',proactiveDelegation:false,autoRelay:false}
}

export const patrolHours = {
  'every-4h':[8,12,16,20], 'every-2h':[8,10,12,14,16,18,20], 'twice-daily':[8,13], mornings:[8],
} satisfies Record<string, [number,...number[]]>

const channels = platforms.map(platform => platform.id)
const channel = z.string().refine(id => channels.includes(id) || slackInstallation(id))
const sender = z.string().max(1024).refine(s => !s.includes('\0')).trim().min(1)
const disabled = z.boolean().default(false)
const notifications = z.object({muted:disabled, approval:enabled, completed:enabled, failed:enabled})
export const botConfigSchema = z.object({
  paused: disabled,
  proactiveDelegation:collaborationEnabled,
  workerConcurrency,
  codeWork:z.enum(['workers','self']).optional(),
  questions:z.enum(['needs-you','chat']).optional(),
  publicRole:z.string().trim().max(240).refine(text=>!text.includes('\0')).optional(),
  lookAround: z.object({
    on:enabled, weekdaysOnly:enabled,
    every:z.custom<keyof typeof patrolHours>(v => typeof v === 'string' && hasKey(patrolHours,v)).default('every-4h'),
    focus:z.string().max(500).refine(s => !s.includes('\0')).default(''),
  }).prefault({}),
  tidyUp:z.object({on:enabled, every:z.enum(['night','week']).default('night'), autoLearn:enabled}).prefault({}),
  itemsStale:z.literal([3,5,7,14,'never']).default(5),
  notifications:notifications.prefault({}),
  access:z.object({
    mode:z.enum(['channel','owner','allowlist']),
    members:z.array(z.object({channel,sender})).max(200),
  }).default(() => ({mode:'channel' as const,members:[]})),
  connectors:z.array(channel).transform(list => [...new Set(list)]).default(() => [...channels]),
  autoLearnAfter:z.object({at:z.string(),seq:z.number().int().nonnegative()}).optional(),
})
export type BotConfig = z.infer<typeof botConfigSchema>

export function storedBotConfig(text: string) {
  return botConfigSchema.safeParse(storedJson(text)).data
}

// Old profiles may only have a few preferences. Unreadable profiles remain
// visible but cannot grant access or start new work until explicitly repaired.
export function readBotConfig(text: string): BotConfig {
  return storedBotConfig(text) ?? botConfigSchema.parse({
    paused:true, proactiveDelegation:false, access:{mode:'owner',members:[]}, connectors:[], lookAround:{on:false},
    tidyUp:{on:false,autoLearn:false}, notifications:{muted:true},
  })
}

export function changeBotConfig(previous: BotConfig, patch: BotConfigPatch): BotConfig {
  const invalid = () => new Error('Bot 设置无效，请检查选项。')
  const merged: Record<string, unknown> = {...previous}
  for (const key of ['paused','proactiveDelegation','workerConcurrency','codeWork','questions','publicRole','itemsStale','access','connectors'] as const) {
    if (!(key in patch)) continue
    if (patch[key] === undefined) throw invalid()
    merged[key] = patch[key]
  }
  for (const key of ['lookAround','tidyUp','notifications'] as const) {
    if (!(key in patch)) continue
    const input = patch[key]
    if (!isRecord(input) || Object.values(input).some(v => v === undefined)) throw invalid()
    if (key === 'notifications' && Object.keys(input).some(k => !hasKey(notifications.shape,k))) throw invalid()
    merged[key] = {...previous[key], ...input}
  }
  const updated = botConfigSchema.safeParse(merged)
  if (!updated.success) throw invalid()
  return updated.data
}
