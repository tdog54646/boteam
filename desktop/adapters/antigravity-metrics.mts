import { isSafeInteger } from '../../shared/guards.mts'
import { join } from 'node:path'
import type { TurnMetrics, TurnStats } from './types.mts'
import type { AcpUsage } from './acp-types.mts'
import { openArchiveDb, readArchive, resolveCliDir } from './antigravity-archive.mts'
import { uuid } from './antigravity-profile.mts'
import { disjointTurnMetrics, turnMetrics } from './usage.mts'
import { antigravityLocationReason } from '../../shared/antigravity-errors.mts'

const maxTranscriptBytes = 8 * 1024 * 1024
const plannerStepType = 15

function decodeVarint(buf: Buffer, offset: number) {
  let result = 0n
  let shift = 0n
  let pos = offset
  while (pos < buf.length) {
    const byte = BigInt(buf.readUInt8(pos++))
    result |= (byte & 0x7fn) << shift
    if ((byte & 0x80n) === 0n) return { value: Number(result), next: pos }
    shift += 7n
    if (shift > 70n) break
  }
  return null
}

function parseProtoFields(buf: Buffer) {
  const fields: Record<number, Buffer | number> = {}
  let pos = 0
  while (pos < buf.length) {
    const tag = decodeVarint(buf, pos)
    if (!tag || tag.value === 0) break
    pos = tag.next
    const field = tag.value >> 3
    const wire = tag.value & 7
    if (wire === 0) {
      const v = decodeVarint(buf, pos)
      if (!v) break
      pos = v.next
      fields[field] = v.value
    } else if (wire === 1) {
      if (pos + 8 > buf.length) break
      pos += 8
    } else if (wire === 5) {
      if (pos + 4 > buf.length) break
      pos += 4
    } else if (wire === 2) {
      const len = decodeVarint(buf, pos)
      if (!len || len.next + len.value > buf.length) break
      pos = len.next
      fields[field] = buf.subarray(pos, pos + len.value)
      pos += len.value
    } else {
      break
    }
  }
  return fields
}

function protoTimestampMs(buf: unknown) {
  if (!Buffer.isBuffer(buf) && !(buf instanceof Uint8Array)) return null
  const fields = parseProtoFields(Buffer.from(buf))
  if (!isSafeInteger(fields[1]) || fields[1] <= 0) return null
  const nanos = isSafeInteger(fields[2]) && fields[2] >= 0 ? fields[2] : 0
  return fields[1] * 1000 + Math.round(nanos / 1e6)
}

function openConversationDb(directory: string, sessionId: string) {
  return openArchiveDb(join(directory, 'conversations', sessionId + '.db'))
}

export async function readAntigravityStepWatermark(home: string, sessionId: string) {
  if (!uuid.test(sessionId)) return -1
  try {
    const directory = await resolveCliDir(home)
    try {
      const db = await openConversationDb(directory, sessionId)
      try {
        const row = db.prepare('SELECT max(idx) AS maxIdx FROM steps').get()
        if (isSafeInteger(row?.maxIdx)) return row.maxIdx
      } finally {
        db.close()
      }
    } catch {
      // Older CLI versions may have only a JSONL transcript.
    }
    const steps = await readTranscriptPlannerSteps(directory, sessionId, -1)
    return steps.reduce((idx, step) => Math.max(idx, step.step_index), -1)
  } catch {
    return -1
  }
}

// agy stores a provider refusal in an ERROR_MESSAGE step (17), while a model
// quoting the identical diagnostic writes it in a PLANNER_RESPONSE step (15).
export async function readAntigravityLocationFailure(home: string, sessionId: string, afterIdx: number) {
  if (!uuid.test(sessionId)) return
  let db: Awaited<ReturnType<typeof openConversationDb>> | undefined
  try {
    db = await openConversationDb(await resolveCliDir(home), sessionId)
    const row = db.prepare(`SELECT step_type, instr(step_payload, CAST(? AS BLOB)) AS hasReason
      FROM steps WHERE idx > ? AND step_type IN (14,15,17) ORDER BY idx DESC LIMIT 1`).get(antigravityLocationReason, afterIdx)
    if (row?.hasReason) {
      if (row.step_type === 17) return true
      if (row.step_type === plannerStepType) return false
    }
  } catch { /* The native archive may still be flushing, or may use a different schema. */ }
  finally { db?.close() }
  return undefined
}

async function readTranscriptPlannerSteps(directory: string, sessionId: string, afterIdx: number) {
  const path = join(directory, 'brain', sessionId, '.system_generated', 'logs', 'transcript.jsonl')
  const {steps} = await readArchive(path, maxTranscriptBytes)
  return steps.filter(step => step.type === 'PLANNER_RESPONSE' && step.step_index > afterIdx)
}

