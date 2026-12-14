import type { ActorDirectory, WorkspaceResources } from './workspace-resources.mts'
import type { Accounts } from './accounts.mts'
import type { BotConfig, BotFiles, BotProfileRow, BotWorkspaceKind } from './bot-types.mts'
import type { MemoryRecord } from './bot-memory-types.mts'

// The same profile owner flows through these ports. In particular, a new
// wrapper per call would break the recall cache's WeakMap identity.
export interface ProfileStore extends Pick<WorkspaceResources, 'db'> {
  row(id: string): BotProfileRow
  config(row: Pick<BotProfileRow, 'config'>): BotConfig
  workspaceKind(chatId: string, botId: string): BotWorkspaceKind | undefined
  home(id: string): string
  files(id: string): BotFiles
  trustedFiles(id: string): BotFiles
  writableFiles(id: string): BotFiles
}

export interface MemoryAccess {
  readonly active: ReadonlyMap<string, MemoryRecord>
  forRecall(id: string, files: BotFiles): BotFiles
  trustedMemory(id: string, memory: string): void
  trustedSoul(id: string, soul: string): void
}
export interface TopicOwner extends Pick<ProfileStore, 'db'> {
  turnMemory: Pick<MemoryAccess, 'active'>
}
export type ProfileRuntime = Pick<ActorDirectory, 'bot'> &
  Pick<WorkspaceResources, 'lifetime' | 'closed' | 'bindingRevisions' | 'adapters'> & {
    accounts: Pick<Accounts, 'current' | 'updating'>
  }
