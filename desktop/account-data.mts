import { z } from 'zod'
import { storedJson } from '../shared/guards.mts'
import type { QuotaWindow } from '../shared/renderer-models.mts'
import type { AccountRow, StoredAccount } from './rows.mts'

import { accountProfile } from './account-fields.mts'
export { detectedFields, accountStatus, type AccountFields } from './account-fields.mts'

export function readAccount({ info, ...keys }: AccountRow): StoredAccount {
  const data = accountProfile.safeParse(storedJson(info)).data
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
