import type { PluginTurnSelection } from './contracts/plugins.mts'
import type { ScheduleInput } from './contracts/schedules.mts'
import type { ComposerActions, ModelCatalog, Annotation, Attachment, ChatDraft, RunSettings, Quota, SubagentEntry } from './renderer-models.mts'
import type { ThreadGoal } from './contracts/agents.mts'
import type { PeerMemberRef, BotGroupMode } from './contracts/bot-profile.mts'
import type { ChatRef, SentMessage } from './contracts/common.mts'
export type { ChatRef, SentMessage, ScheduleInput }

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
  // The manager composer sends picker choices above and the full first-turn preview here.
  expectedGroupRecipients?: string[]
  mentionedBotIds?: string[]
  annotations?: Annotation[]
  attachmentIds?: string[]
  nativeActions?: Record<string, NativeAction>
  expectedProjectCwd?: string | null
  replyToMessageId?: null
  slash?: {botId: string; name: string; arguments: string}
}
// Internal delegation receipts can quote a published result. Window commands cannot.
type ChatSubmission = MessageInput & ChatRef & {pluginSelections?:PluginTurnSelection[]}
export type Submission = Omit<ChatSubmission, 'replyToMessageId'> & {replyToMessageId?: string | null}
export interface DraftSubmission extends MessageInput {
  draft: ChatDraft
  goalObjective?: string
  settings?: Record<string, RunSettings>
  pausedGoals?: Record<string, string>
  chatId?: never
}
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
export const maxDispatchBytes = 64 * 1024 * 1024

export interface FileInput {
  name: string
  bytes?: Uint8Array | ArrayBuffer
  text?: string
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

type TurnControl = ChatRef & {taskId:string; key:string}

export interface ChatCommands {
  controlQueue: TurnControl & ({action:'edit'; text:string} | {action:'withdraw' | 'resume'})
  steerTurn: TurnControl & {text:string}
  send: ChatSubmission
  sendDraft: DraftSubmission
  editMessage: EditMessage
  approve: {taskId: string; approvalId: string; allow: boolean}
  chooseDispatchFiles: {taskId: string; requestId: string; attachmentIds: string[]}
  answerQuestions: {taskId: string; requestId: string; answers: Record<string, string>}
  cancel: {taskId: string}
  cancelUsageLimitContinue: UsageLimitInput
  continueUsageLimit: UsageLimitInput & {switchTo?: string; enableAuto?: boolean}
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
  chatFollowupSuggestion: {text: string; recipientBotId?: string} | null
  forkChat: string
  forkChatInWorktree: string
  createChat: string
  createAgentChat: string
  createChatSection: string
  chatDirectories: {botId:string | null; names:string[]; directory:string}[]
  suggestChatTitle: string | null
  chatOpenTargets: {id: string; label: string}[]
  createBotTerminal: string
  createLocalAgentTerminal: string
  createProject: string
  projectDirectories: {chatId: string; chatName: string; names: string[]; directory: string}[]
  projectWorktrees: {
    rows: {path: string; branch: string | null; commit: string | null; bare: boolean; locked: boolean; prunable: boolean}[]
    issues: {path: string; message: string}[]
  }
  botOptions: ModelCatalog
  setComposerSettings: RunSettings
  composerActions: ComposerActions
  slashInfo: {title: string; lines: string[]}
  threadGoal: {threadId: string | null; goal: Partial<ThreadGoal> | null; queued?: boolean; messageId?: string}
  agentTranscript: SubagentEntry[]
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
  refreshQuota: Quota | null
  settingsAccountQuota: Quota | null
}
