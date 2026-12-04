export const TOOL_OUTPUT_MAX_CHARS = 20_000

export function pageOfText(text, offset = 0) {
  const start = Math.min(offset, text.length)
  let end = Math.min(text.length, start + 16_000)
  if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end--
  return {text: text.slice(start, end), total: text.length, ...(end < text.length && {nextOffset: end})}
}

export const parseGoogleJson = schema => body => {
  const answer = schema.safeParse(body)
  if (!answer.success) throw new Error('Google 返回了无法识别的文件响应。')
  return answer.data
}
