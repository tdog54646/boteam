// Type-only contract. The sandboxed preload must not load the Node implementation.
import type { DetectedAgent, WorkspaceSnapshot } from './renderer-models.mts'
import type { EditorStatus } from './contracts/plugins.mts'
import type { PluginCommands, PluginReplies } from './plugin-commands.mts'
import type { PanelReply, ViewInputs, ViewReplies } from './contracts/workspace-views.mts'
import type { UpdateBatch } from './workspace-updates.mts'
import type { ChatCommands, ChatReplies } from './chat-commands.mts'
import type { BotCommands, BotReplies, BotTemplate } from './bot-commands.mts'
import type { PanelCommands, PanelReplies, TerminalStart, TerminalSession, TerminalOutput, InstallationCommand } from './panel-commands.mts'
import type { SettingsPatch } from './agent-preferences.mts'
import type { AccountCandidate, AgentUpdate, AgentVersion, ProfileReport, StorageUsage } from './contracts/accounts.mts'
import type { AgentModel } from './contracts/agents.mts'
import type { FieldsOf } from './contracts/common.mts'
import type { SetItemReply } from './contracts/bot-items.mts'
import type { ServiceReply } from './contracts/services.mts'
import type { ComposioState, SubscriptionView } from './contracts/composio.mts'

type InstallationReplies = {
  install: TerminalSession
  update: FieldsOf<AgentUpdate>
}

type Provider = {provider: string}
type LoginTarget = (Provider | {accountId: string} | {candidateId: string}) & {
  provider?: string; accountId?: string; candidateId?: string
}
type Link = {url: string}
type Language = {language?: string}
type CopyText = {text: string}
export interface GatewayInput {id?: string; url: string; key?: string; name?: string; model?: string}
export type NotificationKind = 'completed' | 'failed' | 'approval' | 'question' | 'schedule'

interface DesktopCommands {
  snapshot: {since?: number; sections?: boolean} | undefined
  finishOnboarding: undefined
  detectAgents: undefined
  detect: {provider?: string; source?: string} | undefined
  import: {candidateIds: string[]}
  login: LoginTarget & {requestId?: string; fresh?: boolean; cloud?:import('./provider-accounts.mts').AntigravityAccess}
  cancelLogin: {requestId: string}
  loginLink: {requestId:string; action:'ready'|'open'|'copy'}
  note: {id: string; note: string}
  removeAccount: {id: string; onlyUnbound?: boolean}
  setAgentSettings: SettingsPatch
  agentLaunchAccount: Provider & {systemDefault?:boolean}
  codexReset: {accountId:string; proof?:string} & Language
  providerUsage: import('./provider-usage.mts').UsageInput
  providerUsageList: undefined
  configureProviderAccounts: import('./provider-accounts.mts').ProviderAccountChange
  agentOpenGuide: Provider
  checkAgentVersions: {providers?: string[]; force?: boolean} | undefined
  agentUpdateLog: Provider
  startProfileLogin: TerminalStart & {provider:import('./provider-accounts.mts').ProfileProvider;label:string}
  profileLoginTerminal: InstallationCommand
  agentInstallationTerminal: InstallationCommand
  manageAgentInstallation: Provider & TerminalStart & {action: keyof InstallationReplies}
  openAntigravityInstall: undefined
  installAntigravityCli: undefined
  claudeGatewayTest: GatewayInput
  claudeGatewaySave: GatewayInput & {name: string; model: string}
  claudeGatewayRemove: {id: string}
  pickDirectory: undefined
  profileStats: undefined
  copyProfileSummary: CopyText
  copyMessageText: CopyText
  copyConnectorSecret: CopyText
  setTaskAwake: import('./contracts/power.mts').TaskAwakeSetting
  setNotificationSetting: {type: NotificationKind; enabled: boolean}
  syncNotificationLanguage: Required<Language>
  stageHtmlPreview: {html: string}
  releaseHtmlPreview: Link
  openChatLink: Link
  openExternalLink: Link
  copyWebLink: Link
  'data:storage': Language | undefined
  'data:cancel-storage': Language | undefined
  'data:cancel': Language | undefined
  'data:export': Language | undefined
  'data:restore': Language | undefined
  'data:clear-cache': Language | undefined
}
interface DesktopReplies {
  snapshot: WorkspaceSnapshot | UpdateBatch
  detectAgents: DetectedAgent[]
  detect: AccountCandidate[]
  import: string[]
  login: string
  cancelLogin: boolean
  loginLink: boolean
  agentLaunchAccount: string
  codexReset: import('./contracts/accounts.mts').CodexResetResult
  providerUsage: import('./provider-usage.mts').UsageInfo
  providerUsageList: import('./provider-usage.mts').UsageInfo[]
  configureProviderAccounts: import('./provider-accounts.mts').ProviderAccountSettings
  agentUpdateLog: (FieldsOf<AgentUpdate> & {log: string}) | null
  checkAgentVersions: {[provider: string]: FieldsOf<AgentVersion>}
  manageAgentInstallation: InstallationReplies[keyof InstallationReplies]
  startProfileLogin: TerminalSession & {profileId:string}
  profileLoginTerminal: TerminalOutput | void
  agentInstallationTerminal: TerminalOutput | void
  setAgentSettings: WorkspaceSnapshot['agentSettings']
  installAntigravityCli: boolean
  claudeGatewayRemove: boolean
  claudeGatewayTest: {models: AgentModel[]}
  claudeGatewaySave: {id: string}
  pickDirectory: string | null
  profileStats: ProfileReport
  copyMessageText: boolean
  copyConnectorSecret: boolean
  stageHtmlPreview: string
  'data:storage': StorageUsage
  'data:export': {path: string} | null
  'data:restore': {restarting: boolean} | null
  'data:clear-cache': boolean
}

