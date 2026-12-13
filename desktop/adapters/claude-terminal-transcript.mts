import { constants } from 'node:fs'
import { lstat, open, realpath, type FileHandle } from 'node:fs/promises'
import { isAbsolute, join, normalize } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { redact } from '../native.mts'
import { claudeProjectDirectories } from './claude-subagents.mts'
import { isCount, isRecord } from '../../shared/guards.mts'

interface TranscriptOptions {cwd: string; legacyBotCwd?: string; session: string}
export interface ClaudeTerminalAttachment {mediaType: string; data: string}
export interface ClaudeTerminalRecord {
  uuid: string
  role: 'user' | 'assistant'
  text: string
  timestamp: string
  images?: ClaudeTerminalAttachment[]
  documents?: ClaudeTerminalAttachment[]
  messageId?: string
  blockIndex?: number
}

const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i
const imageTypes = new Set(['image/png','image/jpeg','image/gif','image/webp'])
const attachmentLimit = 32 * 1024 * 1024

// Only open the main transcript for the bound account + project + session.
// The reader takes ownership of the handle so stat/read refer to the same inode.
export async function openClaudeTerminalTranscript({source,cwd,legacyBotCwd,session}: TranscriptOptions & {source: string}) {
  if (!uuid.test(session) || !source || !cwd || !isAbsolute(source) || !isAbsolute(cwd)) return null
  const directories = await claudeProjectDirectories(source,cwd,legacyBotCwd).catch(() => [])
  for (const directory of directories) {
    const file = join(directory,session + '.jsonl')
    let handle: FileHandle | undefined
    try {
      if (await realpath(file) !== file) continue
      const expected = await lstat(file)
      if (!expected.isFile() || expected.nlink !== 1) continue
      handle = await open(file,constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      const actual = await handle.stat()
      if (actual.isFile() && actual.nlink === 1 && actual.dev === expected.dev &&
          actual.ino === expected.ino && await realpath(file) === file) return handle
    } catch { /* Claude may not have created this file yet. */ }
    await handle?.close().catch(() => {})
  }
  return null
}

function commandText(text: string) {
  // Claude stores /skills and local slash commands in different row types.
  // The element order also differs across supported CLI versions.
  const value = text.trim()
  if (value.startsWith('<command-name>') || value.startsWith('<command-message>')) {
    const name = /<command-name>(\/[\w.:@/-]+)<\/command-name>/.exec(value)?.[1]
    if (!name) return ''
    const args = /<command-args>([\s\S]*)<\/command-args>\s*$/.exec(value)?.[1]?.trim()
    return args ? name + ' ' + args : name
  }
  const shell = /^<bash-input>([\s\S]*)<\/bash-input>$/.exec(value)
  return shell ? '!' + shell[1] : null
}

function visibleUserText(content: unknown, row: Record<string, unknown>) {
  const blocks: unknown = typeof content === 'string' ? [{type:'text',text:content}] : content
  if (!Array.isArray(blocks) || blocks.some(block => block?.type === 'tool_result')) return ''
  let images = 0, documents = 0
  const parts: string[] = []
  for (const block of blocks) {
    if (!isRecord(block)) continue
    if (block.type === 'image') images++
    else if (block?.type === 'document') documents++
    else if (block?.type === 'text' && typeof block.text === 'string') {
      const text = block.text.trim()
      if (!text || /^<(?:bash-std(?:out|err)|local-command-(?:caveat|stdout|stderr)|task-notification|teammate-message)>/i.test(text)) continue
      const visible = commandText(text) ?? stripReminders(block.text)
      if (visible.trim()) parts.push(visible)
    }
  }
  // Claude's TUI may already place [Image #N] in the typed text. Preserve
  // those positions even when the session retained only paste identifiers.
  if (Array.isArray(row.imagePasteIds)) {
    const ids = new Set(row.imagePasteIds.filter(isCount))
    images = Math.max(images,ids.size)
    for (const part of parts) {
      for (const match of part.matchAll(/\[Image #(\d+)\]/g)) {
        if (ids.delete(Number(match[1]))) images--
      }
    }
  }
  const labels: string[] = []
  if (images) labels.push(images === 1 ? '[图片]' : '[图片 × ' + images + ']')
  if (documents) labels.push(documents === 1 ? '[文档]' : '[文档 × ' + documents + ']')
  if (labels.length) parts.push(labels.join(' '))
  return parts.join('\n\n')
}

function stripReminders(text: string) {
  return text.replace(/<system-reminder>[\s\S]*?(?:<\/system-reminder>|$)/gi,'')
}

function displayText(text: string) {
  return redact(stripVTControlCharacters(text)
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g,'')
    .replace(/(\b[\w-]{0,80}(?:password|passwd|[_-]token|[_-]secret)\s*[:=]\s*)(?:"[^"\n]*"|'[^'\n]*'|[^\s,'"}&]+)/gi,'$1[已隐藏]')
    .replace(/([?&](?:code|state)=)[^\s"'&#]+/gi,'$1[已隐藏]'))
}

// allowUnmarked is only for new bytes written during a known terminal launch.
// Mixed historical files must explicitly identify a TUI row ('cli'). Native
// print/stream-json runs write 'sdk-cli', including the assistant's responses.
export function parseClaudeTerminalRecord(row: unknown,
  {session,cwd,legacyBotCwd,allowUnmarked=false}: TranscriptOptions & {allowUnmarked?: boolean}): ClaudeTerminalRecord | null {
  if (!isRecord(row)) return null
  const rowCwd = row.cwd
  if (!uuid.test(session) || row.sessionId !== session || typeof row.uuid !== 'string' || !uuid.test(row.uuid) ||
      (row.entrypoint !== 'cli' && !(allowUnmarked && row.entrypoint == null)) ||
      (cwd && (typeof rowCwd !== 'string' || ![cwd,legacyBotCwd].some(dir => dir && normalize(dir) === normalize(rowCwd)))) ||
      row.isMeta || row.isSidechain || row.isSynthetic || row.isReplay || row.isCompactSummary ||
      row.isApiErrorMessage || row.error || row.agentId || row.parentToolUseId || row.parent_tool_use_id ||
      row.toolUseResult != null || row.sourceToolAssistantUUID ||
      (row.origin && (!isRecord(row.origin) || row.origin.kind !== 'human')) || row.promptSource === 'sdk' ||
      (row.turnOrigin && row.turnOrigin !== 'human')) return null
  if (typeof row.timestamp !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(row.timestamp)) return null
  const time = Date.parse(row.timestamp)
  if (!Number.isFinite(time)) return null

  const message = isRecord(row.message) ? row.message : undefined
  let role: ClaudeTerminalRecord['role'], text: string | null
  if (row.type === 'system' && row.subtype === 'local_command' && typeof row.content === 'string') {
    role = 'user'
    text = commandText(row.content)
  } else {
    if ((row.type !== 'user' && row.type !== 'assistant') || message?.role !== row.type) return null
    role = row.type
    const content = message.content
    if (role === 'user') text = visibleUserText(content,row)
    else {
      if (message.model === '<synthetic>') return null
      text = typeof content === 'string' ? stripReminders(content) : Array.isArray(content)
        ? content.filter((block): block is {text: string} => isRecord(block) && block.type === 'text' && typeof block.text === 'string')
          .map(block => stripReminders(block.text)).filter(part => part.trim()).join('\n\n') : ''
    }
  }
  text = text && displayText(text)
  if (!text?.trim()) return null
  const result: ClaudeTerminalRecord = {uuid:row.uuid,role,text,timestamp:new Date(time).toISOString()}
  if (role === 'user' && Array.isArray(message?.content)) {
    const images: ClaudeTerminalAttachment[] = [], documents: ClaudeTerminalAttachment[] = []
    for (const block of message.content) {
      if (!isRecord(block)) continue
      const source = block.source
      if (!isRecord(source) || source.type !== 'base64' || typeof source.media_type !== 'string') continue
      let target: ClaudeTerminalAttachment[]
      if (block.type === 'image' && imageTypes.has(source.media_type)) target = images
      else if (block.type === 'document' && source.media_type === 'application/pdf') target = documents
      else continue
      const {data} = source
      if (typeof data !== 'string' || !data.length || data.length > Math.ceil(attachmentLimit / 3) * 4 ||
          data.length % 4 || !/^[a-zA-Z\d+/]+={0,2}$/.test(data)) continue
      const bytes = data.length / 4 * 3 - (data.endsWith('==') ? 2 : Number(data.endsWith('=')))
      if (bytes > attachmentLimit) continue
      target.push({mediaType:source.media_type,data})
      if (images.length + documents.length === 32) break
    }
    if (images.length) result.images = images
    if (documents.length) result.documents = documents
  }
  if (role === 'assistant' && typeof message?.id === 'string' && /^[\w.-]{1,200}$/.test(message.id)) {
    result.messageId = message.id
    if (isCount(row.apiBlockIndex)) result.blockIndex = row.apiBlockIndex
  }
  return result
}