export async function readAntigravityTurnMetrics(
  home: string,
  sessionId: string,
  afterIdx = -1,
  fallbackDurationMs = 0,
  fallbackModel = '',
): Promise<TurnMetrics | TurnStats | undefined> {
  if (!uuid.test(sessionId)) return
  try {
    const directory = await resolveCliDir(home)
    let uncachedInputTokens = 0
    let cachedInputTokens = 0
    let cacheCreationTokens = 0
    let outputTokens = 0
    let reasoningTokens = 0
    let durationMs = 0
    let model = fallbackModel
    const plannerSteps = new Set<number>()
    const stepsWithUsage = new Set<number>()
    const stepsWithCache = new Set<number>()
    let timedSteps = 0

    try {
      const db = await openConversationDb(directory, sessionId)
      try {
        const rows = db
          .prepare(
            'SELECT idx, metadata FROM steps WHERE idx > ? AND step_type = ? ORDER BY idx',
          )
          .all(afterIdx, plannerStepType)
        for (const row of rows) {
          if (!isSafeInteger(row.idx)) continue
          plannerSteps.add(row.idx)
          if (!(row.metadata instanceof Uint8Array)) continue
          const meta = parseProtoFields(Buffer.from(row.metadata))
          const usageBuf = meta[9]
          const usage: Record<number, number | Buffer> =
            Buffer.isBuffer(usageBuf)
              ? parseProtoFields(Buffer.from(usageBuf))
              : {}
          const stepIn = isSafeInteger(usage[2]) ? usage[2] : 0
          const stepOut = isSafeInteger(usage[3]) ? usage[3] : 0
          const stepCreate = isSafeInteger(usage[4]) ? usage[4] : 0
          const stepCache = isSafeInteger(usage[5]) ? usage[5] : 0
          if (isSafeInteger(usage[5]) && usage[5] >= 0) stepsWithCache.add(row.idx)
          const stepThink = isSafeInteger(usage[10]) ? usage[10] : 0
          if (stepIn > 0 || stepOut > 0 || stepCache > 0 || stepCreate > 0) {
            uncachedInputTokens += stepIn
            outputTokens += stepOut
            cacheCreationTokens += stepCreate
            cachedInputTokens += stepCache
            reasoningTokens += stepThink
            stepsWithUsage.add(row.idx)
          }
          const startMs = protoTimestampMs(meta[1])
          const endMs = protoTimestampMs(meta[7])
          if (startMs !== null && endMs !== null && endMs > startMs) {
            durationMs += endMs - startMs
            timedSteps++
          }
        }
      } finally {
        db.close()
      }
    } catch {
      // Native conversation SQLite may be unavailable in older builds; check transcript.jsonl next.
    }

    const transcriptSteps = await readTranscriptPlannerSteps(directory, sessionId, afterIdx)
    for (const step of transcriptSteps) {
      plannerSteps.add(step.step_index)
      if (typeof step.model === 'string' && step.model) model = step.model
      if (!stepsWithCache.has(step.step_index) && isSafeInteger(step.cache_read_tokens) && step.cache_read_tokens >= 0) {
        stepsWithCache.add(step.step_index)
        cachedInputTokens += step.cache_read_tokens
      }
      if (stepsWithUsage.has(step.step_index)) continue
      stepsWithUsage.add(step.step_index)
      uncachedInputTokens += isSafeInteger(step.input_tokens) ? step.input_tokens : 0
      cacheCreationTokens += isSafeInteger(step.cache_creation_tokens) ? step.cache_creation_tokens : 0
      outputTokens += isSafeInteger(step.output_tokens) ? step.output_tokens : 0
    }

    if (!plannerSteps.size) return
    const hasModelTime = timedSteps === plannerSteps.size
    const metrics = disjointTurnMetrics({
      uncachedInputTokens,
      cachedInputTokens,
      cacheReported: stepsWithCache.size === plannerSteps.size,
      cacheCreationTokens,
      outputTokens,
      reasoningTokens,
      durationMs: hasModelTime ? durationMs : fallbackDurationMs,
    })
    return {
      ...metrics,
      ...(model && { model }),
      steps: plannerSteps.size,
      ...(hasModelTime && { modelTimeMs: durationMs }),
    }
  } catch {
    return
  }
}

export function usageUpdateMetrics(update: (AcpUsage & {_meta?: AcpUsage}) | null | undefined, durationMs: number,
  model?: string, previousPrompts?: TurnMetrics | null) {
  if (!update || typeof update !== 'object') return
  const meta = update._meta && typeof update._meta === 'object' ? update._meta : update
  const uncached =
    meta.uncachedInputTokens ?? meta.input_tokens ?? meta.inputTokens
  const cached =
    meta.cachedInputTokens ?? meta.cache_read_tokens ?? meta.cacheReadInputTokens ?? meta.cachedTokens
  const created =
    meta.cacheCreationTokens ?? meta.cache_creation_tokens ?? meta.cacheCreationInputTokens ?? 0
  const output = meta.outputTokens ?? meta.output_tokens
  const reasoning = meta.reasoningTokens ?? meta.thinking_tokens ?? meta.reasoningOutputTokens ?? 0
  if (!isSafeInteger(uncached) && !isSafeInteger(output) && !isSafeInteger(cached)) {
    return
  }
  const reportedDuration = isSafeInteger(meta.durationMs) && meta.durationMs > 0
  const metrics = disjointTurnMetrics({
    uncachedInputTokens: uncached || 0,
    cachedInputTokens: cached,
    cacheCreationTokens: created || 0,
    outputTokens: output || 0,
    reasoningTokens: reasoning || 0,
    durationMs: reportedDuration ? meta.durationMs : durationMs,
    model,
  })
  if (!previousPrompts || !metrics) return metrics
  return turnMetrics({
    totalInputTokens: previousPrompts.inputTokens + metrics.inputTokens,
    cachedInputTokens: previousPrompts.cachedInputTokens + metrics.cachedInputTokens,
    cacheReported: (previousPrompts.inputTokens === 0 || previousPrompts.cacheHitPercent !== null)
      && (metrics.inputTokens === 0 || metrics.cacheHitPercent !== null),
    cacheCreationTokens: previousPrompts.cacheCreationTokens + metrics.cacheCreationTokens,
    outputTokens: previousPrompts.outputTokens + metrics.outputTokens,
    reasoningTokens: previousPrompts.reasoningTokens + metrics.reasoningTokens,
    durationMs: reportedDuration ? previousPrompts.durationMs + metrics.durationMs : durationMs,
    model,
  })
}
