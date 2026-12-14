import type { NamedEntity } from './common.mts'
import type { BotTemplate, BotMascot } from './sharing.mts'

export interface PeerRoster {
  agents: { provider: string, name: string }[]
  groupCrops?: boolean
  bots: (NamedEntity & { provider: string, paused: boolean, canAnswer?: boolean })[]
}

export interface PeerCreate extends NamedEntity {
  provider: string
  requestId: string
  template?: BotTemplate
  picture?: string
  mascot?: BotMascot
}

export type PeerList = { hosts: NamedEntity[] }
export type PeerSettings = PeerList & {
  clients: NamedEntity[]
  addresses: string[]
  address: string | null
  sharing: boolean
  inviteExpiresAt: number | null
  error: string
}
