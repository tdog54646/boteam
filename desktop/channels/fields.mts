import { z } from 'zod'
import { storedJson } from '../../shared/guards.mts'
import { ChannelError } from './transport.mts'

const text = z.string().optional()
const credentials = z.object({id:text, region:text, owner:text, token:text, secret:text})
const visible = credentials.pick({id:true, region:true, owner:true}).extend({
  managed: z.boolean().optional(), slackRevision: text,
})

export type ChannelCredentials = z.infer<typeof credentials>
export type ChannelFields = z.infer<typeof visible>

export function readChannelFields(text?: string | null): ChannelFields {
  return text ? visible.safeParse(storedJson(text)).data ?? {} : {}
}

export function readCredentials(text: string): ChannelCredentials {
  const fields = credentials.safeParse(storedJson(text)).data
  if (!fields) throw new ChannelError('频道凭据损坏，请重新连接频道。')
  return fields
}
