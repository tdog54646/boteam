import { isCount } from '../../shared/guards.mts'
import type { AgentAttachment, ContextUsage, InlineImage, TurnMetrics } from './types.mts'
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { basename, isAbsolute } from 'node:path'

interface TokenCounts {
  totalInputTokens?: number
  uncachedInputTokens?: number
  cachedInputTokens?: number
  cacheReported?: boolean
  cacheCreationTokens?: number
  outputTokens?: number
  reasoningTokens?: number
  durationMs?: number
  model?: string
}
export interface TokenBreakdown {
  inputTokens?: number
  outputTokens?: number
  cachedInputTokens?: number
  cacheWriteInputTokens?: number
  reasoningOutputTokens?: number
  totalTokens?: number
}

const inputOverflow = [
  /\b(?:prompt|input)(?: (?:text|size|length))? (?:is |was )?too (?:long|large)\b/i,
  /\b(?:context (?:length|window)|(?:input|prompt) token limit)(?: has been| was| is)? (?:exceeded|exhausted|full)\b/i,
  /\bexceed(?:s|ed)? (?:the |its )?(?:model['’]s )?(?:maximum |max )?context (?:length|window)\b/i,
  /\bmaximum context length is [\d,]+ tokens\b/i,
  /\binput token count\b[^\n]{0,80}\bexceeds? the maximum number of tokens\b/i,
]

export function inputWindowError(message: unknown, nativeCode?: unknown) {
  const text = typeof message === 'string' ? message.replace(/[_-]/g, ' ') : ''
  const rateLimit = /\brate limit|\bquota\b|\bper (?:second|minute|hour|day)\b|\btpm\b/i.test(text)
  if (nativeCode === 'contextWindowExceeded' || (!rateLimit && inputOverflow.some(pattern => pattern.test(text)))) {
    return new Error('本次输入超过模型的上下文窗口，请缩短问题、引用或附件内容后重试。')
  }
  return undefined
}

export function contextUsage(used: unknown, limit: unknown, model?: unknown): ContextUsage | undefined {
  if (!isCount(used) || !isCount(limit) || limit <= 0) return
  return { used, limit, ...(typeof model === 'string' && model && { model }) }
}

function nonNegativeInt(value: unknown) {
  return isCount(value) ? value : 0
}

export function turnMetrics({
  totalInputTokens = 0,
  cachedInputTokens,
  cacheReported = isCount(cachedInputTokens),
  cacheCreationTokens = 0,
  outputTokens = 0,
  reasoningTokens = 0,
  durationMs = 0,
  model,
}: TokenCounts = {}): TurnMetrics | undefined {
  const cached = nonNegativeInt(cachedInputTokens)
  const created = nonNegativeInt(cacheCreationTokens)
  const input = Math.max(nonNegativeInt(totalInputTokens), cached + created)
  const output = nonNegativeInt(outputTokens)
  const reasoning = Math.min(nonNegativeInt(reasoningTokens), output || nonNegativeInt(reasoningTokens))
  const duration = nonNegativeInt(durationMs)
  if (input <= 0 && output <= 0) return
  const tokensPerSecond =
    output > 0 && duration > 0 ? Math.round((output / (duration / 1000)) * 10) / 10 : null
  const cacheHitPercent =
    input > 0 && cacheReported ? Math.round((cached / input) * 1000) / 10 : null
  return {
    inputTokens: input,
    cachedInputTokens: cached,
    cacheCreationTokens: created,
    outputTokens: output,
    reasoningTokens: reasoning,
    durationMs: duration,
    tokensPerSecond,
    cacheHitPercent,
    ...(typeof model === 'string' && model && { model }),
  }
}

// OpenAI / Codex TokenUsageBreakdown: inputTokens includes cachedInputTokens
// unless totalTokens proves the breakdown was reported in disjoint buckets.
export function inclusiveTurnMetrics(breakdown: TokenBreakdown | undefined, durationMs?: number, model?: string) {
  if (
    !breakdown ||
    (!Number.isSafeInteger(breakdown.inputTokens) && !Number.isSafeInteger(breakdown.outputTokens))
  )
    return
  const rawInput = nonNegativeInt(breakdown.inputTokens)
  const cached = nonNegativeInt(breakdown.cachedInputTokens)
  const created = nonNegativeInt(breakdown.cacheWriteInputTokens)
  const output = nonNegativeInt(breakdown.outputTokens)
  const reasoning = nonNegativeInt(breakdown.reasoningOutputTokens)
  const total = nonNegativeInt(breakdown.totalTokens)
  const disjoint = cached > 0 && total >= rawInput + cached + output && rawInput + output < total
  const totalInputTokens = disjoint ? rawInput + cached + created : Math.max(rawInput, cached + created)
  return turnMetrics({
    totalInputTokens,
    cachedInputTokens: breakdown.cachedInputTokens,
    cacheCreationTokens: created,
    outputTokens: output,
    reasoningTokens: reasoning,
    durationMs,
    model,
  })
}

// Anthropic / Antigravity ModelUsageStats: uncached input, cache creation,
// and cache read tokens are reported as disjoint buckets.
export function disjointTurnMetrics(
  {
    uncachedInputTokens = 0,
    cachedInputTokens,
    cacheReported,
    cacheCreationTokens = 0,
    outputTokens = 0,
    reasoningTokens = 0,
    durationMs = 0,
    model,
  }: TokenCounts = {},
) {
  const uncached = nonNegativeInt(uncachedInputTokens)
  const cached = nonNegativeInt(cachedInputTokens)
  const created = nonNegativeInt(cacheCreationTokens)
  return turnMetrics({
    totalInputTokens: uncached + cached + created,
    cachedInputTokens,
    cacheReported,
    cacheCreationTokens: created,
    outputTokens,
    reasoningTokens,
    durationMs,
    model,
  })
}

export { quotaWindow } from '../../services/claude-gateway/rate-limits.mts'

const imageTypes = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])

// These paths refer to snapshots staged by the main process. Other attachments
// are still available through the user prompt's compact file manifest.
export function imageSnapshots(attachments: AgentAttachment[] = []) {
  return attachments.filter(
    (a) => a && typeof a.path === 'string' && isAbsolute(a.path) && imageTypes.has(a.mimeType),
  )
}

export async function inlineImages(attachments?: AgentAttachment[], { provider }: {provider?: string} = {}): Promise<InlineImage[]> {
  const images: InlineImage[] = []
  // Claude Code resizes image blocks itself, before sending them to the model.
  // Bound the in-memory stdin frame (96 MiB of source images is 128 MiB in base64).
  const claude = provider === 'claude'
  const maxTotalBytes = (claude ? 96 : 15) * 1024 * 1024
  let bytes = 0
  for (const { path, mimeType } of imageSnapshots(attachments)) {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const info = await file.stat()
      if (!info.isFile() || !info.size) continue
      if (bytes + info.size > maxTotalBytes || (!claude && info.size > 5 * 1024 * 1024)) {
        if (claude)
          throw new Error('添加「' + basename(path) + '」后，本条消息的图片原文件合计超过 96 MiB。请压缩图片或分开发送。')
        continue
      }
      images.push({ type: 'image', mimeType, data: await file.readFile('base64') })
      bytes += info.size
    } finally {
      await file.close()
    }
  }
  return images
}
