import type { ReplyOf } from './async-types.mts'
import type { ComposerActions, ModelCatalog, Annotation, Attachment, ChatDraft, RunSettings, ScheduleRule } from './renderer-models.mts'
import type { ThreadGoal } from '../desktop/adapters/types.mts'
import type { PeerMemberRef, BotGroupMode } from '../desktop/bot-types.mts'

export interface ChatRef { chatId: string }
export interface ActorScope {
  chatId?: string | null
  draft?: ChatDraft
  botId?: string | null
  settings?: RunSettings
  catalogProject?: {projectId: string; folder?: string}
  catalogBotHome?: boolean
}
export interface NativeAction {
  extensionIds: string[]
  labels?: string[]
}
export interface MessageInput {
  text?: string
  recipients?: string[]
  mentionedBotIds?: string[]
  annotations?: Annotation[]
  attachmentIds?: string[]
  nativeActions?: Record<string, NativeAction>
  expectedProjectCwd?: string | null
  replyToMessageId?: null
  slash?: {botId: string; name: string; arguments: string}
}
// Internal delegation receipts can quote a published result. Window commands cannot.
export type Submission = Omit<MessageInput, 'replyToMessageId'> & ChatRef & {replyToMessageId?: string | null}
export interface DraftSubmission extends MessageInput {
  draft: ChatDraft
  goalObjective?: string
  settings?: Record<string, RunSettings>
  pausedGoals?: Record<string, string>
  chatId?: never
}
export type SentMessage = ChatRef & { messageId: string }
export type ChatCreation = Pick<ChatDraft, 'kind' | 'members' | 'name' | 'provider' | 'accountId' |
  'terminal' | 'projectId' | 'folder' | 'sideBotId'>
type AgentChatInput = Pick<ChatDraft, 'projectId' | 'folder'> & {
  provider: string
  members?: []
  terminal?: false
}
type CreateChat = (AgentChatInput & {kind: 'agent'}) | (ChatCreation & {kind: 'direct' | 'group'})
type UsageLimitInput = {taskId: string; endedAt?: number}
export interface EditMessage extends SentMessage {
  text: string
  expectedCreatedAt: string
  expectedLastMessageId: string
  expectedLastCreatedAt: string
}
export interface ThreadGoalInput extends ChatRef {
  action: 'get' | 'set' | 'clear'
  botId: string
  objective?: string
  status?: string
  replyToMessageId?: null
}
export interface FileInput {
  name: string
  bytes?: Uint8Array | ArrayBuffer
  text?: string
}
export type ScheduleInput = {
  id?: string
  revision?: number
  name: string
  prompt: string
  botId: string
  projectId?: string | null
  rule: ScheduleRule
}
type ScheduleRef = {id: string; revision?: number}
type AttachmentRef = {scope: string; id: string}
type FileGroup = { scope: string }
type Fork = ChatRef & {botId?: string; throughMessageId?: string}
type ProjectRef = {projectId: string}
type ProjectInput = {name: string; folders: string[]}
type NewProject = {folders: string[]; name?: string}
type ProjectPatch = NewProject | {name: string; folders?: string[]}
type ChatTarget = ChatRef & {botId?: string | null}

export type PermissionTarget =
  | {projectId: string; provider: string; botId?: never}
  | {botId: string; projectId?: never; provider?: never}

