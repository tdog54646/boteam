import type { NamedEntity } from '../shared/renderer-models.mts'
import type { PeerMember, PeerMemberRef } from './bot-types.mts'
import type { BotTemplate, BotMascot } from './bot-share-types.mts'

export interface PeerEndpoint {
  address: string
  port: number
  cert: string
}
export interface PeerHost extends PeerEndpoint, NamedEntity {
  secret: Uint8Array
}
export interface PeerService extends PeerEndpoint {
  hostId: string
  secret: Uint8Array
  enabled: number
}
export interface PeerInvitation extends PeerEndpoint {
  id: string
  ticket: string
}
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
export interface PeerReceipt {
  hostId: string
  requestId: string
}
export interface PeerQuestion extends PeerReceipt {
  botId: string
  groupName: string
  text: string
  context?: string
  roomId?: string | null
  images?: string[]
}
export type PeerAnswer =
  | { state: 'working' }
  | { state: 'completed', answer: string, error?: never }
  | { state: 'failed', error: string }

export interface PeerRequests {
  '/v1/pair': { ticket: string, credential: string, name: string }
  '/v1/roster': Record<string, never>
  '/v1/bots': Omit<PeerCreate, 'id'>
  '/v1/questions': Omit<PeerQuestion, 'hostId'>
  '/v2/questions': Omit<PeerQuestion, 'hostId'>
  '/v1/answers': Pick<PeerReceipt, 'requestId'>
}
export interface PeerReplies {
  '/v1/pair': { hostId: string }
  '/v1/roster': PeerRoster
  '/v1/bots': NamedEntity & { provider: string }
  '/v1/questions': { state: 'accepted' }
  '/v2/questions': { state: 'accepted' }
  '/v1/answers': PeerAnswer
}
export interface PeerMemberRow extends Required<Pick<PeerMember, 'id' | 'name' | 'computer' | 'provider' | 'joinedAfter'>>, PeerMemberRef {
  chatId: string
}
export interface PeerAsk extends PeerMemberRef {
  messageId: string
  name: string
  computer: string
  state: 'sending' | 'sent' | 'unknown' | 'done' | 'failed'
  error: string
}
export interface PeerAskRow extends PeerAsk {
  requestId: string
  groupName: string
  question: string
  context: string
  nextAt: number
  attempts: number
  cropIds: string
}
