import type { Awaitable } from '../shared/async-types.mts'
import type { ServiceOptions } from './bot-service-types.mts'
import type { BrowserWindow, SafeStorage } from 'electron'
import type { ReplyDelta } from '../shared/workspace-updates.mts'
import type { WorkspaceSection } from '../shared/workspace-sections.mts'
import type { CommandName, CommandResult, NotificationKind, Payload } from '../shared/ipc.mts'
import type { BotTemplate } from '../shared/bot-commands.mts'
import type { Approval, ChatDraft, DispatchFileRequest, QuestionRequest, TaskRunSettings } from '../shared/renderer-models.mts'
import type { AgentAdapters, AgentAnswers, AgentAttachment, AgentAccount, ReviewDelegation } from './adapters/types.mts'
import type { ChannelOptions } from './channels/types.mts'
import type { BotRow, StoredAccount } from './rows.mts'
import type { PanelTerminals } from './panel-terminals.mts'
import type { DispatchIntent } from '../shared/bot-dispatch-intent.mts'
import type { ItemSubmission } from '../shared/bot-item-questions.mts'
import type { Submission } from '../shared/chat-commands.mts'

export type Thumbnailer = (path: string, maxDimension?: number) => Promise<string | null>
export interface DesktopNotification {
  type: NotificationKind
  name: string
  chatId?: string | null
  status: Exclude<NotificationKind, 'schedule'>
  language?: string | null
}
export interface PowerHost {
  monitor(change: () => void): () => void
  isOnBatteryPower(): boolean
  start(type: 'prevent-app-suspension'): number
  stop(id: number): boolean
  isStarted(id: number): boolean
}

export interface WorkspaceOptions extends ServiceOptions {
  root: string
  adapters: AgentAdapters
  power?: PowerHost
  pluginSafeMode?: boolean
  codexExecutable?: string | null
  discoverCodex?: (signal: AbortSignal) => Promise<string | null>
  locate: typeof import('./native.mts').locate
  discoverySources?: typeof import('./native.mts').discoverySources
  safeStorage?: SafeStorage
  channelConnectors?: ChannelOptions['connectors']
  gatewayFetch?: typeof fetch
  usageFetch?: typeof fetch
  openUrl: (url: string) => Promise<void>
  notify?: (change?: ReplyDelta) => void
  notifyChats?: (chatIds: string[]) => void
  notifySection?: (section: WorkspaceSection) => void
  showNotification?: ((notice: DesktopNotification) => void) | null
  isChatVisible?: (chatId: string) => boolean
  closeWindowChatTerminals?: (id: string, options?: { retainedOnly?: boolean }) => void
  hasWindowChatTerminal?: (id: string) => boolean
  pickDirectory: (window?: BrowserWindow) => Promise<string | null>
  pickFiles: (window?: BrowserWindow) => Promise<string[]>
  openProjectDirectory: (directory: string) => Promise<void>
  revealProjectDirectory: (directory: string) => void
  makeThumbnail?: Thumbnailer
  openAntigravityInstall: () => Promise<void>
  installAntigravityCli: (signal: AbortSignal) => Promise<boolean>
}
// Tests and service processes can use the database without an Electron host.
export type WorkspaceInit = Pick<WorkspaceOptions, 'root' | 'adapters'> & Partial<WorkspaceOptions>

export interface WindowContext {
  window: BrowserWindow
  initialChatId: string | null
  terminals: PanelTerminals
  viewedChatId?: string | null
  documentRevision?: number
  storageRead?: AbortController | null
  botImport: BotTemplate | null
}
export type WindowHandlers<Names extends CommandName> = {
  [K in Names]: (context: WindowContext, payload: Payload<K>) => Awaitable<CommandResult<K>>
}

export type { ModelEntry, ActionEntry } from './native-catalogs.mts'
export interface ThreadEdit {
  chatId: string
  botId: string
  accountId: string | null
  terminalChatId?: string
}
export type PendingApproval =
  | (QuestionRequest & {resolve(answer: AgentAnswers | false): void})
  | (DispatchFileRequest & {resolve(ids: string[] | false): void})
  | (Exclude<Approval, QuestionRequest | DispatchFileRequest> & {resolve(allow: boolean): void})
