import { constants, closeSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'

const files = { soul: 'SOUL.md', memory: 'MEMORY.md' }
const limit = 128 * 1024
const changed = () => new Error('Bot 文件或目录已被替换，请检查工作区后重试。')
const digest = text => createHash('sha256').update(text).digest('hex')

export function botFolder(root, id) {
  return join(root, 'workspaces', '.bots', digest(id))
}

function directory(path) {
  try { mkdirSync(path, { mode: 0o700 }) } catch (error) { if (error.code !== 'EEXIST') throw error }
  if (!lstatSync(path).isDirectory()) throw changed()
}

function readText(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit) throw changed()
    const text = readFileSync(fd, 'utf8')
    if (Buffer.byteLength(text) > limit) throw changed()
    return text
  } finally { closeSync(fd) }
}

export function botFiles(root, id) {
  const homePath = botFolder(root, id)
  for (const path of [join(root, 'workspaces'), join(root, 'workspaces', '.bots'), homePath]) directory(path)
  const result = { homePath }
  for (const [key,name] of Object.entries(files)) {
    const path = join(homePath, name)
    try { result[key] = readText(path) }
    catch (error) {
      if (error.code !== 'ENOENT') throw error
      writeFileSync(path, '', { flag: 'wx', mode: 0o600 })
      result[key] = ''
    }
  }
  result.revision = digest(JSON.stringify([result.soul, result.memory]))
  return result
}

export function saveBotFiles(root, id, patch) {
  const current = botFiles(root, id)
  if (current.revision !== patch.revision) throw new Error('Bot 文件已在其他位置更新，请重新读取后保存。')
  const edits = Object.keys(files).filter(key => Object.hasOwn(patch,key) && patch[key] !== current[key])
  for (const key of edits) {
    if (typeof patch[key] !== 'string' || patch[key].includes('\0') || Buffer.byteLength(patch[key]) > limit)
      throw new Error('Bot 配置文件必须为 128 KB 以内的文本。')
  }
  const pending = new Map()
  try {
    for (const key of edits) {
      const tmp = join(current.homePath, '.' + randomUUID())
      writeFileSync(tmp, patch[key], { flag:'wx', mode:0o600 })
      pending.set(key,tmp)
    }
    if (botFiles(root, id).revision !== patch.revision) throw changed()
    for (const [key,tmp] of pending) { renameSync(tmp, join(current.homePath,files[key])); pending.delete(key) }
  } finally {
    for (const tmp of pending.values()) { try { unlinkSync(tmp) } catch (error) { if (error.code !== 'ENOENT') throw error } }
  }
  return botFiles(root,id)
}
