import { randomUUID } from 'node:crypto'
import {
  closeSync, fstatSync, fsyncSync, lstatSync, openSync, renameSync, unlinkSync, writeFileSync,
  type Stats,
} from 'node:fs'

function matches(path: string, saved: Stats) {
  const file = lstatSync(path, { throwIfNoEntry: false })
  return !!file?.isFile() && file.nlink === 1 && file.dev === saved.dev && file.ino === saved.ino
}

// Register ownership immediately after exclusive creation. Even a partial write
// needs cleanup. Only unpublished files still owned by this call can be removed.
type FileContent = string | Uint8Array
type Stage = (path: string, content: FileContent, flush?: boolean) => () => () => boolean
export function withPrivateWrites<T>(action: (stage: Stage) => T) {
  const pending = new Map<string, Stats>()
  function stage(path: string, content: FileContent, flush = false) {
    const tmp = path + '.' + randomUUID()
    const fd = openSync(tmp, 'wx', 0o600)
    try {
      const file = fstatSync(fd)
      pending.set(tmp, file)
      writeFileSync(fd, content)
      if (flush) fsyncSync(fd)
      return () => {
        if (!matches(tmp, file)) throw new Error('暂存文件已被替换，请重试。')
        renameSync(tmp, path)
        pending.delete(tmp)
        return () => matches(path, file)
      }
    } finally { closeSync(fd) }
  }

  try { return action(stage) }
  finally {
    for (const [tmp, file] of pending) {
      try { if (matches(tmp, file)) unlinkSync(tmp) }
      catch { /* Keep the original write or validation error. */ }
    }
  }
}

export function replacePrivateFile(path: string, content: FileContent, { flush, verify }: {flush?: boolean; verify?: () => void} = {}) {
  withPrivateWrites(stage => {
    const publish = stage(path, content, flush)
    verify?.()
    publish()
  })
}