export interface ChatCommands {
  send: MessageInput & ChatRef
  sendDraft: DraftSubmission
  editMessage: EditMessage
  approve: {taskId: string; approvalId: string; allow: boolean}
  answerQuestions: {taskId: string; requestId: string; answers: Record<string, string>}
  cancel: {taskId: string}
  cancelUsageLimitContinue: UsageLimitInput
  continueUsageLimit: UsageLimitInput
  chatFollowupSuggestion: ChatRef & {anchorMessageId: string}
  forkChat: Fork
  forkChatInWorktree: Fork
  createChat: CreateChat
  createAgentChat: AgentChatInput
  editGroup: {id: string; name?: string; members: string[]; remoteBots?: PeerMemberRef[]; replyMode?: BotGroupMode}
  setViewedChat: {chatId: string | null}
  createChatSection: {projectId?: string; chatId?: string; name: string}
  renameChat: ChatRef & {name: string}
  setChatPinned: ChatRef & {pinned: boolean}
  setChatUnread: ChatRef & {unread: boolean}
  setChatArchived: ChatRef & {archived: boolean}
  moveChatToSection: ChatRef & {sectionId: string | null}
  deleteChat: ChatRef
  chatDirectories: ChatRef
  suggestChatTitle: ChatRef
  chatOpenTargets: undefined
  openChatWindow: ChatRef
  openChatDirectory: ChatTarget & {target: string}
  showChatDirectory: ChatTarget
  copyChat: ChatTarget & {format: 'id' | 'link' | 'text' | 'cwd' | 'name'}
  shareChat: ChatRef & {x?: number; y?: number}
  createBotTerminal: ChatRef
  createLocalAgentTerminal: {provider: string; projectId?: string | null}
  createProject: NewProject & {initialChat?: Omit<ChatCommands["setInitialChatProject"], "projectId">}
  updateProject: ProjectRef & ProjectPatch & {expected?: ProjectInput}
  removeProject: ProjectRef
  setProjectPinned: ProjectRef & {pinned: boolean}
  archiveProjectChats: ProjectRef & {expectedChatIds?: string[]}
  moveProjectToSection: ProjectRef & {sectionId: string | null}
  moveChatToProject: ChatRef & {projectId: string | null}
  setInitialChatProject: ChatRef & {projectId: string | null; folder?: string; expectedProjectId?: string | null; expectedProjectCwd?: string | null}
  openProjectFolder: ProjectRef & {folder: string}
  revealProjectFolder: ProjectRef
  projectDirectories: ProjectRef
  projectWorktrees: ProjectRef
  botOptions: {accountId: string; refresh?: boolean}
  composerActions: ActorScope & {refresh?: boolean}
  slashInfo: ActorScope & {name: string}
  threadGoal: ThreadGoalInput
  setComposerSettings: ChatRef & RunSettings & {botId: string}
  setDefaultPermission: PermissionTarget & {permission: string | null; expected: string | null}
  refreshQuota: ActorScope & {draftModel?: string | null}
  settingsAccountQuota: {accountId: string; force?: boolean; modelFamily?: string; model?: string}
  agentTranscript: ChatRef & {botId: string; agentId: string}
  refreshSubagents: ChatRef
  pickAttachments: FileGroup
  addAttachments: FileGroup & {files: FileInput[]}
  stageAnnotationImage: FileGroup & {dataUrl: string}
  discardAnnotationImage: AttachmentRef
  getAnnotationImageThumbnail: AttachmentRef
  removeAttachment: AttachmentRef
  attachmentThumbnail: AttachmentRef
  listAttachments: FileGroup
  attachmentPreview: ChatRef & {attachmentId: string; path?: string}
  'schedule:save': ScheduleInput
  'schedule:run': ScheduleRef
  'schedule:toggle': ScheduleRef & {enabled: boolean}
  'schedule:delete': ScheduleRef
}

export interface ChatReplies {
  shareChat: 'menu' | 'cancelled' | 'saved'
  send: string
  sendDraft: SentMessage
  editMessage: string
  chatFollowupSuggestion: ReplyOf<import('../desktop/chat-followup-suggestions.mts').ChatFollowupSuggestions['request']>
  forkChat: string
  forkChatInWorktree: string
  createChat: string
  createAgentChat: string
  createChatSection: string
  chatDirectories: {botId:string | null; names:string[]; directory:string}[]
  suggestChatTitle: ReplyOf<typeof import('../desktop/chat-titles.mts').suggestChatTitle>
  chatOpenTargets: ReplyOf<typeof import('../desktop/chat-open-targets.mts').chatOpenTargets>
  createBotTerminal: string
  createLocalAgentTerminal: string
  createProject: string
  projectDirectories: ReplyOf<typeof import('../desktop/projects.mts').projectDirectories>
  projectWorktrees: ReplyOf<typeof import('../desktop/projects.mts').projectWorktrees>
  botOptions: ModelCatalog
  setComposerSettings: RunSettings
  composerActions: ComposerActions
  slashInfo: {title: string; lines: string[]}
  threadGoal: {threadId: string | null; goal: Partial<ThreadGoal> | null; queued?: boolean; messageId?: string}
  agentTranscript: ReplyOf<typeof import('../desktop/subagents.mts').agentEntries>
  pickAttachments: Attachment[]
  addAttachments: Attachment[]
  stageAnnotationImage: {id: string}
  getAnnotationImageThumbnail: string | null
  attachmentThumbnail: string | null
  listAttachments: Attachment[]
  attachmentPreview: import('./panel-commands.mts').AttachmentPreview
  'schedule:save': string
  'schedule:run': string | undefined
  setInitialChatProject: {projectId: string | null; cwd: string | null}
  archiveProjectChats: number
  moveProjectToSection: string | null
  refreshQuota: ReplyOf<import('../desktop/composer.mts').ComposerSettings['refresh']>
  settingsAccountQuota: ReplyOf<import('../desktop/composer.mts').ComposerSettings['accountQuota']>
}
