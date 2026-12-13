import type { Clipboard } from 'electron'

// Serialize secret writes and expiry. A failed replacement must not cancel
// expiry of the previous secret, and user clipboard changes must survive.
export function secretClipboard(clipboard: Clipboard) {
  let timer: NodeJS.Timeout | undefined
  let copied: string | null = null
  let work = Promise.resolve()

  function clear(expired?: NodeJS.Timeout) {
    work = work.catch(() => {}).then(async () => {
      if (expired && expired !== timer) return
      clearTimeout(timer)
      timer = undefined
      if (copied && await clipboard.readText() === copied) await clipboard.clear()
      copied = null
    })
    return work
  }

  async function copy(text: string) {
    if (typeof text !== 'string' || !text || text.length > 16384) throw new Error('复制内容无效。')
    work = work.catch(() => {}).then(async () => {
      await clipboard.writeText(text)
      clearTimeout(timer)
      copied = text
      const expiry = setTimeout(() => void clear(expiry).catch(() => {}), 60_000)
      timer = expiry
    })
    await work
    return true
  }
  return {copy, clear}
}
