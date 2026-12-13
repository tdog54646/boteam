import type { AcpParams, PiMessage } from './acp-types.mts'
import type { AgentTask } from './types.mts'

const cancelled = { outcome: { outcome: 'cancelled' } }
const selected = (option?: {optionId: string}) =>
  option ? { outcome: { outcome: 'selected', optionId: option.optionId } } : cancelled

type Interaction = Pick<AgentTask, 'account' | 'ask' | 'emit'> & Partial<Pick<AgentTask, 'approve'>>
interface QuestionInput {
  question: string
  prompt?: string
  options?: {label: string; name?: string; description?: string}[]
}
async function askQuestions(task: Interaction, raw: QuestionInput[] | undefined, freeText = false) {
  if (!task.ask || !Array.isArray(raw) || !raw.length) return null
  const questions = raw.map((q, i) => ({
    id: String(i),
    question: q.question || q.prompt || '',
    isOther: freeText,
    options: Array.isArray(q.options)
      ? q.options.map((o) => ({ label: o.label || o.name || '', description: o.description }))
      : [],
  }))
  const answers = await task.ask(questions)
  if (!answers) return null
  const values = questions.map((q) => answers[q.id]?.answers?.[0])
  return values.every((value) => typeof value === 'string') ? values : null
}

// ACP form elicitation is separate from approval. Only send answers the user actually
// entered. Boteam's prompt UI supports one selection per field and plain text inputs.
async function answerForm(task: Interaction, p: AcpParams, ready: boolean) {
  const properties = p.requestedSchema?.properties
  if (!ready || p.mode === 'url' || !properties || typeof properties !== 'object') return { action: 'cancel' }
  const fields: {key: string; choices: {label: string; value: string | boolean}[]; type: string; question: string}[] = []
  for (const [key, spec] of Object.entries(properties)) {
    if (
      !spec ||
      !['string', 'boolean', 'array'].includes(spec.type) ||
      spec.format === 'password' ||
      spec.writeOnly ||
      /(?:api[_-]?key|password|token|credential|secret)/i.test(key)
    )
      return { action: 'cancel' }
    const values = spec.type === 'array' ? spec.items : spec
    const variants = values?.oneOf || values?.anyOf
    const choices =
      spec.type === 'boolean'
        ? [
            { label: '是', value: true },
            { label: '否', value: false },
          ]
        : Array.isArray(variants)
          ? variants.map((item) => ({ label: item?.title || item?.const, value: item?.const }))
          : Array.isArray(values?.enum)
            ? values.enum.map((value) => ({ label: value, value }))
            : []
    if (
      choices.some((choice) => typeof choice.label !== 'string' ||
        typeof choice.value !== (spec.type === 'boolean' ? 'boolean' : 'string')) ||
      (spec.type === 'array' && !choices.length)
    )
      return { action: 'cancel' }
    fields.push({
      key,
      choices,
      type: spec.type,
      question: spec.title || spec.description || p.message || key,
    })
  }
  const answers = await askQuestions(
    task,
    fields.map((f) => ({ question: f.question, options: f.choices })),
  )
  if (!answers) return { action: 'cancel' }
  const content: Record<string, string | boolean | (string | boolean)[]> = Object.create(null)
  for (const [i, field] of fields.entries()) {
    const answer = answers[i]
    if (answer === undefined) return { action: 'cancel' }
    const choice = field.choices.find((o) => o.label === answer)
    if (field.choices.length && !choice) return { action: 'cancel' }
    const value = choice ? choice.value : answer
    content[field.key] = field.type === 'array' ? [value] : value
  }
  return { action: 'accept', content }
}

