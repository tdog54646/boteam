import type { SlackInstallState } from '../services/slack-host.mts'
import type { NamedEntity } from '../shared/renderer-models.mts'
import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js'
import type { Awaitable } from './adapters/types.mts'

export type ServiceRequest = FetchLike
export type OpenServiceUrl = (url: string) => Awaitable<void>
export interface ServiceOptions {
  openServiceUrl?: OpenServiceUrl
  serviceRequest?: ServiceRequest
}

export interface LoginPage { page: string, finish: (address: unknown) => void }
export interface LoginHost {
  open: OpenServiceUrl
  send?: ServiceRequest
  onAnswered?: () => void
  onAwaiting?: (page: LoginPage) => void
}

export interface RelayRequest extends RequestInit {
  headers: Record<string, string>
  signal: AbortSignal
}
export type ToolState = 'connected' | 'disconnected' | 'key-required' | 'headers' | 'public' | 'expired'
export interface ToolBinding {
  name: string
  url: string
  state: ToolState
}
export interface OAuthTool extends ToolBinding {
  botId: string
  grant: string
  secret: Uint8Array | null
}
export interface ProtectedTool extends Omit<OAuthTool, 'secret'> { kind?: never }
export interface ComposioSession { id: string, url: string }
export interface ComposioRelay extends ComposioSession {
  kind: 'composio'
  name: string
  botId: string
  revision: string
}
export type NativeProvider = 'github' | 'linear'
export interface NativeRelay {
  kind: 'nativeConnector'
  botId: string
  provider: NativeProvider
  account: string
  revision: string
  name: string
  url: string
}
export type ServiceRelay = ProtectedTool | ComposioRelay | NativeRelay
export interface ComposioWait {
  app: string
  accountId: string
  startedAt: number
  link: Uint8Array | null
}
export interface ServiceStatus {
  tools: ToolBinding[]
  hasKey: boolean
  hasSession: boolean
  pending: string | null
  waits: Pick<ComposioWait, 'app' | 'accountId'>[]
}
export type ConnectionResult =
  | { pending: string, accountId: string, ready?: never, setup?: never }
  | { ready: true, setup?: never, pending?: never, accountId?: never }
  | { setup: true, ready?: never, pending?: never, accountId?: never }

export type GoogleChoice = 'gmail' | 'calendar' | 'files'
export type GoogleSetupStep = 'signIn' | 'project' | 'apis' | 'branding' | 'audience' | 'client'
export interface ServiceCardAnswer {
  id: string
  cardId: string
  reply: 'key' | 'check' | 'decline' | 'connect'
  key?: string
}
export type ManagedSlackAction = { id: string } & (
  | { operation: 'status' | 'disconnect' | 'socketAppPage' | 'tokenPage' }
  | { operation: 'configure', origin: string, token: string }
  | { operation: 'mirror', chatId: string, enabled: boolean }
  | { operation: 'openThread', chatId: string }
  | { operation: 'grant', refreshToken: string }
  | { operation: 'redeem', code: string, open?: boolean }
  | { operation: 'members', teamId: string, cursor?: string }
  | { operation: 'setMember', teamId: string, userId: string, enabled: boolean }
  | { operation: 'handoff' | 'cancelHandoff' | 'forget' | 'remove' | 'openApp', teamId: string }
  | { operation: 'install', teamId: string, open?: boolean, confirmRecreate?: boolean }
  | { operation: 'postAs', teamId: string, open?: boolean, cancel?: boolean, postAs?: 'person' | 'computer', setupState?: string }
)
export type WebhookAction = { id: string } & (
  | { operation: 'list' }
  | { operation: 'url' | 'rotate' | 'remove' | 'sample', hookId: string }
  | { operation: 'toggle', hookId: string, enabled: boolean }
  | { operation: 'secret', hookId: string, adapter: string, generate?: boolean, secret?: string, expectedGeneration?: number }
)
export type NativeEventOperation =
  | 'eventStatus' | 'eventSettingsPage' | 'configureEvents' | 'enableEvents'
  | 'disableEvents' | 'syncEventLabel' | 'toggleEventReplies'
export interface NativeAction {
  id: string
  provider: NativeProvider
  operation: 'status' | 'connect' | 'cancel' | 'reopen' | 'disconnect' | 'register'
    | 'login' | 'install' | 'manageInstall' | 'check' | NativeEventOperation
  accountId?: string
  installationId?: string
  organization?: string
  secret?: string
  labelId?: string
  enabled?: boolean
}
export type NativePeopleOperation =
  | {operation: 'list'; query?: never; userId?: never}
  | {operation: 'remove'; userId: string; query?: never}
  | {operation: 'search'; query: string; userId?: never}
  | {operation: 'add'; query: string; userId?: string}

