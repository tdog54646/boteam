import type { SlackApp, ChannelStatus, ChannelCommand, ChannelCommands } from '../../shared/contracts/channels.mts'
import type { ChannelCredentials } from './fields.mts'
import type { SafeStorage } from 'electron'

export type { SlackApp, ChannelCredentials }
export type {
  ChannelStatus, ChannelPermission, ChannelCommand, SenderGrant, ChannelCommands, ChannelReplies,
} from '../../shared/contracts/channels.mts'

export interface ChannelIdentity { id: string, botId: string, generation: string, credentials?: Uint8Array }
export interface ChannelRow extends ChannelIdentity { enabled: number, credentials: Uint8Array }

export interface ChannelEvent {
  // Some SDKs expose optional identifiers. Channels.receive validates them before dispatch.
  id?: string | null
  room?: string | null
  sender?: string | null
  text?: string | null
  name?: string | null
  roomName?: string
  conversation?: string
  guild?: string
  group: boolean
  mentioned?: boolean
  managedSlack?: boolean
  acknowledge?(emoji: string): Promise<unknown>
  onAccepted?(chatId: string): void
  reply(text: string, options?: { reference: boolean, beforeSend(): void }): Promise<unknown>
}

export interface ChannelContext {
  signal: AbortSignal
  deliverySignal: AbortSignal
  canStartPairing: boolean
  status(status: ChannelStatus, detail?: string): void
  ready(label: string, identity?: string): void
  checkSlackApp(app: SlackApp): void
  recordSlackApp(app: SlackApp): void
  hasSlackThread(room: string): boolean
  uninstallSlackApp(): void
  recordedSlackEvent(room: string, id: string): boolean
  receive(event: ChannelEvent): Promise<void> | undefined
  qr(value: string): Promise<void>
  requestPin(): Promise<string>
  load(key: string): string | null | Promise<string>
  store(key: string, value: string | null): void | Promise<void>
  clearKeys(): void
  transaction(callback: () => void): void
}

export interface PairRequest {
  id: string
  room: string
  sender: string
  code: string
  name: string
  expiresAt: number
}

export interface ChannelSession {
  controller: AbortController
  status: ChannelStatus
  pending: Map<string, PairRequest>
  detail: string
  pendingReplies: number
  pendingTimer?: NodeJS.Timeout | null
  label?: string
  qr?: string
  setupId?: string | null
  owner?: unknown
  pin?: ((value: string) => void) | null
  keys?: Map<string, string>
  identity?: string
  slackOwner?: string
}

export type ChannelConnector = (context: ChannelContext, credentials: ChannelCredentials) => Promise<void>
export interface ChannelOptions {
  safeStorage?: SafeStorage
  connectors?: Record<string, ChannelConnector>
}

export type ChannelAction = {
  [K in keyof ChannelCommand]: [method: K, payload: ChannelCommands[K], owner?: unknown, removingManaged?: boolean]
}[keyof ChannelCommand]
