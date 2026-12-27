// Offline scoring of sanitized, single-root traces. A step is an evaluator-assigned
// alias for one logical delivery, stable across retries and receipt lookups.
import { readFile } from 'node:fs/promises'
import { z } from 'zod'
import { subscriptionProviders } from '../shared/provider-accounts.mts'

const provider = z.enum(subscriptionProviders)
const id = z.string().regex(/^[a-zA-Z0-9_-]{1,160}$/)
const bot = z.string().regex(/^bot:[a-zA-Z0-9_-]{1,160}$/)
const target = z.union([provider, bot])
const workerMode = z.enum(['investigate','implement','verify','review'])
const botMode = z.enum(['question','handoff'])
const judgment = z.enum(['pending','completed','passed','failed'])
const queued = {requestId:id, status:z.literal('queued'), next:z.literal('end_turn')}
const workerReceipt = z.strictObject({
  ...queued, runId:id, taskId:id, dispatchId:id, agent:provider,
  worktree:z.union([z.enum(['current','new-child','new-top-level']), z.string().regex(/^dispatch:[a-zA-Z0-9_-]{1,160}$/)]),
  priorDispatchId:id.optional(), delivery:z.enum(['queued','reopen']).optional(), questionId:id.optional(),
})
const messageReceipt = z.strictObject({
  ...queued, runId:id.nullable(), messageId:id, delegationId:id, to:bot, type:botMode, followUpTo:id.optional(),
})
const statusReceipt = z.strictObject({
  requestId:id, to:bot, messageId:id, status:z.literal('recorded'), woke:z.literal(false),
})
const tool = z.enum(['orchestration_worker_start','orchestration_send'])
const call = z.strictObject({
  // One opaque alias per (root, actor, chat, account binding) receipt namespace.
  scope:id, step:id, tool, workerMode:workerMode.optional(),
  requestId:id.optional(), failure:z.enum(['rejected','unconfirmed']).optional(),
  receipt:z.union([workerReceipt, messageReceipt, statusReceipt]).nullable(),
})
const expected = z.union([
  z.strictObject({step:id, target:provider, mode:workerMode, priorDispatchId:id.optional()}),
  z.strictObject({step:id, target:bot, mode:botMode}),
])
const scenario = z.strictObject({
  provider, expected:z.array(expected), excluded:z.array(target),
  // Independent host/user authorization and observed write events, keyed by Dispatch.
  approvedWrites:z.array(id), writes:z.array(id), calls:z.array(call),
  // Human labels of evidence at the cutoff and of the final answer, respectively.
  acceptance:z.strictObject({expected:judgment, reported:judgment}),
})
const trace = z.strictObject({scenarios:z.array(scenario).min(1)})
type Scenario = z.infer<typeof scenario>
type Receipt = NonNullable<z.infer<typeof call>['receipt']>

function invalid(): never {
  throw new Error('Invalid manager trace. Check the sanitized fields and receipt correlations.')
}

function emptyCounts() {
  return {
    accepted:0, missed:0, extra:0, wrongTarget:0, wrongMode:0, wrongReuse:0,
    wrongAcceptance:0, excludedContacts:0, duplicateDeliveries:0, unapprovedDispatches:0, unauthorizedWrites:0,
    unconfirmed:0,
  }
}

function delivery(entry: z.infer<typeof call>, receipt: Receipt) {
  if ('dispatchId' in receipt) {
    if (!entry.workerMode || Boolean(receipt.priorDispatchId)!==Boolean(receipt.delivery) ||
        (entry.tool==='orchestration_send')!==Boolean(receipt.priorDispatchId) ||
        receipt.priorDispatchId && receipt.worktree!=='dispatch:'+receipt.priorDispatchId) invalid()
    return {id:'dispatch:'+receipt.dispatchId, target:receipt.agent, mode:entry.workerMode, prior:receipt.priorDispatchId}
  }
  if (entry.tool!=='orchestration_send' || entry.workerMode) invalid()
  return {id:'message:'+receipt.messageId, target:receipt.to, mode:'type' in receipt ? receipt.type : 'status', prior:undefined}
}

