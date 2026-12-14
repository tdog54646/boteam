import type { MessageQueue, WorkspaceResources } from './workspace-resources.mts'
import type { ServiceAccess } from './bot-service-access.mts'
import type { BotNativePeople } from './bot-native-people.mts'
import type { BotNativeConnectors } from './bot-native-connectors.mts'
import type { NativeProvider } from './bot-service-types.mts'
import type { NativeGrant } from './bot-native-connectors.mts'

export type WebhookContext = Pick<WorkspaceResources, 'closed' | 'notify'> & Pick<MessageQueue, 'enqueueMessage'> & {
  botProfiles: {insertSideChat(chatId: string, botId: string): void}
}
export interface EventReceipt { prompt: string; payload: string; allowed: number }
export interface ProviderHost extends ServiceAccess {
  workspace: WebhookContext
  nativeConnectors: Pick<BotNativeConnectors,'registration'|'token'>
  nativePeople: Pick<BotNativePeople,'allows'|'grant'>
}

export interface ProviderHook {
  id: string
  botId: string
  provider: NativeProvider
  account: string
  secret: Uint8Array | null
  enabled: number
  generation: number
  organization: string
  labelId: string
}
export type ProviderGrant = Pick<NativeGrant, 'account' | 'revision' | 'installations'>

// A delivery may outlive the hook or grant that originally admitted it.
export interface ProviderReceipt {
  botId: string | null
  provider: NativeProvider | null
  enabled: number | null
  currentGeneration: number | null
  state: string | null
  installations: string | null
  archived: number | null
  paused: number
  generation: number
  installation: string
  account: string
  actor: string
  payload: string
}

interface GitHubIssue {
  number: number
  title?: string
  body?: string
  html_url?: string
  node_id?: string
}
interface GitHubEvent {
  action: string
  installation?: { id: number, app_id: number, account?: { id: number } }
  repository?: { id: number, full_name?: string }
  sender?: { id: number, type: string }
  issue?: GitHubIssue
  pull_request?: GitHubIssue
  comment?: { id: number, in_reply_to_id?: number, body?: string, html_url?: string, user?: { id: number } }
  changes?: { body?: unknown }
  assignee?: { id: number }
}
interface LinearEvent {
  type: string
  action: string
  actor?: { id: string, type: string }
  organizationId?: string
  webhookTimestamp?: number
  url?: string
  updatedFrom?: { labelIds?: string[] }
  data?: {
    id: string
    title?: string
    body?: string
    identifier?: string
    description?: string
    issueId?: string
    parentId?: string
    issue?: { title?: string }
    assigneeId?: string
    labelIds?: string[]
    labels?: { id: string, name: string }[]
  }
}
export type ProviderPayload = Partial<GitHubEvent & LinearEvent>
export type ReplyTarget =
  | { issueId: string, parentId?: string }
  | { subjectId: string }
  | { reviewPath: string }
export interface ProviderEvent {
  thread: string
  title: string
  body: string
  url: string
  reason: 'mention' | 'assigned' | 'label'
  target?: ReplyTarget
}
export interface DeliveryContext {
  delivery: string
  digest: string
  installation: string
  actor: string
  org?: string
}
