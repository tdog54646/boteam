import type { Attachment, Message, Task } from './renderer-models.mts'

type SourceFile = Pick<Attachment, 'id' | 'name' | 'kind'>
type SourceMessage = Pick<Message, 'id' | 'text'> & { attachments: SourceFile[] }
type SourceTask = Pick<Task, 'id' | 'messageId' | 'events'>
export interface Source {
  id: string
  title: string
  kind: 'file' | 'folder' | 'url' | 'search'
  url?: string
  messageId: string | null
}

export function conversationSources(
  messages: Iterable<SourceMessage>,
  tasks: Iterable<SourceTask>,
  drafts: SourceFile[],
  searchLabel: string
) {
  const sources = new Map<string, Source>()
  const addFile = (file: SourceFile, messageId: string | null) =>
    sources.set(file.id, {
      id: file.id,
      title: file.name,
      kind: file.kind === 'folder' ? 'folder' : 'file',
      messageId,
    })
  function addUrl(raw: string, messageId: string | null) {
    try {
      const url = new URL(raw)
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return
      sources.set(url.href, {
        id: url.href,
        kind: 'url',
        title: url.host + url.pathname + url.search,
        url: url.href,
        messageId,
      })
    } catch {
      /* Plain text may end in an incomplete address. */
    }
  }
  for (const message of messages) {
    for (const file of message.attachments || []) addFile(file, message.id)
    for (const match of message.text?.matchAll(/https?:\/\/[^\s<>"'\u3000-\u303f\uff00-\uffef\])]+/gi) || []) {
      addUrl(match[0].replace(/[.,;:!?]+$/, ''), message.id)
    }
  }
  for (const task of tasks) {
    for (const [index, event] of (task.events || []).entries()) {
      if (event.source?.url) addUrl(event.source.url, task.messageId)
      else if (event.source || ['搜索网页', 'WebSearch', 'WebFetch'].includes(event.text || '')) {
        const id = task.id + '/' + index
        sources.set(id, { id, kind: 'search', title: event.source?.title || searchLabel, messageId: task.messageId })
      }
    }
  }
  for (const file of drafts) addFile(file, null)
  return [...sources.values()].reverse()
}