interface Inputs extends ChatCommands, BotCommands, PanelCommands, DesktopCommands, PluginCommands, ViewInputs {}
interface Replies extends ChatReplies, BotReplies, PanelReplies, DesktopReplies, PluginReplies, ViewReplies {}

export type CommandName = keyof Inputs
export type CommandArgs<K extends CommandName> = Inputs[K]
export type CommandResult<K extends CommandName> = K extends keyof Replies ? Replies[K] : void
export type CommandMap = { [K in CommandName]: {input: Inputs[K]; output: CommandResult<K>} }
export type Payload<K extends CommandName> = [NonNullable<Inputs[K]>] extends [never] ? object : NonNullable<Inputs[K]>
export type CommandCall<K extends CommandName = CommandName> = {
  [M in K]: [method: M, payload: Payload<M>]
}[K]
// A dynamically chosen method must accept the supplied payload for every
// possible method at that call site. Union payloads of a single method stay intact.
type AcceptedInput<K extends CommandName> = (K extends CommandName
  ? (input: Inputs[K]) => void : never) extends (input: infer P) => void ? P : never
export type ArgsFor<K extends CommandName, P = AcceptedInput<K>> = undefined extends P
  ? [payload?: P] : [payload: P]

// Forwarding helpers must preserve the tuple when they pass on a whole request.
export type CommandRequest = {
  [M in CommandName]: [method: M, ...args: ArgsFor<M>]
}[CommandName]

// Commands that multiplex several operations narrow their result at the call site.
export type BotOperation = 'botServices' | 'botComposioEvents' | 'botSetItem'
export type BotOperationResult<C> =
  C extends ['botServices', infer P extends Inputs['botServices'], ...unknown[]] ? ServiceReply<P>
  : C extends ['botComposioEvents', infer P, ...unknown[]] ? P extends {action: 'inspect'} ? SubscriptionView : ComposioState
  : C extends ['botSetItem', infer P extends Inputs['botSetItem'], ...unknown[]] ? SetItemReply<P>
  : never

export interface Invoke {
  <P extends Inputs['readPanel']>(method: 'readPanel', payload: P): Promise<PanelReply<P['kind']>>
  (method: 'snapshot'): Promise<WorkspaceSnapshot>
  <const C extends CommandCall<BotOperation>>(...call: C): Promise<BotOperationResult<C>>
  <P extends Inputs['manageAgentInstallation']>(method: 'manageAgentInstallation', payload: P): Promise<InstallationReplies[P['action']]>
  <P extends InstallationCommand>(method: 'agentInstallationTerminal' | 'profileLoginTerminal', payload: P): Promise<CommandResult<P['operation']>>
  <K extends CommandName>(method: K, ...args: ArgsFor<NoInfer<K>>): Promise<CommandResult<K>>
  (...call: CommandRequest): Promise<CommandResult<CommandName>>
}

export type PreviewLink = Link & {x: number; y: number}
export interface WindowEvents {
  'workspace:openChat': string
  'workspace:editorStatus': EditorStatus
  'workspace:pluginClosed': {key:string; crashed:boolean}
  'workspace:previewLinkMenu': PreviewLink
  'workspace:changed': 'incremental' | undefined
}

// Optional transport metadata, consumed inside preload. The public Invoke
// result and the legacy two-argument IPC call keep their original shapes.
export interface RevisionReply {
  kind: 'revision-v1'
  revision: number
  result: CommandResult<CommandName>
}

// Only the preload may translate a Chromium File into a native path.
export interface WindowRequests {
  'workspace:invoke': Invoke
  'workspace:dropAttachments': (scope: string, paths: string[]) => Promise<CommandResult<'pickAttachments'>>
}

type Subscribe<T> = (listener: (value: T) => void) => () => void
export interface DesktopBridge {
  initialChatId: string | null
  invoke: WindowRequests['workspace:invoke']
  onImportBot: Subscribe<NonNullable<BotTemplate>>
  onEditorStatus: Subscribe<WindowEvents['workspace:editorStatus']>
  onPluginClosed: Subscribe<WindowEvents['workspace:pluginClosed']>
  onOpenChat: Subscribe<WindowEvents['workspace:openChat']>
  onPreviewLinkMenu: Subscribe<WindowEvents['workspace:previewLinkMenu']>
  subscribe: Subscribe<boolean>
  dropAttachments(scope: string, files: File[]): ReturnType<WindowRequests['workspace:dropAttachments']> | null
}

declare global {
  interface Window { boteam: DesktopBridge }
}
