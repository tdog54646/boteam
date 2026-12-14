import type { CommandArgs, CommandResult, Invoke } from '../../shared/ipc.mts'
import type { ServiceAction, ServiceReplies, ServiceReply } from '../../shared/contracts/services.mts'
import type { BotConfig, BotGroupMode } from '../../shared/contracts/bot-profile.mts'
import type { ChannelCredentials, ChannelFields } from '../../shared/contracts/channels.mts'
import type { AccountFields } from '../../shared/contracts/accounts.mts'
import type { ItemChange } from '../../shared/contracts/bot-items.mts'
import type { ReplyOf } from '../../shared/async-types.mts'
import type { BotComposioEvents } from '../../desktop/bot-composio-events.mts'
import type { BotMemoryTidy } from '../../desktop/bot-memory-tidy.mts'
import type { AgentUpdates } from '../../desktop/agent-updates.mts'
import type { Accounts } from '../../desktop/accounts.mts'
import type { BotWebhooks } from '../../desktop/bot-webhooks.mts'
import type { ProviderEvents } from '../../desktop/bot-provider-events.mts'
import type { BotNativeConnectors } from '../../desktop/bot-native-connectors.mts'
import type { BotGoogle } from '../../desktop/bot-google.mts'
import type { Composio } from '../../desktop/bot-service-composio.mts'
import type { BotOwnTools } from '../../desktop/bot-own-tools.mts'
import type { BotPeers } from '../../desktop/bot-peers.mts'
import type { BotShareCloud } from '../../desktop/bot-share-cloud.mts'
import type { BotAvatarGeneration } from '../../desktop/bot-avatar-generation.mts'
import type { ComposioState, SubscriptionView } from '../../shared/contracts/composio.mts'
import type { ManagedSlackTeam, SlackPostingIdentity } from '../../shared/contracts/managed-slack.mts'
import type { SlackInstallState } from '../../services/slack-host.mts'
import type { ReplyDelta } from '../../shared/workspace-updates.mts'
import type { WorkspaceInit } from '../../desktop/workspace-types.mts'
import type { z } from 'zod'

type Plain<T> = [T] extends [Record<string, unknown>] ? true : false
type Same<T, U> = [T, U, keyof T, keyof U, Plain<T>] extends [U, T, keyof U, keyof T, Plain<U>] ? true : false
type Assert<T extends true> = T

// Section names must never reach a legacy reply-only host.
export type LegacyListener = Assert<Same<NonNullable<WorkspaceInit['notify']>, (reply?: ReplyDelta) => void>>

// The public declarations and the values actually decoded by the host must agree.
export type SchemaChecks = [
  Assert<Same<BotConfig, z.infer<typeof import('../../desktop/bot-config.mts').botConfigSchema>>>,
  Assert<Same<BotGroupMode, z.infer<typeof import('../../desktop/bot-config.mts').groupModeSchema>>>,
  Assert<Same<AccountFields, z.infer<typeof import('../../desktop/account-data.mts').detectedFields>>>,
  Assert<Same<ItemChange, z.infer<typeof import('../../desktop/bot-item-data.mts').itemFields.changes>[number]>>,
  Assert<Same<ChannelFields, import('../../desktop/channels/fields.mts').ChannelFields>>,
  Assert<Same<ChannelCredentials, import('../../desktop/channels/fields.mts').ChannelCredentials>>,
  Assert<Same<SlackPostingIdentity, import('../../services/slack-host.mts').SlackPostingIdentity>>,
  Assert<Same<ManagedSlackTeam['state'], SlackInstallState['state']>>,
]

