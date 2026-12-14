import type { Composio } from './bot-service-composio.mts'
import type { BotOwnTools } from './bot-own-tools.mts'
import type { Database } from './database.mts'
import type { SecretStorage } from './workspace-resources.mts'
import type { OpenServiceUrl, ServiceRequest } from './bot-service-types.mts'

// Services share the host's storage and cancellation lifetime. Connectors
// that also deliver messages declare those operations in their own context.
export interface ComposioAccess {
  api(signal: AbortSignal): {api: Composio; revision: string}
}

export interface ToolConfigAccess {
  config(id: string): ReturnType<BotOwnTools['read']>
}

export interface ServiceAccess {
  readonly db: Database
  readonly secrets: SecretStorage
  readonly open: OpenServiceUrl
  readonly send?: ServiceRequest
  readonly controller: Pick<AbortController, 'signal'>
  checkBot(id: string): void
}
