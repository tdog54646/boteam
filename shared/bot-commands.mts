import type { ReplyOf } from './async-types.mts'
import type { ComposioAction } from '../desktop/bot-composio-events.mts'
import type { AvatarRequest, BotAvatarGeneration } from '../desktop/bot-avatar-generation.mts'
import type { ServiceAction, ServiceCardAnswer } from '../desktop/bot-service-types.mts'
import type { BotAccess, BotRef, BotProfileCommands, BotProfileReplies } from '../desktop/bot-types.mts'
import type { ItemCommentInput } from '../desktop/bot-item-types.mts'
import type { ChannelCommands, ChannelReplies } from '../desktop/channels/types.mts'
import type { ChannelPermissions } from '../desktop/channels/permissions.mts'
import type { BotPeers } from '../desktop/bot-peers.mts'
import type { BotShareCloud } from '../desktop/bot-share-cloud.mts'
import type { PeerCreate } from '../desktop/bot-peer-types.mts'
import type { OwnToolEdit } from '../desktop/bot-own-tools.mts'
import type { BotTemplate, BotShareRequest as ShareRequest, ShareVersion, ConfigureSharedSchedule } from '../desktop/bot-share-types.mts'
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

type PublicProfileReplies = Omit<BotProfileReplies, 'botRunPatrol' | 'botRunTidy'>
export interface BotReplies extends PublicProfileReplies, ChannelReplies {
  botRunPatrol: {ok: boolean}
  botRunTidy: {ok: boolean}
  createBot: string
  editBot: string
  botItemComment: ReplyOf<typeof import('../desktop/bot-item-turns.mts').sendItemComment>
  botServices: ReplyOf<import('../desktop/bot-services.mts').BotServices['action']>
  botServiceCard: ReplyOf<import('../desktop/bot-service-cards.mts').BotServiceCards['answer']>
  botAvatarCapability: ReplyOf<BotAvatarGeneration['capability']>
  botAvatarGenerate: ReplyOf<BotAvatarGeneration['generate']>
  botComposioEvents: ReplyOf<import('../desktop/bot-composio-events.mts').BotComposioEvents['handle']>
  botConfigureSharedSchedule: ReplyOf<typeof import('../desktop/bot-shared-automations.mts').configureSharedSchedule>
  botShareAutomationChoices: ReplyOf<typeof import('../desktop/bot-shared-automations.mts').automationChoices>
  botShareSkillChoices: ReplyOf<typeof import('../desktop/bot-share-skills.mts').previewShareSkills>
  botOwnSkills: ReplyOf<typeof import('../desktop/bot-own-skills.mts').botOwnSkills>
  botOwnTools: ReplyOf<import('../desktop/bot-own-tools.mts').BotOwnTools['read']>
  botSetOwnTool: ReplyOf<import('../desktop/bot-own-tools.mts').BotOwnTools['save']>
  botRevealSkills: string
  botPeerList: ReplyOf<BotPeers['list']>
  botPeerSettings: ReplyOf<BotPeers['view']>
  botPeerOffer: ReplyOf<BotPeers['offer']>
  botPeerStop: ReplyOf<BotPeers['stop']>
  botPeerRevoke: ReplyOf<BotPeers['revoke']>
  botPeerRemove: ReplyOf<BotPeers['remove']>
  botPeerPair: ReplyOf<BotPeers['pair']>
  botPeerRoster: ReplyOf<BotPeers['roster']>
  botPeerCreate: ReplyOf<BotPeers['create']>
  botCloudConnect: ReplyOf<import('../desktop/bot-cloud-settings.mts').BotCloudSettings['connect']>
  botCloudDisconnect: ReplyOf<import('../desktop/bot-cloud-settings.mts').BotCloudSettings['disconnect']>
  botCloudReceive: ReplyOf<BotShareCloud['receive']>
  botCloudStatus: ReplyOf<BotShareCloud['status']>
  botCloudPublish: ReplyOf<BotShareCloud['publish']>
  botCloudStop: ReplyOf<BotShareCloud['stop']>
  botShareImport: BotTemplate | null
  botShareExport: boolean
  botShareCopy: boolean
  claimBotImport: BotTemplate | null
  channelPermissionOptions: ReplyOf<ChannelPermissions['options']>
  channelSetPermission: ReplyOf<ChannelPermissions['save']>
}
