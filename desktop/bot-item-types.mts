import type { ItemQuestion, QuestionState } from '../shared/bot-item-questions.mts'
import type { ItemActor, ItemRecord, ItemEvent, ItemComment, ItemNotes, ItemStatus } from '../shared/contracts/bot-items.mts'
export type {
  ItemChange, ItemStatus, ItemActor, ItemKind, ItemRecord, ItemEvent, ItemLink, BotItem,
  ItemComment, ItemPatch, SetItemInput, SetItemReply, ItemCommentInput,
} from '../shared/contracts/bot-items.mts'
export type { QuestionState }

export type ItemOperation = 'create' | 'update' | 'link' | 'comment'

// Only the storage representation encodes the structured fields as JSON.
export interface ItemRow extends Omit<ItemRecord, keyof QuestionState | 'options' | 'questionsUnavailable'> {
  options: string
  questionState: string
}

export interface ItemEventRow extends Omit<ItemEvent, 'changes' | 'attachmentIds'> {
  changes: string
  attachmentIds: string
}

export interface ItemEventInput extends ItemComment {
  eventId?: string | null
  taskId?: string
  messageId?: string
}

export interface ItemEdit extends ItemNotes {
  itemId?: string | number
  version?: number
  status?: ItemStatus
  title?: string
  description?: string
  doneMeans?: string
  ask?: string
  options?: string[]
  questions?: ItemQuestion[]
  snoozedUntil?: number | null
}

export interface ItemWrite extends ItemEdit, ItemEventInput {
  botId: string
  actor?: ItemActor
  requestKey?: string
  refs?: string[]
  purpose?: 'delivery'|'reference'|'merge'
  commitments?: unknown
}
