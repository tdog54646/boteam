import type { FieldsOf } from './common.mts'
import type { ItemQuestion, ItemAnswer, ItemSubmission, QuestionState } from '../bot-item-questions.mts'
import type { ItemStatus } from '../bot-item-status.mts'
export type { ItemStatus }

type Change<Field, Value> = { field: Field, after: Value, before?: Value }
export type ItemChange =
  | (Change<'answers', FieldsOf<ItemAnswer>[]> & { askId: string })
  | Change<'questions', ItemQuestion[]>
  | Change<'options', string[]>
  | Change<'snoozedUntil', number | null>
  | Change<'status', ItemStatus>
  | Change<'title' | 'description' | 'detail' | 'doneMeans' | 'waitNote' | 'ask', string>

export type ItemActor = 'user' | 'bot'
export type ItemKind = 'created' | 'status' | 'comment' | 'edited' | 'linked' | 'snoozed' | 'unsnoozed'

export interface ItemRecord extends QuestionState {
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
  options: string[]
  questionsUnavailable?: true
}

export interface ItemEvent {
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
  changes: ItemChange[]
  attachmentIds: string[]
}

export type ItemLink =
  | { kind: 'pr', ref: string, title: string, url: string, purpose?: 'delivery'|'reference'|'merge'|'unconfirmed' }
  | { kind: 'dispatch', ref: string, title: string | null, chatId: string, state: string | null }

export type ItemCommitment = {
  criterion: string
  reviewer: 'manager'|'user'
} & ({source: 'github'; pr: string; stopAt: 'merge'|'delivery'} |
  {source: 'manager'|'report'|'artifact'|'independent'})

export interface DeliveryVerdict {
  scope:'item'
  active:boolean
  workComplete:boolean
  readyToClose:boolean
  /** The local item is closed and its own obligations still pass. */
  localComplete:boolean
  /** Also requires all owners to have accepted any related goal. */
  complete:boolean
  goalComplete?:boolean
  reportDue?:boolean
  needsReview:boolean
  blockers:string[]
  checkedAt:number|null
  evidenceVersion:string
  closedBy?:'bot'|'user'
}

export interface BotItem extends ItemRecord {
  delivery?:DeliveryVerdict
  commitments?: ItemCommitment[]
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

export type ItemNotes = { waitNote?: string, reason?: string, note?: string }
export type ItemPatch = ItemNotes & (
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
