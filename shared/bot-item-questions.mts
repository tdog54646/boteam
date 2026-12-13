import { isRecord, isCount } from './guards.mts'

export interface ItemQuestion {
  prompt: string
  options: {label: string, detail?: string}[]
  multi?: boolean
  recommended?: number
}

export interface ItemAnswer {
  index: number
  words: string
}

export interface ItemSubmission {
  askId: string
  replies: ItemAnswer[]
}
export interface QuestionState {
  askId: string | null
  questions: ItemQuestion[]
  answers: (string | null)[]
}

const optionSchema = {type:'object',additionalProperties:false,required:['label'],properties:{
  label:{type:'string',minLength:1,maxLength:150},detail:{type:'string',maxLength:500},
}}
export const itemQuestionsSchema = {type:'array',minItems:1,maxItems:5,items:{
  type:'object',additionalProperties:false,required:['prompt','options'],properties:{
    prompt:{type:'string',minLength:1,maxLength:500},options:{type:'array',maxItems:8,items:optionSchema},
    recommended:{type:'integer',minimum:0,maximum:7,description:'Zero-based option index.'},multi:{type:'boolean'},
  },
}}

function words(value: unknown,limit: number,optional=false) {
  if (typeof value !== 'string' || value.includes('\0') || value.trim().length > limit || (!optional && !value.trim()))
    throw new Error('问题、选项或答复的文字为空或过长。')
  return value.trim()
}

export function normalizeItemQuestions(input: unknown): [ItemQuestion, ...ItemQuestion[]] {
  if (!Array.isArray(input) || !input.length || input.length > 5) throw new Error('每次可提 1 至 5 个问题。')
  const prompts = new Set<string>()
  function normalize(question: unknown): ItemQuestion {
    if (!isRecord(question)) throw new Error('问题、选项或答复的文字为空或过长。')
    const prompt = words(question.prompt,500)
    if (prompts.has(prompt)) throw new Error('每个问题需要有不同的提问。')
    prompts.add(prompt)
    if (!Array.isArray(question.options) || question.options.length > 8) throw new Error('每个问题最多可提供 8 个选项。')
    const options = Array.from(question.options, (option: unknown) => {
      if (!isRecord(option)) throw new Error('问题、选项或答复的文字为空或过长。')
      return {label:words(option.label,150),...(option.detail !== undefined && {detail:words(option.detail,500,true)})}
    })
    if (new Set(options.map(option => option.label)).size !== options.length) throw new Error('选项名称不可重复。')
    if (question.recommended !== undefined && (!isCount(question.recommended) || question.recommended >= options.length)) throw new Error('推荐项必须是此问题的有效选项。')
    if (question.multi !== undefined && typeof question.multi !== 'boolean') throw new Error('多选设置无效。')
    return {prompt,options,...(question.recommended !== undefined && {recommended:question.recommended}),...(question.multi && {multi:true})}
  }
  return [normalize(input[0]), ...Array.from(input.slice(1), normalize)]
}

export function questionReplyText(questions: ItemQuestion[],replies: ItemAnswer[]) {
  return replies.map(({index,words}) => {
    const question = questions[index]
    if (!question) throw new Error('事项问题已更新，请查看最新问题后再回复。')
    return questions.length === 1 ? words : question.prompt+' → '+words
  }).join('\n\n')
}

// Quick replies identify the exact ask and lines. Plain comments answer named lines or the next unanswered line.
export function answerItemQuestions(state: QuestionState,text: string,submission?: ItemSubmission) {
  const {questions,answers,askId} = state
  let replies: ItemAnswer[]
  if (submission !== undefined) {
    if (!submission || submission.askId !== askId || !Array.isArray(submission.replies) || !submission.replies.length ||
      submission.replies.length > questions.length) throw new Error('事项问题已更新，请查看最新问题后再回复。')
    replies = submission.replies.map(reply => ({index:reply?.index,words:words(reply?.words,8000)}))
  } else {
    const lines = text.split('\n')
    replies = questions.flatMap(({prompt},index) => {
      const prefix = prompt+' → '
      const line = lines.find(line => line.startsWith(prefix))
      const answer = line?.slice(prefix.length).trim()
      return answer && !answers[index] ? [{index,words:answer}] : []
    })
    if (!replies.length && text && !lines.some(line => line.includes(' → '))) {
      const next = answers.findIndex(answer => !answer)
      if (next !== -1) replies.push({index:next,words:text})
    }
  }
  const next = [...answers]
  for (const reply of replies) {
    if (!Number.isSafeInteger(reply.index) || reply.index < 0 || reply.index >= next.length || next[reply.index])
      throw new Error('该问题已答复或已更新，请查看最新内容。')
    next[reply.index] = reply.words
  }
  return {replies,answers:next,complete:next.every(Boolean)}
}