export interface RunningTurn {
  steer?: {key:string; busy:boolean; task:QueuedTurn; send(text:string):Promise<void>}
  controller: AbortController
  chatId: string
  botId: string
  accountId: string
  approval: PendingApproval | null
  verified: boolean
  deliveryNotice?: string
  skipAccountSwitch?: boolean
  nativeActive?: boolean
  cwd?: string
  threadId?: string | null
}
// A normal chat uses an agent identity. A Bot member also has a persisted row.
export type Actor = BotRow | {
  id: string; ordinary: true; provider: string; name: string; accountId: string | null
  cwd: string; model: string; effort: string; archived: false
}
export type TurnSettings = TaskRunSettings & {model: string; effort: string; permission: string}
export type DispatchActor = Pick<Actor,'id' | 'name' | 'ordinary'>
export type DispatchSettings = Pick<TurnSettings,'permission' | 'planMode'>
export interface DelegationScope extends DispatchSettings {
  filePicker?: {
    directory: string
    itemId?: string
    choose(request: Omit<DispatchFileRequest,'id'|'kind'>): Promise<string[] | false>
  }
  /** Persist the authenticated orchestration message and its receipt with the child. */
  bindRequest?: (childId: string, delegationId: string) => void
  id: string
  chatId: string
  bot: DispatchActor
  account: AgentAccount
  cwd: string
  signal: AbortSignal
  requireAllTargets?: boolean
  requiredProvider?: string
  baseCommit?: string | null
  leaseRoot?: string | null
}
export type DelegationTools = ReviewDelegation & Required<Pick<ReviewDelegation, 'members' | 'request'>>
export type ResumeClaim = { auto: boolean; endedAt: number; threadId: string; cwd: string; chain: number; switched?: boolean }
export interface ExternalOrigin {
  senderName?: string
  permission?: string | null
  checkAccess(): void
  checkPermission(): unknown
  validatePermission?: () => Promise<unknown>
  onEnqueued(messageId: string): void
}
export interface SlashInput {
  action: string
  args: string
  name: string
}
export interface QueuedTurn {
  scheduledGroup?: boolean
  // Only local owner messages can be controlled. Never reconstruct this capability from SQLite.
  interactive?: {settings:TurnSettings; cwd:string|null; editable:boolean; attachmentContext?:string}
  managed?: 'work'|'resume'|'answer'|'progress'|'summary'
  requiresPlugin?: boolean
  id: string
  chatId: string
  messageId: string
  replyId: string
  bot: Actor
  account: StoredAccount
  prompt: string
  titleDescription?: string | null | false
  sharedDirect?: boolean
  channelInvitation?: boolean
  groupCutoff?: number | null
  guest?: boolean
  dispatchIntent?: DispatchIntent | null
  publishReview?: boolean
  permission: string
  planMode?: boolean
  extensionIds?: string[]
  goalObjective?: string
  slashCommand?: string
  attachments: AgentAttachment[]
  origin?: ExternalOrigin
  quotaResume?: ResumeClaim
  triedAccounts?: string[]
}
// The same stored task can have multiple quota attempts. Native callbacks
// may only mutate the attempt that created them.
export interface TurnAttempt {
  task: QueuedTurn
  state: RunningTurn
  started: number
  isActive(): boolean
}
export interface EnqueueOptions {
  scheduledRun?: string
  pluginPage?: Partial<WindowContext>
  before?: () => void
  goalObjective?: string
  slash?: SlashInput
  first?: { scope: string; draft: ChatDraft; digest?: string; apply(): void }
  origin?: ExternalOrigin
  delivery?: {
    sender?: {id: string; name: string} | null
    systemSender?: string
    settings?: TurnSettings
    after?: Promise<unknown>
    independentLane?: boolean
    permission?: string
    bind: (queued: {id: string; replyId: string; messageId: string}) => void
  }
  itemComment?: { id: string; botId: string }
  itemVersion?: number
  itemSubmission?: ItemSubmission
  itemAskId?: string
  itemPlain?: boolean
  sideChat?: {requestId: string; context: string; parentId: string}
  edit?: {messageId: string; createdAt: string; imageIds: string[]; annotationSuffix: string}
}
export interface EnqueuedMessage { submission: Submission; options?: EnqueueOptions }
