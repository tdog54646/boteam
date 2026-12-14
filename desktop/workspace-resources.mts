import type { BotRow } from './rows.mts'
import type { readAgentSettings } from './agent-settings.mts'
import type { TaskEvent } from '../shared/renderer-models.mts'
import type { Actor, QueuedTurn, EnqueuedMessage, EnqueueOptions, ThreadEdit, WorkspaceOptions } from './workspace-types.mts'
import type { ActorScope, Submission } from '../shared/chat-commands.mts'
import type { Database } from './database.mts'

// Services pick their resources here so a module can run without constructing
// the workspace, its windows, or the other native integrations.
export interface WorkspaceResources {
  readonly root: string
  readonly db: Database
  readonly closed: boolean
  readonly lifetime: Pick<AbortController, 'signal'>
  readonly startup?: Promise<void>
  readonly adapters: WorkspaceOptions['adapters']
  readonly lanes: ReadonlyMap<string, Promise<void>>
  readonly taskRuns: ReadonlyMap<string, Promise<void>>
  readonly notify: NonNullable<WorkspaceOptions['notify']>
  readonly notifySection: NonNullable<WorkspaceOptions['notifySection']>
  readonly bindingRevisions: ReadonlyMap<string, number>
  readonly threadEdits: Map<string, ThreadEdit>
}

export interface MessageQueue {
  enqueueMessage(submission: Submission, options?: EnqueueOptions): string
  enqueueMessages(entries: EnqueuedMessage[]): string[]
}

export interface ChatParticipants {
  conversationActors(chatId: string): Actor[]
  chatDirectory(chatId: string, bot: Actor): string
}

export interface ActorDirectory {
  bot(id: string | null | undefined, allowArchived?: boolean): BotRow
  chatBot(id: string, settings?: ReturnType<typeof readAgentSettings>): BotRow
  scopeActor(input: ActorScope, allowArchived?: boolean): Actor
}

export interface TaskControl {
  queueTask(task: QueuedTurn, after?: Promise<unknown>, independentLane?: boolean): void
  interruptTask(id: string): boolean
  activeNativeTurn(chatId: string, botId: string): Promise<void> | undefined
  event(id: string, text: string, extra?: TaskEvent): void
}

export interface AccountOperations {
  accountOperation<T>(operation: T | Promise<T>): Promise<T>
}

export interface SecretStorage {
  requireStorage(): void
  seal(text: string): Buffer
  unseal(bytes: Uint8Array): string
}
