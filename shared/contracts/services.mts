import type { NamedEntity } from './common.mts'
import type { OwnServer } from './bot-resources.mts'
import type { ShareServices, SharedSetup } from './sharing.mts'
import type { AppCatalog, ComposioAccount } from './composio.mts'
import type { ManagedSlackAction, ManagedSlackReplies } from './managed-slack.mts'
import type { WebhookAction, WebhookReplies } from './webhooks.mts'
import type {
  NativeProvider, NativeAction, NativePeopleAction, NativeEventOperation, NativeAccount,
  NativeView, NativeEventView,
} from './native-connectors.mts'

export type {
  ManagedSlackAction, ManagedSlackTeam, ManagedSlackStatus, SlackInstallLink,
  SlackPostingIdentity,
} from './managed-slack.mts'
export type { WebhookAction } from './webhooks.mts'
export type { NativeProvider, NativeEventOperation, NativeAction, NativePeopleOperation, NativePeopleAction } from './native-connectors.mts'

export type ToolState = 'connected' | 'disconnected' | 'key-required' | 'headers' | 'public' | 'expired'

export interface ToolBinding {
  name: string
  url: string
  state: ToolState
}

export interface ServiceStatus {
  tools: ToolBinding[]
  hasKey: boolean
  hasSession: boolean
  pending: string | null
  waits: { app: string, accountId: string }[]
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

export type GoogleStatus = {
  canReopen: boolean
  project: string
  accounts: { email: string, state: string, choices: GoogleChoice[], selected: boolean, filesAccess?: string }[]
  pendingChoices?: GoogleChoice[]
  pending: boolean
}

// Each IPC action resolves to its own result. Multi-operation connectors key
// the second level by operation so callers never guess which view came back.
export interface ServiceReplies {
  slackManaged: ManagedSlackReplies
  webhooks: WebhookReplies
  nativePeople: { list: NamedEntity[], remove: NamedEntity[], add: NamedEntity[], search: NamedEntity }
  nativeStatus: Record<NativeProvider, NativeAccount[]>
  nativeConnector: { [K in NativeAction['operation']]: K extends NativeEventOperation ? NativeEventView : NativeView }
  googleClientPage: void
  googleStatus: GoogleStatus
  googleClient: void
  googleLogin: void
  googleReopen: void
  googleCancel: void
  googleBind: void
  googleLogout: void
  status: ServiceStatus
  shareChoices: ShareServices
  sharedSetup: SharedSetup[]
  installShared: void
  dismissShared: void
  addTool: Extract<OwnServer, {url: string}> & {auth: string}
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
  apps: AppCatalog
  accounts: ComposioAccount[]
  connect: ConnectionResult
  reopenConnect: void
  cancelConnect: void
  disconnect: void
}

export type ServiceReply<P extends ServiceAction> =
  P extends { operation: infer K } ? ServiceReplies[P['action']][K & keyof ServiceReplies[P['action']]] : ServiceReplies[P['action']]