export type NativePeopleAction = NativePeopleOperation & {
  id: string
  provider: NativeProvider
  accountId: string
  installationId?: string
}
export interface NewTool { name: string, url: string, headers?: Record<string, string> }
export type ToolLoginAction = 'toolLoginStatus' | 'waitToolLogin' | 'toolLoginPage' | 'finishToolLogin'
export type ServiceAction = { id: string } & (
  | ({ action: 'slackManaged' } & ManagedSlackAction)
  | ({ action: 'webhooks' } & WebhookAction)
  | ({ action: 'nativePeople' } & NativePeopleAction)
  | ({ action: 'nativeConnector' } & NativeAction)
  | { action: 'nativeStatus' | 'googleStatus' | 'googleCancel' | 'googleReopen' | 'status'
      | 'shareChoices' | 'sharedSetup' | 'removeSession' | 'accounts' }
  | { action: 'googleClientPage', step?: GoogleSetupStep, choices?: GoogleChoice[] }
  | { action: 'googleClient', clientFile: string }
  | { action: 'googleLogin', choices: GoogleChoice[], email?: string }
  | { action: 'googleBind', email: string, enabled: boolean }
  | { action: 'googleLogout', email: string }
  | { action: 'installShared' | 'dismissShared', setupId: string, headers?: Record<string, string> }
  | ({ action: 'addTool' } & NewTool)
  | { action: 'toolKey', name: string, key?: string, headers?: Record<string, string> }
  | { action: 'login' | 'cancel' | 'logout', name: string }
  | { action: ToolLoginAction, name: string, address?: string }
  | { action: 'projectKey', key: string }
  | { action: 'apps', search?: string, cursor?: string | null }
  | { action: 'connect', slug: string }
  | { action: 'reopenConnect' | 'cancelConnect' | 'disconnect', accountId: string }
)

interface GoogleFileWrite {
  method: string
  url: string | URL
  json?: unknown
  raw?: { contentType: string, body: BodyInit }
}
export interface GoogleFileApi {
  email: string
  get<T>(service: string, url: string | URL, read: (raw: unknown) => T): Promise<T>
  find<T>(service: string, url: string | URL, read: (raw: unknown) => T): Promise<T | null>
  send<T>(service: string, request: GoogleFileWrite, read: (raw: unknown) => T): Promise<T>
}
export type RunGoogleFileTool = (
  email: string, scopes: string[], operation: (api: GoogleFileApi) => Promise<unknown>
) => Promise<unknown>

export type { SlackPostingIdentity } from '../services/slack-host.mts'
export interface ManagedSlackTeam extends Omit<SlackInstallState, 'poster'> {
  teamName: string
  installerName: string
  posterName: string
  computerName: string
  oauthFailure: string
  people?: NamedEntity[]
}
export interface ManagedSlackStatus {
  configured: boolean
  origin?: string
  teams: ManagedSlackTeam[]
  grants: { teamId: string, teamName: string }[]
}
export interface SlackInstallLink {
  authorizeUrl: string
  expiresAt: number
  setupState: string | null
}
interface ManagedSlackReplies {
  status: ManagedSlackStatus
  configure: ManagedSlackStatus
  disconnect: ManagedSlackStatus
  setMember: ManagedSlackStatus
  cancelHandoff: ManagedSlackStatus
  forget: ManagedSlackStatus
  remove: ManagedSlackStatus
  socketAppPage: void
  tokenPage: void
  mirror: void
  openThread: void
  openApp: void
  grant: { teamId: string }
  redeem: { teamId: string, authorizeUrl: string, expiresAt: number }
  members: { people: NamedEntity[], next: string }
  handoff: { code: string, expiresAt: number }
  install: SlackInstallLink
  postAs: SlackInstallLink | ManagedSlackStatus
}
type HookList = ReturnType<import('./bot-webhooks.mts').BotWebhooks['list']>
interface WebhookReplies {
  list: HookList
  rotate: HookList
  remove: HookList
  sample: HookList
  toggle: HookList
  url: { url: string, port: number }
  secret: { secret: string, saved?: never } | { saved: true, secret?: never }
}
type Services = import('./bot-services.mts').BotServices
type Composio = import('./bot-service-composio.mts').Composio
type NativeConnector = import('./bot-native-connectors.mts').BotNativeConnectors
type NativeView = import('./bot-native-connectors.mts').NativeView
type NativeEventView = Awaited<ReturnType<import('./bot-provider-events.mts').ProviderEvents['action']>>

// Each IPC action resolves to its own result. Multi-operation connectors key
// the second level by operation so callers never guess which view came back.
export interface ServiceReplies {
  slackManaged: ManagedSlackReplies
  webhooks: WebhookReplies
  nativePeople: { list: NamedEntity[], remove: NamedEntity[], add: NamedEntity[], search: NamedEntity }
  nativeStatus: ReturnType<NativeConnector['status']>
  nativeConnector: { [K in NativeAction['operation']]: K extends NativeEventOperation ? NativeEventView : NativeView }
  googleClientPage: void
  googleStatus: ReturnType<import('./bot-google.mts').BotGoogle['status']>
  googleClient: void
  googleLogin: void
  googleReopen: void
  googleCancel: void
  googleBind: void
  googleLogout: void
  status: ServiceStatus
  shareChoices: ReturnType<typeof import('./bot-shared-services.mts').selectShareServices>
  sharedSetup: ReturnType<typeof import('./bot-shared-services.mts').sharedSetup>
  installShared: void
  dismissShared: void
  addTool: Awaited<ReturnType<Services['addTool']>>
  toolKey: ServiceStatus
  login: ServiceStatus
  toolLoginStatus: { active: boolean, awaiting: boolean }
  waitToolLogin: ServiceStatus
  toolLoginPage: string
  finishToolLogin: ServiceStatus
  cancel: void
  logout: ServiceStatus
  projectKey: ServiceStatus
  removeSession: ServiceStatus
  apps: Awaited<ReturnType<Composio['catalog']>>
  accounts: Awaited<ReturnType<Composio['accounts']>>
  connect: ConnectionResult
  reopenConnect: void
  cancelConnect: void
  disconnect: void
}
export type ServiceReply<P extends ServiceAction> =
  P extends { operation: infer K } ? ServiceReplies[P['action']][K & keyof ServiceReplies[P['action']]] : ServiceReplies[P['action']]
