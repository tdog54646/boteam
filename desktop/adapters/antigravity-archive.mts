import { constants } from 'node:fs'
import { lstat, open, realpath, type FileHandle } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { isCount, isErrorCode, isRecord } from '../../shared/guards.mts'

export interface ArchiveTool {name: string; args?: Record<string, unknown>}
export interface ArchiveStep {
  step_index: number
  type?: string
  source?: string
  status?: string
  model?: string
  content?: string
  tool_calls?: ArchiveTool[]
  _full?: boolean
  input_tokens?: number
  cache_read_tokens?: number
  cache_creation_tokens?: number
  output_tokens?: number
}

export async function resolveCliDir(home: string) {
  const profile = await lstat(home)
  if (!profile.isDirectory() || profile.uid !== process.getuid?.() || profile.mode & 0o077)
    throw new Error('Unexpected native profile')
  return join(await realpath(home), '.gemini', 'antigravity-cli')
}

async function ownedFile(path: string) {
  const info = await lstat(path)
  if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid?.() || await realpath(path) !== path)
    throw new Error('Unexpected native archive path')
  return info
}

export async function openArchiveDb(path: string) {
  await ownedFile(path)
  for (const suffix of ['-wal', '-shm', '-journal']) {
    await ownedFile(path + suffix).catch((error: unknown) => { if (!isErrorCode(error, 'ENOENT')) throw error })
  }
  return new DatabaseSync(path, { readOnly: true })
}

function isStep(value: unknown): value is ArchiveStep {
  return isRecord(value) && isCount(value.step_index)
}

// Metrics and subagents must enforce identical ownership and inode checks. Both
// tolerate an incomplete last JSONL line while the native writer is still active.
export async function readArchive(path: string, maxBytes: number, isFull = false) {
  const empty: {steps: ArchiveStep[]; revision: string} = {steps: [], revision: ''}
  let file: FileHandle | undefined
  try {
    const expected = await ownedFile(path)
    if (expected.size > maxBytes) return empty
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const current = await file.stat()
    if (current.dev !== expected.dev || current.ino !== expected.ino || current.nlink !== 1 ||
        current.size > maxBytes || !current.isFile()) return empty
    const buffer = Buffer.alloc(current.size)
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0)
    const steps = buffer.toString('utf8', 0, bytesRead).split('\n').flatMap(line => {
      try {
        const step: unknown = JSON.parse(line)
        if (!isStep(step)) return []
        if (isFull) step._full = true
        return [step]
      } catch { return [] }
    })
    return { steps, revision: `${current.mtimeMs}:${bytesRead}` }
  } catch { return empty }
  finally { await file?.close().catch(() => {}) }
}
