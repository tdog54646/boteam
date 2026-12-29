import { z } from 'zod'
import { storedJson } from '../shared/guards.mts'
import type { Approval, TaskRunSettings, TurnStats } from '../shared/renderer-models.mts'
import { dispatchModes } from '../shared/bot-dispatch-intent.mts'
import type { TurnSelection } from './bot-memory-types.mts'
import type { QueuedTurn, TurnSettings } from './workspace-types.mts'

// Only fields saved by the original turn can affect a resumed task. In
// particular, a stored JSON object must not overwrite a new queue command.
type Continuation = Pick<QueuedTurn, 'guest' | 'sharedDirect' | 'channelInvitation' | 'publishReview' | 'dispatchIntent'>
  & {memory?: TurnSelection;skipAccountSwitch?: boolean;switchWake?: {id:string;at:number;revision:number}}

const strings = z.array(z.string())
const settings = z.object({
  model: z.string(),
  effort: z.string(),
  permission: z.string(),
  planMode: z.boolean().optional(),
  slashCommand: z.string().optional(),
  goalObjective: z.string().optional(),
  extensionIds: strings.optional(),
  extensionLabels: strings.optional(),
  guestMention: z.boolean().optional(),
  reviewItemWrites: z.boolean().optional(),
  requiresPlugin: z.boolean().optional(),
  scheduledGroup: z.boolean().optional(),
  workerInternal: z.boolean().optional(),
}) satisfies z.ZodType<TurnSettings>

// A historical turn may have fewer settings than a resumable turn. Never
// supply defaults here that could turn a damaged row into a runnable command.
const historicalSettings = settings.extend({
  model: z.string().nullish(), effort: z.string().nullish(), permission: z.string().nullish(),
}).loose() satisfies z.ZodType<TaskRunSettings>
const metadata = z.object({
  annotationLength: z.number().int().nonnegative().optional(),
  draftDigest: z.string().optional(),
  imageIds: strings.optional(),
  mentionedBotIds: strings.optional(),
})
export type MessageMetadata = z.infer<typeof metadata>

const approval = z.union([
  z.object({
    id: z.string(), requestedAt: z.number().int().nonnegative().optional(), kind: z.enum(['permission','approval']).optional(),
    title: z.string().optional(), detail: z.string().optional(),
  }),
  z.object({
    id: z.uuid(), requestedAt: z.number().int().nonnegative().optional(), kind: z.literal('dispatchFiles'),
    recipientId: z.string().min(1), recipientName: z.string().min(1), detail: z.string().min(1).max(8000),
    item: z.string().optional(),
    files: z.array(z.object({id:z.uuid(),name:z.string().min(1),size:z.number().int().nonnegative()})).min(1).max(32),
  }),
  z.object({
    id: z.string(), requestedAt: z.number().int().nonnegative().optional(), kind: z.literal('questions'),
    questions: z.array(z.object({
      id: z.string(), question: z.string(), isOther: z.boolean().optional(),
      options: z.array(z.object({ label: z.string(), description: z.string().optional() })),
    })),
  }),
]) satisfies z.ZodType<Approval>
const stats = z.looseObject({
  model: z.string().optional(), steps: z.number().optional(), modelTimeMs: z.number().optional(),
  costUsd: z.number().optional(), ttftMs: z.number().optional(), inputTokens: z.number().optional(),
  outputTokens: z.number().optional(), cacheHitPercent: z.number().nullish(),
}) satisfies z.ZodType<TurnStats>

export const storedTurnFields = {inputMeta:metadata.nullable(), runSettings:historicalSettings, approval, turnStats:stats}

export function readMessageMetadata(text: string | null | undefined, length: number): MessageMetadata | null | undefined {
  if (text == null || text === 'null') return null
  if (text === '{}') return {}
  const data = metadata.safeParse(storedJson(text)).data
  return data && (data.annotationLength ?? 0) <= length ? data : undefined
}

export function readTaskSettings(text: string): TaskRunSettings | null {
  return text === '{}' ? {} : historicalSettings.safeParse(storedJson(text)).data ?? null
}

export function readTurnStats(text: string | null): TurnStats {
  return text && text !== '{}' ? stats.safeParse(storedJson(text)).data ?? {} : {}
}

export function readApproval(text: string | null): Approval | null {
  return text ? approval.safeParse(storedJson(text)).data ?? null : null
}

const continuation = z.object({
  skipAccountSwitch:z.boolean().optional(),
  switchWake:z.object({id:z.string(),at:z.number().int(),revision:z.number().int()}).optional(),
  guest: z.boolean().optional(),
  sharedDirect: z.boolean().optional(),
  channelInvitation: z.boolean().optional(),
  publishReview: z.boolean().optional(),
  dispatchIntent: z.object({
    targetIds: strings,
    mode: z.enum(dispatchModes).nullable(),
    chooseTargets: z.boolean().optional(),
    provider: z.string().min(1).optional(),
    error: z.string().optional(),
  }).nullish(),
  memory: z.object({
    source: z.string(), version: z.number().int().nonnegative(), picks: strings, changes: strings,
  }).optional(),
}) satisfies z.ZodType<Continuation>

function decode<T>(schema: z.ZodType<T>, text: string): T {
  try { return schema.parse(JSON.parse(text)) }
  catch { throw new Error('无法读取原任务的运行设置或续跑记录。') }
}

export const turnSettings = (text: string): TurnSettings => decode(settings, text)
export const turnContinuation = (text: string): Continuation => decode(continuation, text)
