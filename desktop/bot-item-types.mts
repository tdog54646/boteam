import type { ItemQuestion, ItemSubmission, QuestionState } from '../shared/bot-item-questions.mts'
import type { ItemStatus } from '../shared/bot-item-status.mts'
import type { ItemChange } from './bot-item-data.mts'

export type { ItemChange, ItemStatus }
export type ItemActor = 'user' | 'bot'
export type ItemOperation = 'create' | 'update' | 'link' | 'comment'
export type ItemKind = 'created' | 'status' | 'comment' | 'edited' | 'linked' | 'snoozed' | 'unsnoozed'

export interface ItemRow {
  id: string
  botId: string
  chatId: string
  taskId: string
  title: string
  detail: string
  status: ItemStatus
  updatedAt: number
  number: number
  doneMeans: string
  version: number
  snoozedUntil: number | null
  createdAt: number
  waitNote: string
  ask: string
  options: string
  questionState: string
}

export type { QuestionState }

export interface ItemRecord extends Omit<ItemRow, 'options' | 'questionState'>, QuestionState {
  options: string[]
  questionsUnavailable?: true
}

export interface ItemEventRow {
  id: string
  itemId: string
  actor: ItemActor | 'usage_limit'
  kind: ItemKind
  text: string
  title: string
  status: ItemStatus
  taskId: string
  messageId: string | null
  createdAt: number
  changes: string
  attachmentIds: string
}

export interface ItemEvent extends Omit<ItemEventRow, 'changes' | 'attachmentIds'> {
  changes: ItemChange[]
  attachmentIds: string[]
}

export type ItemLink =
  | { kind: 'pr', ref: string, title: string, url: string }
  | { kind: 'dispatch', ref: string, title: string | null, chatId: string, state: string | null }

export interface BotItem extends ItemRecord {
  description: string
  activity: ItemEvent[]
  links: ItemLink[]
}

export interface ItemComment {
  text?: string
  attachmentIds?: string[]
  submission?: ItemSubmission
  askId?: string
  plain?: boolean
}

export interface ItemEventInput extends ItemComment {
  eventId?: string | null
  taskId?: string
  messageId?: string
}

export interface ItemEdit {
  itemId?: string | number
  version?: number
  status?: ItemStatus
  title?: string
  description?: string
  doneMeans?: string
  reason?: string
  note?: string
  waitNote?: string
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
}

export type ItemPatch = Pick<ItemEdit, 'waitNote' | 'reason' | 'note'> & (
  | { status: ItemStatus; snoozedUntil?: number | null }
  | { status?: ItemStatus; snoozedUntil: number | null }
)

type ItemRef = {itemId: string; version: number}
export type SetItemInput = ItemPatch & {id: string; requestKey?: string} & (
  | { itemId: string; version?: number; items?: never }
  | { items: [ItemRef, ...ItemRef[]]; itemId?: never; version?: never }
)
export type SetItemReply<P extends SetItemInput = SetItemInput> = P extends {items: ItemRef[]} ? BotItem[] : BotItem

export interface ItemCommentInput extends ItemComment {
  id: string
  itemId: string
  version?: number
}
