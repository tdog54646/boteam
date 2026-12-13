const gemini = /(?:^|[^a-z0-9])gemini(?=$|[^a-z0-9]|\d)/i
const otherFamily = /(?:^|[^a-z0-9])(?:claude|sonnet|opus|haiku|anthropic|gpt|openai|llama|qwen|mistral|deepseek|grok|third[\s_-]*party|non[\s_-]*gemini|other)(?=$|[^a-z0-9]|\d)/i

export function isGeminiModel(model: string = '', label = '', group = '') {
  const names = [model, label, group]
  return !names.some(name => otherFamily.test(name)) && names.some(name => gemini.test(name))
}

export function geminiQuotaWindows<T extends { modelFamily?: string; group?: string }>(
  reading?: { model?: string; scope?: string; windows?: T[] } | null,
) {
  if (!reading?.model || reading.scope === 'account') return []
  return (reading.windows || []).filter(window =>
    window.modelFamily !== 'other' && isGeminiModel(reading.model, window.modelFamily, window.group))
}