// Several host methods infer their return values from projections or database queries.
export type ReplyChecks = [
  Assert<Same<CommandResult<'checkAgentVersions'>, ReplyOf<AgentUpdates['checkVersions']>>>,
  Assert<Same<CommandResult<'checkAgentVersions'>[string], ReplyOf<AgentUpdates['checkVersions']>[string]>>,
  Assert<Same<CommandResult<'agentUpdateLog'>, ReplyOf<AgentUpdates['read']>>>,
  Assert<Same<CommandResult<'detect'>[number], ReplyOf<Accounts['detect']>[number]>>,
  Assert<Same<CommandResult<'detect'>, ReplyOf<Accounts['detect']>>>,
  Assert<Same<CommandResult<'profileStats'>, ReplyOf<typeof import('../../desktop/profile-stats.mts').profileStats>>>,
  Assert<Same<CommandResult<'botAvatarCapability'>, ReplyOf<BotAvatarGeneration['capability']>>>,
  Assert<Same<CommandResult<'botAvatarGenerate'>, ReplyOf<BotAvatarGeneration['generate']>>>,
  Assert<Same<CommandResult<'botPeerSettings'>, ReplyOf<BotPeers['view']>>>,
  Assert<Same<CommandResult<'botOwnTools'>, ReplyOf<BotOwnTools['read']>>>,
  Assert<Same<CommandResult<'botCloudReceive'>, ReplyOf<BotShareCloud['receive']>>>,
  Assert<Same<ComposioState, ReplyOf<BotComposioEvents['state']>>>,
  Assert<Same<SubscriptionView, ReplyOf<BotComposioEvents['inspect']>['view']>>,
  Assert<Same<CommandResult<'botTidyHistory'>[number], ReplyOf<BotMemoryTidy['history']>[number]>>,
  Assert<Same<CommandResult<'botComposioEvents'>, ReplyOf<BotComposioEvents['handle']>>>,
  Assert<Same<ServiceReplies['webhooks']['list'], ReplyOf<BotWebhooks['list']>>>,
  Assert<Same<ServiceReplies['nativeStatus'], ReplyOf<BotNativeConnectors['status']>>>,
  Assert<Same<ServiceReplies['nativeConnector']['eventStatus'], ReplyOf<ProviderEvents['action']>>>,
  Assert<Same<ServiceReplies['googleStatus'], ReplyOf<BotGoogle['status']>>>,
  Assert<Same<ServiceReplies['apps'], ReplyOf<Composio['catalog']>>>,
  Assert<Same<ServiceReplies['accounts'], ReplyOf<Composio['accounts']>>>,
]

type Operations<A, P = ServiceAction> = P extends { action: infer K, operation: infer O }
  ? A extends K ? O : never : never
type CheckReplies = {
  [A in keyof ServiceReplies]: [Operations<A>] extends [never]
    ? Same<ServiceReply<ServiceAction & {action: A}>, ServiceReplies[A]>
    : Same<Operations<A>, keyof ServiceReplies[A]> extends true ? {
        [O in keyof ServiceReplies[A]]: Same<ServiceReply<ServiceAction & {action: A, operation: O}>, ServiceReplies[A][O]>
      }[keyof ServiceReplies[A]] : false
}
export type ServiceChecks = [
  Assert<Same<CommandArgs<'botServices'>, ServiceAction>>,
  Assert<Same<ServiceAction['action'], keyof ServiceReplies>>,
  Assert<CheckReplies[keyof CheckReplies]>,
]

declare const invoke: Invoke
const inspection = await invoke('botComposioEvents', {action: 'inspect', id: 'bot'})
const state = await invoke('botComposioEvents', {action: 'state', id: 'bot'})
inspection.version.toUpperCase()
state.rules.map(rule => rule.name)
// @ts-expect-error Only the state view includes event rules.
inspection.rules
// @ts-expect-error A state snapshot does not describe an inspected subscription.
state.version
// @ts-expect-error A registration must include the inspected version.
invoke('botComposioEvents', {action: 'register', id: 'bot'})

const snapshot = await invoke('snapshot')
// @ts-expect-error The account's credential source is never in a workspace snapshot.
snapshot.accounts[0]!.credentialSource
// @ts-expect-error Slack credentials must stay out of the visible channel fields.
snapshot.channels[0]!.fields.secret
const peers = await invoke('botPeerSettings')
// @ts-expect-error A pairing ticket is not part of the host list.
peers.hosts[0]!.ticket
