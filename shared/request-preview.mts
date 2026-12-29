import type { SideChat, WorkspaceSnapshot } from './renderer-models.mts'
import type { ActiveTask, RequestPreview } from './contracts/workspace-views.mts'
import { isCount, isRecord } from './guards.mts'

// Only the title or first question may leave the original conversation.
// The request id is also the lifetime of this particular wait on a task.
export function requestPreview(value: unknown, fallback?: string): RequestPreview | undefined {
  if (!isRecord(value) || typeof value.id !== 'string' || !value.id || value.id.length > 200) return
  let text: string
  if (value.kind === 'questions') {
    if (!Array.isArray(value.questions) || !value.questions.length || value.questions.length > 8 ||
        !value.questions.every(q => isRecord(q) && typeof q.id === 'string' && typeof q.question === 'string' &&
          Array.isArray(q.options) && q.options.every(o => isRecord(o) && typeof o.label === 'string'))) return
    text = value.questions[0].question
  } else if (value.kind === 'dispatchFiles') {
    if (typeof value.recipientName !== 'string' || !value.recipientName || !Array.isArray(value.files) ||
        !value.files.length || value.files.length > 32 || typeof value.detail !== 'string') return
    text = value.recipientName
  } else {
    if (value.kind !== undefined && value.kind !== 'approval' && value.kind !== 'permission') return
    if (value.title !== undefined && typeof value.title !== 'string') return
    text = value.title ?? ''
  }
  const start = Date.parse(fallback ?? '')
  const at = isCount(value.requestedAt) ? value.requestedAt : isCount(start) ? start : 0
  return { id: value.id, kind: value.kind === 'questions' || value.kind === 'dispatchFiles' ? value.kind : 'approval',
    preview: text.replace(/\s+/gu, ' ').trim().slice(0, 160), at }
}

export function validRequestPreview(value: unknown): value is RequestPreview {
  return isRecord(value) && typeof value.id === 'string' && !!value.id && value.id.length <= 200 &&
    (value.kind === 'approval' || value.kind === 'questions' || value.kind === 'dispatchFiles') && isCount(value.at) &&
    typeof value.preview === 'string' && value.preview.length <= 160
}

type SideTask = { id: string; chatId: string; botId: string; accountId: string; start: string; approval: unknown }

// Side threads stay private. Only a generic wait, addressed through a still
// authorized parent, can appear on a home page or in Activity.
export function sideRequests(data: Pick<WorkspaceSnapshot, 'chats' | 'bots' | 'sideChats'>, rows?: SideTask[]): ActiveTask[] {
  const sides = new Map<string, SideChat>()
  for (const side of data.sideChats) {
    const parent = data.chats.find(c => c.id === side.parentId)
    if (parent && !parent.archived && (parent.actorId === side.botId
      ? parent.accountId === side.accountId
      : parent.members.includes(side.botId) && data.bots.some(b => b.id === side.botId && b.accountId === side.accountId && !b.archived)))
      sides.set(side.chatId, side)
  }
  const tasks = rows ?? data.sideChats.flatMap(s => s.tasks.filter(t => t.status === 'approval')
    .map(t => ({...t, start: t.startedAt ?? t.createdAt})))
  const result: ActiveTask[] = []
  for (const task of tasks) {
    const side = sides.get(task.chatId)
    if (!side || side.botId !== task.botId || side.accountId !== task.accountId) continue
    const request = requestPreview(task.approval, task.start)
    if (request) result.push({id: task.id, chatId: side.parentId, botId: side.botId,
      status: 'approval', side: true, request: {...request, preview: ''}})
  }
  return result.sort((a,b) => a.id.localeCompare(b.id))
}
