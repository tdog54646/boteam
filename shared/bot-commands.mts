import type { ComposioAction, ComposioState, SubscriptionView } from './contracts/composio.mts'
import type { ServiceAction, ServiceReply, ServiceCardAnswer } from './contracts/services.mts'
import type { BotAccess, BotRef, BotProfileCommands, BotProfileReplies, AvatarRequest } from './contracts/bot-profile.mts'
import type { ItemCommentInput } from './contracts/bot-items.mts'
import type { ChannelCommands, ChannelReplies, ChannelPermission, ChannelPermissionOptions } from './contracts/channels.mts'
import type { PeerCreate, PeerList, PeerRoster, PeerSettings } from './contracts/peers.mts'
import type { OwnToolEdit, OwnTools, BotSkill } from './contracts/bot-resources.mts'
import type { FieldsOf, NamedEntity } from './contracts/common.mts'
import type {
  BotTemplate, BotShareRequest as ShareRequest, ShareVersion, ConfigureSharedSchedule,
  AutomationChoices, ShareStatus, ShareLink, SkillPreview,
} from './contracts/sharing.mts'
export type { BotTemplate, ShareRequest }

export type BotPictureRequest = { png: string } | {mascot: string; color?: string; outfit?: string}
export interface BotSettingsInput {
  name: string
  accountId?: string
  provider?: string
  model?: string
  effort?: string
  cwd?: string
  access?: BotAccess
  template?: BotTemplate
  picture?: string
  mascot?: {mascot: string; color?: string | null; outfit?: string | null}
  connectors?: string[]
}
type ChannelRef = {id:string; botId:string}

type AdditionalChannels = Omit<ChannelCommands, 'channelRefresh'> & {
  channelRefresh: ChannelCommands['channelRefresh'] | undefined
}
export interface BotCommands extends BotProfileCommands, AdditionalChannels {
  createBot: BotSettingsInput
  editBot: BotRef & Partial<BotSettingsInput>
  removeBot: BotRef
  botItemComment: ItemCommentInput
  botServiceCard: ServiceCardAnswer
  botServices: ServiceAction
  botAvatarCapability: undefined
  botAvatarGenerate: AvatarRequest
  botAvatarCancel: {requestId: string}
  botComposioEvents: ComposioAction
  botConfigureSharedSchedule: ConfigureSharedSchedule
  botShareAutomationChoices: BotRef
  botShareSkillChoices: BotRef
  botOwnSkills: BotRef
  botOwnTools: BotRef
  botSetOwnTool: BotRef & OwnToolEdit
  botRevealSkills: BotRef
  botPeerList: undefined
  botPeerSettings: undefined
  botPeerOffer: {address?:string}
  botPeerStop: undefined
  botPeerRevoke: BotRef
  botPeerPair: {name: string; link: string}
  botPeerRemove: BotRef
  botPeerRoster: BotRef
  botPeerCreate: PeerCreate
  botPeerCopyOffer: undefined
  botCloudConnect: {origin: string; token: string}
  botCloudDisconnect: undefined
  botCloudReceive: {link: string; serviceOrigin?: string}
  botCloudStatus: BotRef
  botCloudCopy: BotRef
  botCloudPublish: ShareRequest & {expected?: ShareVersion | null}
  botCloudStop: BotRef & {expected: ShareVersion}
  botShareImport: {language?: string}
  botShareExport: ShareRequest
  botShareCopy: ShareRequest
  copyBotPath: BotRef
  claimBotImport: undefined
  channelOpenGuide: {id: string; region?: string; destination?: string}
  channelPermissionOptions: ChannelRef & {refresh?: boolean}
  channelSetPermission: ChannelRef & {permission: string; expectedRevision: string}
}

export interface BotReplies extends BotProfileReplies, ChannelReplies {
  createBot: string
  editBot: string
  botItemComment: string
  botServices: ServiceReply<ServiceAction>
  botServiceCard: {state: string} | undefined
  botAvatarCapability: {agent: AvatarRequest['agent']; status: string}[]
  botAvatarGenerate: {mimeType: string; base64: string}
  botComposioEvents: ComposioState | SubscriptionView
  botConfigureSharedSchedule: string
  botShareAutomationChoices: AutomationChoices
  botShareSkillChoices: SkillPreview[]
  botOwnSkills: {directory: string; skills: BotSkill[]}
  botOwnTools: OwnTools
  botSetOwnTool: OwnTools
  botRevealSkills: string
  botPeerList: PeerList
  botPeerSettings: PeerSettings
  botPeerOffer: {link: string; expiresAt: number}
  botPeerStop: PeerSettings
  botPeerRevoke: PeerSettings
  botPeerRemove: PeerSettings
  botPeerPair: FieldsOf<NamedEntity>
  botPeerRoster: PeerRoster
  botPeerCreate: NamedEntity & {provider: string}
  botCloudConnect: void
  botCloudDisconnect: void
  botCloudReceive: Omit<BotTemplate, 'omitted'> & {omitted: string[]}
  botCloudStatus: ShareStatus
  botCloudPublish: {signedIn: boolean; share: FieldsOf<ShareLink>}
  botCloudStop: void
  botShareImport: BotTemplate | null
  botShareExport: boolean
  botShareCopy: boolean
  claimBotImport: BotTemplate | null
  channelPermissionOptions: ChannelPermissionOptions
  channelSetPermission: ChannelPermission | undefined
}