export async function acpClientRequest(task: Interaction, method: string, p: AcpParams,
  { ready, permission, nativeMode }: {ready: boolean; permission: string; nativeMode?: string}) {
  const id = task.account.provider
  if (method === 'session/request_permission') {
    if (!ready) return cancelled
    const options = Array.isArray(p.options) ? p.options : []
    const call = p.toolCall
    if (id === 'qwen-code' && call?._meta?.qwenQuestions) {
      const answers = await askQuestions(task, call._meta.qwenQuestions, true)
      return answers
        ? { ...selected({ optionId: 'proceed_once' }), answers: Object.fromEntries(answers.entries()) }
        : cancelled
    }
    const choices = options.filter((o) => o.kind === 'allow_once')
    const summary = [
      call?.title,
      ...(call?.content || []).map((b) => b.content?.text),
      ...(call?.locations || []).map((loc) => loc.path),
    ]
      .filter((x) => typeof x === 'string')
      .join('\n')
      .slice(0, 4000)
    // Some agents encode questions as multiple allow_once options. Never pick an answer for the user.
    if (choices.length > 1 || options.some((o) => o.optionId === '__ask_question_skip__')) {
      const answer = await askQuestions(task, [
        { question: summary || '请选择一项', options: options.map((o) => ({ label: o.name || o.optionId })) },
      ])
      return answer ? selected(options.find((o) => (o.name || o.optionId) === answer[0])) : cancelled
    }
    const allow = choices[0],
      deny = options.find((o) => o.kind === 'reject_once')
    if (!allow) return selected(deny)
    // For agents with native permission modes, their remaining requests are deliberate exceptions.
    const personalDecision = id === 'hermes' && /^(?:clarify|model-confirm)-/.test(call?.toolCallId ?? '')
    if (permission === 'full' && (!nativeMode || id === 'hermes') && !personalDecision) return selected(allow)
    return selected(
      (await task.approve?.({ title: `${id} 工具授权`, detail: summary || '原生智能体请求执行操作。' }))
        ? allow
        : deny,
    )
  }
  if (method === 'elicitation/create') {
    if (
      id === 'devin' &&
      (!p._meta?.['cognition.ai/allowOther'] ||
        Object.keys(p._meta).some((k) => k.startsWith('cognition.ai/cloudSetup')))
    )
      return { action: 'cancel' }
    return answerForm(task, p, ready)
  }
  if (id === 'grok' && ['x.ai/mcp/elicit', '_x.ai/mcp/elicit'].includes(method)) {
    const { action, ...rest } = await answerForm(task, p, ready)
    return { outcome: action, ...rest }
  }
  if (id === 'cursor' && method === 'cursor/create_plan' && ready) {
    if (typeof p.plan === 'string') task.emit({ type: 'text', value: p.plan })
    return { outcome: { outcome: 'accepted' } }
  }
  if (id === 'grok' && ['x.ai/exit_plan_mode', '_x.ai/exit_plan_mode'].includes(method) && ready) {
    if (typeof p.planContent === 'string') task.emit({ type: 'text', value: p.planContent })
    return { outcome: 'abandoned', feedback: 'Wait for the user to review the plan before implementing it.' }
  }
  if (id === 'cursor' && ['cursor/update_todos', 'cursor/task', 'cursor/generate_image'].includes(method))
    return {}
  if (id === 'cursor' && method === 'cursor/ask_question') {
    const answers = ready && (await askQuestions(task, p.questions))
    return answers && p.questions
      ? {
          outcome: {
            outcome: 'answered',
            answers: p.questions.map((q, i) => ({
              questionId: q.id,
              selectedOptionIds: q.options.filter((o) => o.label === answers[i]).map((o) => o.id),
            })),
          },
        }
      : cancelled
  }
  if (id === 'grok' && ['x.ai/ask_user_question', '_x.ai/ask_user_question'].includes(method)) {
    const answers = ready && (await askQuestions(task, p.questions))
    return answers && p.questions
      ? {
          outcome: 'accepted',
          answers: Object.fromEntries(
            p.questions.map((q, i) => [q.question, q.multiSelect ? [answers[i]] : answers[i]]),
          ),
        }
      : { outcome: 'cancelled' }
  }
  if (id === 'qwen-code' && method === 'craft/drainMidTurnQueue')
    return { messages: [], hasQueuedPrompt: false }
  if (id === 'qwen-code' && method === '_qwencode/start_turn') return { accepted: false }
  return undefined
}

export async function piUserInteraction(task: Interaction, msg: Extract<PiMessage, {type: 'extension_ui_request'}>) {
  if (msg.method === 'confirm')
    return {
      confirmed: Boolean(
        await task.approve?.({ title: msg.title || 'Pi 请求确认', detail: msg.message || '' }),
      ),
    }
  if (['input', 'select', 'editor'].includes(msg.method)) {
    const options = msg.method === 'select' ? msg.options?.map((label) => ({ label })) : []
    const answers = await askQuestions(task, [{ question: msg.title || 'Pi 请求输入', options }])
    return answers ? { value: answers[0] } : { cancelled: true }
  }
  return undefined
}
