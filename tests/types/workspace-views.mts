import type { Invoke, CommandResult } from '../../shared/ipc.mts'
import type { WorkspaceSnapshot } from '../../shared/renderer-models.mts'

declare const invoke: Invoke
const original: WorkspaceSnapshot = await invoke('snapshot')
const view = await invoke('readViews', { chatId: null, draftChatIds: ['pending'] })
if (view.kind === 'reset') {
  const projects: typeof original.projects = view.directory.projects
  void projects
  // @ts-expect-error A directory is not a complete snapshot.
  const incomplete: WorkspaceSnapshot = view.directory
  void incomplete
  // @ts-expect-error A missing page does not prove a conversation is empty.
  view.page.messages
  if (view.page?.before) {
    const result: CommandResult<'readHistory'> = await invoke('readHistory', {
      chatId: view.page.chatId,
      anchor: { kind: 'before', cursor: view.page.before },
    })
    // @ts-expect-error The chat or cursor can be gone.
    result.page.messages
  }
}
// @ts-expect-error Keyset pagination requires an actual boundary.
invoke('readHistory', { chatId: 'c', anchor: { kind: 'after' } })
// @ts-expect-error Clients cannot set an arbitrary SQL row limit.
invoke('readViews', { chatId: 'c', limit: 100000 })
// @ts-expect-error A V1 revision is not a scoped version.
invoke('readViews', { chatId: 'c', since: original.revision })

const runs = await invoke('readPanel', { kind: 'runs', botId: 'b' })
if (runs.kind === 'runs') {
  const titles: string[] = runs.runs.map(run => run.text)
  void titles
  // @ts-expect-error A run row does not contain private execution events.
  runs.runs[0]!.events
}
// @ts-expect-error Side panels require the entire binding.
invoke('readPanel', { kind: 'side', chatId: 'c', botId: 'b' })
// @ts-expect-error A chat search must declare its chat.
invoke('findMessages', { scope: 'chat', query: 'test' })
const result = await invoke('findMessages', { scope: 'workspace', query: 'test' })
// @ts-expect-error Hits carry IDs only.
result.hits[0]!.text
