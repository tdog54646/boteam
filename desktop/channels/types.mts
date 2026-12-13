import type { ChannelAccess, SlackApp } from '../../shared/renderer-models.mts'
import type { ChannelCredentials } from './fields.mts'
import type { SafeStorage } from 'electron'

export type { SlackApp, ChannelCredentials }

export type ChannelStatus = 'connecting' | 'connected' | 'error' | 'scanned' | 'pairing' | 'pin' | 'expired'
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

export interface ChannelPermission {
  permission: string | null
  permissionRevision: string
}

export interface ChannelCommand {
  channelBeginSetup: { setupId: string, refresh?: boolean, initialBotId?: string }
  channelCancelSetup: { setupId: string }
  channelSetAccess: { access: ChannelAccess, expectedAccess?: ChannelAccess }
  channelSetBot: { botId: string | null, expectedBotId?: string, expectedRevision?: string, grantConnector?: boolean }
  channelSave: { botId?: string, initialBotId?: string, fields?: ChannelCredentials }
  channelDisconnect: object
  channelRemove: { revokeSlack?: boolean }
  channelRefresh: object
  channelGrantSender: SenderGrant & { grantId?: string, sender: string }
  channelPair: Partial<SenderGrant> & { setupId?: string, pin?: string, revoke?: boolean, requestId?: string, expectedBotId?: string }
}

export interface SenderGrant {
  grantBotId: string
  expectedRevision: string
  expectedAccessMode: 'owner' | 'channel' | 'allowlist'
  grantConnector?: boolean
}

export type ChannelAction = {
  [K in keyof ChannelCommand]: [method: K, payload: ChannelCommands[K], owner?: unknown, removingManaged?: boolean]
}[keyof ChannelCommand]

export type ChannelCommands = {
  [K in keyof ChannelCommand]: ChannelCommand[K] & { expectedSlackRevision?: string } &
    (K extends 'channelRefresh' ? { id?: string } : { id: string })
}
export type ChannelReplies = {
  [K in keyof ChannelCommand]: K extends 'channelSetBot' ? ChannelPermission : void
}
