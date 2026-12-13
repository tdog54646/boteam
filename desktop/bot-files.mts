import type { BotFilePatch, BotFiles, BotProfileText } from './bot-types.mts'
import { constants, closeSync, fstatSync, openSync, readSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { withPrivateWrites } from './private-files.mts'

const files = { soul: 'SOUL.md', memory: 'MEMORY.md' }
const profileKeys = Object.keys(files) as (keyof BotProfileText)[]
const limit = 128 * 1024
export { files as profileNames, profileKeys, limit as profileByteLimit }
const changed = () => new Error('Bot 文件或目录已被替换，请检查工作区后重试。')
const digest = (text: string) => createHash('sha256').update(text).digest('hex')

// Backups need the original bytes, including files saved by a non-UTF-8 editor.
export function readProfileBytes(path: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit) throw changed()
    const bytes = Buffer.allocUnsafe(stat.size)
    let offset = 0
    while (offset < bytes.length) {
      const n = readSync(fd, bytes, offset, bytes.length - offset, null)
      if (!n) throw changed()
      offset += n
    }
    const after = fstatSync(fd)
    if (after.size !== stat.size || after.ctimeMs !== stat.ctimeMs || after.mtimeMs !== stat.mtimeMs || after.nlink !== 1) throw changed()
    return bytes
  } finally { closeSync(fd) }
}

export function profileRevision({soul,memory}: BotProfileText) {
  return digest(JSON.stringify([soul,memory]))
}

export function botFiles(homePath: string): BotFiles {
  const result = { homePath, soul: '', memory: '', revision: '' }
  for (const key of profileKeys) {
    const name = files[key]
    const text = readProfileBytes(join(homePath,name)).toString('utf8')
    if (Buffer.byteLength(text) > limit) throw changed()
    result[key] = text
  }
  result.revision = profileRevision(result)
  return result
}

function validateBotFileText(text: unknown): asserts text is string {
  if (typeof text !== 'string' || text.includes('\0') || Buffer.byteLength(text) > limit)
    throw new Error('Bot 配置文件必须为 128 KB 以内的文本。')
}

export function saveBotFiles(homePath: string, patch: BotFilePatch) {
  const current = botFiles(homePath)
  if (current.revision !== patch.revision) throw new Error('Bot 文件已在其他位置更新，请重新读取后保存。')
  const [first, second] = profileKeys.flatMap(key => {
    if (!Object.hasOwn(patch,key)) return []
    const text = patch[key]
    if (text === current[key]) return []
    validateBotFileText(text)
    return [{key,text}]
  })
  if (!first) return current
  withPrivateWrites(stage => {
    const path = join(homePath, files[first.key])
    const publish = stage(path, first.text)
    // Prepare rollback before publishing anything, even on a nearly full volume.
    const next = second && {
      key: second.key,
      finish: stage(join(homePath, files[second.key]), second.text),
      restore: stage(path, readProfileBytes(path)),
    }
    if (botFiles(homePath).revision !== patch.revision) throw changed()
    const stillOurs = publish()
    if (!next) return
    try {
      // Another editor may have saved either file during the first rename.
      const observed = botFiles(homePath)
      if (!stillOurs() || observed[first.key] !== first.text || observed[next.key] !== current[next.key]) throw changed()
      next.finish()
    } catch (error) {
      try {
        if (stillOurs() && readProfileBytes(path).equals(Buffer.from(first.text))) next.restore()
      } catch (rollbackError) { if (error instanceof Error) error.cause = rollbackError }
      throw error
    }
  })
  return botFiles(homePath)
}

// The Files tab presents a per-file revision; the settings editor versions the pair.
export function saveBotProfileDocument(homePath: string, name: string, {content, revision}: { content: string, revision?: string }, save: (patch: BotFilePatch) => unknown = patch=>saveBotFiles(homePath,patch)) {
  const key = profileKeys.find(key => files[key].toLowerCase() === name.toLowerCase())
  if (!key) return null
  const current = botFiles(homePath)
  if (!revision || digest(current[key]) !== revision)
    throw new Error('文件已被修改，请重新打开后保存。')
  save({[key]:content,revision:current.revision})
  return {path:files[key], revision:digest(content)}
}
