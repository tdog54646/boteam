import { z } from 'zod'
import { redact } from '../native.mts'

export const maxSteps = 8
export const maxDepth = 4
export const maxParallel = 4
export const maxQuestions = 2
export const workerModes = ['investigate','implement','verify','review'] as const
const key = z.string().regex(/^[\p{L}\p{N}_-]{1,48}$/u)
const body = (limit: number) => z.string().trim().min(1).max(limit).refine(v=>!v.includes('\0')).transform(v=>redact(v))
const step = z.strictObject({
  key, task:body(6000), mode:z.enum(workerModes).default('investigate'),
  dependsOn:z.array(key).max(maxSteps-1).default([]), artifactFrom:key.optional(),
  reviewOf:z.string().min(1).max(96).optional(),
  reuse:z.string().min(1).max(96).optional(), allowChildren:z.boolean().default(false),
  acceptance:body(1200).optional(), reviewerId:z.string().min(1).max(120).optional(),
})
const plan = z.strictObject({steps:z.array(step).min(1).max(maxSteps)})
export type WorkerStep = z.output<typeof step>

// Resolve the entire batch before reserving any resource. References use the
// local key space only, even when a parent and child use the same label.
export function parsePlan(raw: unknown) {
  const parsed = plan.safeParse(raw)
  if (!parsed.success) throw new Error('请提供 1 至 8 个有效的 Worker 步骤，不能覆盖执行身份、目录或权限。')
  const steps = parsed.data.steps
  const byKey = new Map(steps.map(s=>[s.key,s]))
  if (byKey.size!==steps.length) throw new Error('Worker 步骤标识重复。')
  const visited = new Set<string>(), visiting = new Set<string>()
  function visit(s: WorkerStep) {
    if (visiting.has(s.key)) throw new Error('Worker 任务依赖存在循环。')
    if (visited.has(s.key)) return
    visiting.add(s.key)
    if (new Set(s.dependsOn).size!==s.dependsOn.length) throw new Error('Worker 依赖重复。')
    for (const key of s.dependsOn) {
      const dep = byKey.get(key)
      if (!dep) throw new Error('Worker 所依赖的步骤不存在。')
      visit(dep)
    }
    if (s.reviewerId && s.mode!=='review') throw new Error('指定的复核人只能执行只读评审。')
    if (s.mode==='review' && (s.reuse || s.allowChildren)) throw new Error('独立评审需要全新上下文，不能再次派工。')
    if (s.reviewOf && (s.mode!=='review' && s.mode!=='verify' || s.allowChildren || s.reuse || s.dependsOn.length || s.artifactFrom))
      throw new Error('跨轮复核只能使用已交付产物和全新只读会话。')
    if (!s.artifactFrom && s.mode!=='implement') {
      const writers = s.dependsOn.filter(key=>{
        const step=byKey.get(key)
        return step?.mode==='implement' || step?.artifactFrom || step?.reviewOf
      })
      if (writers.length>1) throw new Error('请明确要核验哪份产物。')
      if (writers.length===1) s.artifactFrom = writers[0]
    }
    if (s.artifactFrom && (s.mode==='implement' || s.reuse || !s.dependsOn.includes(s.artifactFrom)))
      throw new Error('核验产物需要直接依赖对应步骤并使用独立只读会话。')
    visiting.delete(s.key)
    visited.add(s.key)
  }
  steps.forEach(visit)
  return steps
}

const identification = {taskId:z.string().min(1).max(100),dispatchId:z.string().min(1).max(100),body:body(8000)}
export const verification = z.enum(['passed','failed','inconclusive'])
export const observations=z.array(z.strictObject({
  key:body(80),value:body(240),evidenceIndex:z.number().int().min(1).max(16),
})).min(1).max(16)
const report = z.union([
  z.strictObject({...identification,type:z.literal('worker_done'),outcome:z.enum(['succeeded','failed']),
    verification:verification.optional(),facts:observations.optional(),evidence:z.array(body(500)).max(16).optional()}),
  z.strictObject({...identification,type:z.enum(['ask','escalation','status'])}),
])
export type WorkerReport = z.output<typeof report>

export function parseReport(input: unknown) {
  const result = report.safeParse(input)
  if (!result.success) throw new Error('请核对 Worker 的任务编号、执行编号、报告类型和结果。')
  return result.data
}
export function parseAnswer(input: unknown) {
  const result = z.strictObject({questionId:z.string().min(1).max(100),answer:body(4000)}).safeParse(input)
  if (!result.success) throw new Error('请按提问编号回答直属 Worker。')
  return result.data
}
