import { randomUUID } from 'node:crypto'
import { maxDispatchBytes } from '../../shared/chat-commands.mts'
import type { CommandArgs } from '../../shared/ipc.mts'
import type { AgentAnswers, AgentApprove, AgentQuestion } from '../adapters/types.mts'
import type { Database } from '../database.mts'
import { redact } from '../native.mts'
import type { DispatchFileRequest } from '../../shared/renderer-models.mts'
import type { PendingApproval, RunningTurn } from '../workspace-types.mts'

interface RequestContext {
  db: Pick<Database, 'run' | 'transaction'>
  running: ReadonlyMap<string, RunningTurn>
  lifetime: AbortSignal
  event(id: string, text: string): void
  notifyApproval(id: string): void
  notifyQuestion?(id: string): void
  notify(chatId: string): void
}

// Cancellation, shutdown and a broken reply stream all deny an outstanding
// request. The adapter can be slow to exit, so invalidate the handle first.
export function dismissRequest(state: RunningTurn) {
  const pending = state.approval
  state.approval = null
  pending?.resolve(false)
}

export class TurnRequests {
  private readonly context: RequestContext

  constructor(context: RequestContext) {
    this.context = context
  }

  private current(id: string) {
    const state = this.context.running.get(id)
    return state?.nativeActive && state.verified && !state.controller.signal.aborted && !this.context.lifetime.aborted
      ? state : undefined
  }

  private available(id: string, state: RunningTurn) {
    return this.current(id) === state && !state.approval
  }

  requestApproval(id: string, state: RunningTurn, request: Parameters<AgentApprove>[0]) {
    if (!this.available(id, state)) return Promise.resolve(false)
    const approval = {
      id: randomUUID(),
      title: redact(request.title).slice(0, 250),
      detail: redact(request.detail).slice(0, 5000),
    }
    return new Promise<boolean>(resolve => this.awaitUser(id, state, {...approval, resolve}))
  }

  requestAnswers(id: string, state: RunningTurn, questions: AgentQuestion[]) {
    if (!this.available(id, state) || !Array.isArray(questions) || !questions.length || questions.length > 8 ||
        questions.some(q => !q || q.isSecret || typeof q.id !== 'string' || !q.id || q.id.length > 200 ||
          typeof q.question !== 'string' || !q.question || (q.options && !Array.isArray(q.options))) ||
        new Set(questions.map(q => q.id)).size !== questions.length)
      return Promise.resolve(null)
    const normalized = questions.map(q => ({
      id: q.id, question: redact(q.question).slice(0, 2400), isOther: q.isOther === true,
      options: (q.options || []).slice(0,32).filter(o => typeof o?.label === 'string' && o.label)
        .map(o => ({ label: redact(o.label).slice(0, 300), description: redact(o.description || '').slice(0, 600) })),
    }))
    return new Promise<AgentAnswers | false>(resolve => this.awaitUser(id, state, {
      id: randomUUID(), kind:'questions', questions:normalized, resolve,
    }))
  }

  requestFiles(id: string, state: RunningTurn, request: Omit<DispatchFileRequest,'id'|'kind'>) {
    return new Promise<string[] | false>(resolve => this.awaitUser(id,state,{
      ...request, id:randomUUID(), kind:'dispatchFiles', resolve,
    }))
  }

  awaitUser(id: string, state: RunningTurn, approval: PendingApproval) {
    if (!this.available(id, state)) return approval.resolve(false)
    const {db, notifyApproval, notify} = this.context
    const {changes} = db.run("UPDATE tasks SET status='approval',approval=? WHERE id=? AND status='running'",
      JSON.stringify({...approval, requestedAt: Date.now()}), id)
    if (!changes) return approval.resolve(false)
    state.approval = approval
    if (approval.kind === 'questions') this.context.notifyQuestion?.(id)
    else notifyApproval(id)
    notify(state.chatId)
  }

  // The event and the response must commit together. Keep the promise and
  // its request id intact if storage fails so the user can retry or cancel.
  private record(id: string, state: RunningTurn, pending: PendingApproval, text: string) {
    const {db, event} = this.context
    db.transaction(() => {
      const {changes} = db.run(`UPDATE tasks SET status='running',approval=NULL WHERE id=?
        AND status='approval' AND json_extract(approval,'$.id')=?`, id, pending.id)
      if (!changes) throw new Error(pending.kind === 'questions' ? '此问题已结束。' : '此权限请求已结束。')
      event(id, text)
    })
    state.approval = null
  }

  decide({taskId, approvalId, allow}: CommandArgs<'approve'>) {
    const state = this.current(taskId)
    const pending = state?.approval
    if (!pending || pending.kind === 'questions' || pending.kind === 'dispatchFiles' || pending.id !== approvalId || typeof allow !== 'boolean')
      throw new Error('此权限请求已结束。')
    this.record(taskId, state, pending, (allow ? '已允许 · ' : '已拒绝 · ') + pending.title)
    pending.resolve(allow)
    this.context.notify(state.chatId)
  }

  chooseDispatchFiles({taskId, requestId, attachmentIds}: CommandArgs<'chooseDispatchFiles'>) {
    const state = this.current(taskId)
    const pending = state?.approval
    if (!pending || pending.kind !== 'dispatchFiles' || pending.id !== requestId)
      throw new Error('此附件移交请求已结束。')
    const files = Array.isArray(attachmentIds) && attachmentIds.length <= pending.files.length
      ? pending.files.filter(file => attachmentIds.includes(file.id)) : undefined
    // Match every slot exactly once, including sparse or duplicate input.
    if (!files || files.length !== attachmentIds.length) throw new Error('请从本次请求列出的附件中选择。')
    if (files.reduce((sum,file) => sum+file.size,0) > maxDispatchBytes) throw new Error('每次移交最多支持 64 MiB。')
    this.record(taskId,state,pending,attachmentIds.length ? '已选择 '+attachmentIds.length+' 份附件给 '+pending.recipientName : '仅发送文字给 '+pending.recipientName)
    pending.resolve([...attachmentIds])
    this.context.notify(state.chatId)
  }

  answerQuestions({taskId, requestId, answers}: CommandArgs<'answerQuestions'>) {
    const state = this.current(taskId)
    const pending = state?.approval
    if (!pending || pending.kind !== 'questions' || pending.id !== requestId)
      throw new Error('此问题已结束。')
    const result: AgentAnswers = Object.create(null)
    for (const question of pending.questions) {
      const answer = answers && Object.hasOwn(answers, question.id) && answers[question.id]
      if (typeof answer !== 'string' || !answer.trim() || answer.length > 10000 ||
          (question.options.length && !question.isOther && !question.options.some(o => o.label === answer)))
        throw new Error('请回答原生工具提出的每个问题。')
      result[question.id] = {answers: [answer.trim()]}
    }
    this.record(taskId, state, pending, '已回复原生工具的提问')
    pending.resolve(result)
    this.context.notify(state.chatId)
  }
}
