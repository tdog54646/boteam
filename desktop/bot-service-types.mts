import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js'
import type { Awaitable } from './adapters/types.mts'
import type { ToolBinding, NativeProvider } from '../shared/contracts/services.mts'

export type {
  ToolState, ToolBinding, ServiceStatus, ConnectionResult, GoogleChoice, GoogleSetupStep,
  ServiceCardAnswer, NewTool, ToolLoginAction, ServiceAction, ServiceReplies, ServiceReply,
  NativeProvider, NativeEventOperation, NativeAction, NativePeopleOperation, NativePeopleAction,
  ManagedSlackAction, ManagedSlackTeam, ManagedSlackStatus, SlackInstallLink,
  SlackPostingIdentity, WebhookAction,
} from '../shared/contracts/services.mts'

export type ServiceRequest = FetchLike

export type OpenServiceUrl = (url: string) => Awaitable<void>

export interface ServiceOptions {
  openServiceUrl?: OpenServiceUrl
  serviceRequest?: ServiceRequest
}

// Profile maintenance consumes a bounded report. It has no access to
// connector registrations, OAuth state or delivery methods.
export interface PatrolSource {
  readPatrol(id: string, options: {signal: AbortSignal}): Promise<{
    observations: {source: string; title: string; text: string; url?: string}[]
    failures: {source: string; message: string}[]
  }>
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
