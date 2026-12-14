import type { NamedEntity } from './common.mts'

// Only channelSave accepts credentials. Snapshot fields omit both secret values.
export type ChannelCredentials = {
  id?: string
  region?: string
  owner?: string
  token?: string
  secret?: string
}
export type ChannelFields = Pick<ChannelCredentials, 'id' | 'region' | 'owner'> & {
  managed?: boolean
  slackRevision?: string
}

export type ChannelStatus = 'connecting' | 'connected' | 'error' | 'scanned' | 'pairing' | 'pin' | 'expired'

export interface ChannelGroup {
  room: string
  allowFrom: string[]
  requireMention: boolean
}

export interface ChannelAccess {
  allowFrom: string[]
  groups: ChannelGroup[]
  dmPolicy: 'pairing' | 'allowlist' | 'open' | 'disabled'
  delivery: {ackReaction: string, replyMode: 'first' | 'all' | 'off', chunkSize: number, mentionPatterns: string[]}
}

export interface Pairing extends NamedEntity {
  sender: string
  room: string
}

export interface SlackApp {appId: string, teamId: string, teamName: string, botUserId: string, owner: string}

export interface Channel {
  id: string
  access: ChannelAccess
  permission?: string | null
  permissionRevision?: string
  configured: boolean
  botId: string
  fields: ChannelFields
  enabled: boolean
  status: ChannelStatus | 'disconnected'
  detail: string
  account: string
  qr: string
  pending: (Pairing & {expiresAt: number, code: string})[]
  setup: {setupId: string, status: ChannelStatus, qr: string, detail: string} | null
  slack?: SlackApp
  allowed: Pairing[]
  chats: (NamedEntity & {updatedAt: string, channel: string, unconfirmed: number})[]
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

export type ChannelCommands = {
  [K in keyof ChannelCommand]: ChannelCommand[K] & { expectedSlackRevision?: string } &
    (K extends 'channelRefresh' ? { id?: string } : { id: string })
}

export type ChannelReplies = {
  [K in keyof ChannelCommand]: K extends 'channelSetBot' ? ChannelPermission : void
}

export type ChannelPermissionOptions = {
  permission: string | null
  revision: string
  unavailable: boolean
  modes: string[]
}
