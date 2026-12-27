import type { DelegationFacts } from '../../shared/contracts/workspace-views.mts'
import type { Message, WorkspaceSnapshot } from '../../shared/renderer-models.mts'
import { delegatedAnswer, deliveryError } from '../../shared/turn-final-answer.mts'
import { readSegments, readTaskEvents } from '../../shared/timeline-data.mts'
import type { ReadStore } from './history.mts'

// Never return an internal resume prompt through a preview, file list,
// search hit or an adjacent page. Its ID still ties the visible reply to
// its task and keeps the ordering cursor valid.
export const visibleInput = `(m.author<>'system' OR NOT EXISTS (
  SELECT 1 FROM tasks r JOIN bot_delegations d ON d.resumeTaskId=r.id WHERE r.messageId=m.id))`

export function hideContinuations(db: ReadStore, messages: Message[]) {
  const candidates = messages.filter(m => m.author === 'system').map(m => m.id)
  if (!candidates.length) return
  const hidden = new Set(
    db
      .all<{ id: string }>(
        `SELECT m.id FROM messages m
    WHERE m.id IN (SELECT value FROM json_each(?)) AND NOT ${visibleInput}`,
        JSON.stringify(candidates)
      )
      .map(m => m.id)
  )
  for (const row of messages)
    if (hidden.has(row.id)) {
      row.text = ''
      row.segments = null
      row.attachments = []
    }
}

// A direct assignment can start, run and resume in different pages or chats.
// Project exactly the fields used by the cards. Continuation bodies are private.
export function delegationFacts(
  db: ReadStore,
  { botDelegations, groupReviews }: Pick<WorkspaceSnapshot, 'botDelegations' | 'groupReviews'>
): DelegationFacts {
  if (!botDelegations.length && !groupReviews.length) return { tasks: [], messages: [] }
  const children = new Set([...botDelegations.map(d => d.childTaskId), ...groupReviews.map(d => d.reviewTaskId)])
  // In a nested handoff, the intermediate reply is only an acknowledgement.
  // The forwarding turn's final answer is the receipt shown to the initiator.
  const replies = new Set(children)
  for (const row of [...botDelegations, ...groupReviews]) {
    if (row.mode==='handoff' && row.resumeTaskId && children.has(row.parentTaskId)) replies.add(row.resumeTaskId)
  }
  const ids = new Set(children)
  for (const row of [...botDelegations, ...groupReviews]) {
    ids.add(row.parentTaskId)
    if (row.resumeTaskId) ids.add(row.resumeTaskId)
  }
  type Job = Omit<DelegationFacts['tasks'][number], 'deliveryError'> & { events: string }
  const jobs = db.all<Job>(
    `SELECT id,messageId,botId,status,error,createdAt,events FROM tasks t WHERE id IN
    (SELECT value FROM json_each(?)) AND NOT EXISTS(SELECT 1 FROM panel_side_chats s WHERE s.chatId=t.chatId)
    ORDER BY rowid`,
    JSON.stringify([...ids])
  )
  const events = new Map(jobs.map(job => [job.id, readTaskEvents(job.events) ?? []]))
  const instructions = new Set(jobs.filter(j => children.has(j.id)).map(j => j.messageId))
  const prompts = jobs.map(j => j.messageId)
  type Row = Pick<Message, 'id' | 'taskId' | 'name' | 'text' | 'createdAt' | 'author'> & { segments: string | null }
  const messages = db.all<Row>(
    `SELECT id,taskId,name,text,createdAt,author,segments FROM message_timeline m
    WHERE (id IN (SELECT value FROM json_each(?)) OR taskId IN (SELECT value FROM json_each(?)))
    AND NOT EXISTS(SELECT 1 FROM panel_side_chats s WHERE s.chatId=m.chatId)
    ORDER BY position,atPosition,arrival`,
    JSON.stringify(prompts),
    JSON.stringify([...replies])
  )
  const finished = new Set(jobs.filter(j => j.status === 'done').map(j => j.id))
  return {
    tasks: jobs.map(({ events: _, ...job }) => ({ ...job, deliveryError: deliveryError(events.get(job.id)) })),
    messages: messages.map(({ segments, text, ...m }) => ({
      ...m,
      text: instructions.has(m.id)
        ? text
        : m.taskId && finished.has(m.taskId)
          ? delegatedAnswer({ text, segments: segments && readSegments(segments) }, events.get(m.taskId))
          : '',
    })),
  }
}
