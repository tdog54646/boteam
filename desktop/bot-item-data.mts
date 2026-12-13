import { z } from 'zod'
import { itemStatuses } from '../shared/bot-item-status.mts'
import { storedJson } from '../shared/guards.mts'
import { normalizeItemQuestions, type ItemQuestion, type ItemAnswer, type QuestionState } from '../shared/bot-item-questions.mts'
import type { ItemEvent, ItemEventRow, ItemRecord, ItemRow } from './bot-item-types.mts'

const strings = z.array(z.string())
const questions = z.unknown().transform((value, context): ItemQuestion[] => {
  try { return normalizeItemQuestions(value) }
  catch {
    context.addIssue({ code: 'custom', message: '事项问题无效。' })
    return z.NEVER
  }
})
const answers = z.array(z.object({
  index: z.int().min(0).max(4), words: z.string().min(1),
})).max(5) satisfies z.ZodType<ItemAnswer[]>
const askId = z.string().min(1)
const questionState = z.object({
  askId, questions, answers: z.array(z.string().nullable()),
}).refine(state => state.questions.length === state.answers.length) satisfies z.ZodType<QuestionState>

function values<T extends z.ZodType>(type: T) {
  return {after:type, before:type.optional()}
}
const change = z.discriminatedUnion('field', [
  z.object({field:z.literal('answers'), askId, ...values(answers)}),
  z.object({field:z.literal('questions'), ...values(questions)}),
  z.object({field:z.literal('options'), ...values(strings)}),
  z.object({field:z.literal('snoozedUntil'), ...values(z.int().nullable())}),
  z.object({field:z.literal('status'), ...values(z.enum(itemStatuses))}),
  z.object({field:z.enum(['title','description','detail','doneMeans','waitNote','ask']), ...values(z.string())}),
])
export type ItemChange = z.infer<typeof change>

// Staging a backup requires the complete record. A live window can still
// display the original event text and the subset of changes it understands.
export const itemFields = {options:strings, questionState, changes:z.array(change), attachmentIds:strings}

function stringList(text: string) {
  return text === '[]' ? [] : strings.safeParse(storedJson(text)).data
}

export function decodeEvent(row: ItemEventRow): ItemEvent {
  const source = row.changes === '[]' ? null : storedJson(row.changes)
  const changes: ItemChange[] = []
  if (Array.isArray(source)) for (const entry of source) {
    const parsed = change.safeParse(entry)
    if (parsed.success) changes.push(parsed.data)
  }
  return {...row, changes, attachmentIds:stringList(row.attachmentIds) ?? []}
}

export function decodeItem({questionState: text, ...row}: ItemRow): ItemRecord {
  const pending = text ? questionState.safeParse(storedJson(text)).data : undefined
  const options = stringList(row.options)
  // The empty string is a legitimate legacy ask with no structured replies.
  // A damaged structured ask must never be answered as a legacy free-form one.
  const unavailable = row.status === 'needs_you' && !pending && (!!text || !options)
  return {...row,
    options: unavailable ? [] : options ?? pending?.questions[0]?.options.map(option => option.label) ?? [],
    askId:pending?.askId ?? null, questions:pending?.questions ?? [], answers:pending?.answers ?? [],
    ...(unavailable && {questionsUnavailable:true}),
  }
}
