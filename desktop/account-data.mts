import { z } from 'zod'
import { storedJson } from '../shared/guards.mts'
import type { QuotaWindow } from '../shared/renderer-models.mts'
import type { AccountRow, StoredAccount } from './rows.mts'

const text = z.string().optional()
const flag = z.boolean().optional()
export const accountStatus = z.enum(['ready','login','blocked','missing'])
const loginState = z.enum(['signed-in','signed-out','unknown','native','gateway'])

// Whitelist the fields returned by adapters. CLI credentials and transient
// gateway connections have separate storage and never belong in a snapshot.
export const detectedFields = z.object({
  email: text, source: text, sourceKind: text, origin: text, bin: text, status: accountStatus,
  reason: text, plan: text, model: text, cwd: text, credentialSource: text, managed: flag,
  appInstalled: flag, organization: text, loginState: loginState.optional(), quota: text,
})
export type AccountFields = z.infer<typeof detectedFields>
const profile = detectedFields.extend({
  name: text, gatewayUrl: text,
  // Legacy profiles can predate CLI discovery.
  source: text.default(''), bin: text.default(''), status: accountStatus.default('missing'),
})

export function readAccount({ info, ...keys }: AccountRow): StoredAccount {
  const data = profile.safeParse(storedJson(info)).data
  return data ? { ...data, ...keys } : {
    ...keys, source:'', bin:'', status:'blocked', reason:'无法读取账号记录，请重新绑定。',
  }
}

export const quotaWindowSchema = z.looseObject({
  minutes: z.number(), remainingPercent: z.number(), resetsAt: z.number().nullish(),
  shared: z.boolean().optional(), group: z.string().optional(),
  modelFamily: z.string().optional(), label: z.string().optional(),
}) satisfies z.ZodType<QuotaWindow>

export function readQuotaWindows(text: string): QuotaWindow[] {
  const list = storedJson(text)
  const now = Date.now()
  const windows = []
  if (Array.isArray(list)) for (const raw of list) {
    const window = quotaWindowSchema.safeParse(raw).data
    if (window && (window.resetsAt == null || window.resetsAt > now)) windows.push(window)
  }
  return windows
}