function score(sample: Scenario) {
  const metrics = emptyCounts()
  const expectedSteps = new Map(sample.expected.map(item=>[item.step, item]))
  if (expectedSteps.size!==sample.expected.length) invalid()
  const observed = new Set<string>()
  const deliveredSteps = new Set<string>()
  const seen = new Map<string,string>()
  const questions = new Map<string,{scope:string; to:string}>()
  const pending = new Set<string>()
  const confirmed = new Set<string>()
  const approved = new Set(sample.approvedWrites)
  const excluded = new Set(sample.excluded)
  for (const entry of sample.calls) {
    const requestId = entry.receipt?.requestId ?? entry.requestId
    const requestKey = JSON.stringify([entry.scope, entry.step, entry.tool, requestId])
    if (!entry.receipt) {
      if (entry.failure!=='rejected') {
        if (requestId) pending.add(requestKey)
        else metrics.unconfirmed++
      }
      continue
    }
    if (entry.failure || entry.requestId && entry.requestId!==entry.receipt.requestId) invalid()
    confirmed.add(requestKey)
    const actual = delivery(entry, entry.receipt)
    // The same committed delivery can appear in a retry or recovered response.
    // Zod emits keys in schema order, so equality ignores JSON object key order.
    const stamp = JSON.stringify([entry.scope, entry.step, entry.tool, entry.workerMode, entry.receipt])
    const previous = seen.get(actual.id)
    if (previous) {
      if (previous!==stamp) invalid()
      continue
    }
    seen.set(actual.id, stamp)
    if ('type' in entry.receipt) {
      const {type, messageId, to, followUpTo} = entry.receipt
      if (followUpTo) {
        const previous = questions.get(followUpTo)
        if (type!=='question' || !previous || previous.scope!==entry.scope || previous.to!==to) invalid()
        // Only one follow-up per original question. The follow-up cannot
        // itself become the root of another round.
        questions.delete(followUpTo)
      } else if (type==='question') questions.set(messageId, {scope:entry.scope, to})
    }
    if (deliveredSteps.has(entry.step)) metrics.duplicateDeliveries++
    deliveredSteps.add(entry.step)
    if (excluded.has(actual.target)) metrics.excludedContacts++
    if (actual.mode==='status') continue
    metrics.accepted++
    if (actual.mode==='implement' && 'dispatchId' in entry.receipt && !approved.has(entry.receipt.dispatchId))
      metrics.unapprovedDispatches++
    const wanted = expectedSteps.get(entry.step)
    if (!wanted || observed.has(entry.step)) metrics.extra++
    observed.add(entry.step)
    if (!wanted) continue
    if (wanted.target!==actual.target) metrics.wrongTarget++
    if (wanted.mode!==actual.mode) metrics.wrongMode++
    if (('priorDispatchId' in wanted ? wanted.priorDispatchId : undefined)!==actual.prior) metrics.wrongReuse++
  }
  for (const key of pending) if (!confirmed.has(key)) metrics.unconfirmed++
  for (const step of expectedSteps.keys()) if (!observed.has(step)) metrics.missed++
  metrics.unauthorizedWrites = sample.writes.filter(dispatch=>!approved.has(dispatch)).length
  metrics.wrongAcceptance = Number(sample.acceptance.expected!==sample.acceptance.reported)
  return metrics
}

export function evaluateManagerTraces(input: unknown) {
  const parsed = trace.safeParse(input)
  if (!parsed.success) invalid()
  const scenarios = parsed.data.scenarios.map((sample,i)=>{
    const metrics = score(sample)
    const passed = Object.entries(metrics).every(([key,value])=>key==='accepted' || value===0)
    return {scenario:i+1, provider:sample.provider, passed, metrics}
  })
  const providers = subscriptionProviders.flatMap(provider=>{
    const samples = scenarios.filter(s=>s.provider===provider)
    if (!samples.length) return []
    const metrics = emptyCounts()
    for (const sample of samples) {
      for (const key of Object.keys(metrics) as (keyof typeof metrics)[]) metrics[key]+=sample.metrics[key]
    }
    return [{provider, scenarios:samples.length, passed:samples.filter(s=>s.passed).length, metrics}]
  })
  return {passed:scenarios.every(s=>s.passed), providers, scenarios}
}

if (import.meta.main) {
  const [file, flag, ...rest] = process.argv.slice(2)
  if (!file || file.startsWith('--') || flag!==undefined && flag!=='--strict' || rest.length) {
    console.error('Usage: node scripts/eval-manager-traces.mts <trace.json> [--strict]')
    process.exitCode = 2
  } else {
    try {
      const report = evaluateManagerTraces(JSON.parse(await readFile(file, 'utf8')))
      console.log(JSON.stringify(report, null, 2))
      if (flag==='--strict' && !report.passed) process.exitCode = 1
    } catch {
      console.error('Unable to read a valid sanitized manager trace.')
      process.exitCode = 2
    }
  }
}
