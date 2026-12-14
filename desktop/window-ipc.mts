import type { CommandName, RevisionReply, WindowRequests } from '../shared/ipc.mts'
import { hasKey } from '../shared/guards.mts'
import type { IpcMain, IpcMainInvokeEvent, WebContents } from 'electron'
import type { WindowContext } from './workspace-types.mts'
import type { Workspace } from './workspace.mts'
import type { createWindowCommands } from './window-commands.mts'
import { errorMessage } from './errors.mts'
import { redact } from './native.mts'

interface Options {
  ipcMain: Pick<IpcMain, 'handle'>
  windows: ReadonlyMap<WebContents, WindowContext>
  page: string
  workspace: Workspace
  commands: ReturnType<typeof createWindowCommands>
}

export function registerWindowIpc({ipcMain, windows, page, workspace, commands}: Options) {
  const handlers: {
    [K in keyof WindowRequests]: (context: WindowContext, ...args: Parameters<WindowRequests[K]>) => ReturnType<WindowRequests[K]>
  } = {
    'workspace:invoke': commands.invoke,
    'workspace:dropAttachments': (_context, scope, paths) =>
      workspace.accountOperation(workspace.attachments.pick(scope, async () => paths)),
  }
  const localReads = new Set<string>(
    ['snapshot', 'readViews', 'readHistory', 'findMessages', 'readPanel'] satisfies CommandName[]
  )
  function register<K extends keyof WindowRequests>(channel: K) {
    ipcMain.handle(channel, async (event: IpcMainInvokeEvent, ...args: Parameters<WindowRequests[K]>) => {
      const context = windows.get(event.sender)
      const frame = event.senderFrame
      const revision = context?.documentRevision
      const current = () => frame && windows.get(event.sender) === context && context?.documentRevision === revision &&
        event.sender.mainFrame === frame && frame.url === page
      if (!context || !current()) throw new Error('只允许本地工作台发起请求。')
      try {
        // A renderer may have navigated, reloaded or closed during discovery.
        // Do not carry a delayed write over to the replacement document.
        if (workspace.startup && (channel !== 'workspace:invoke' || !localReads.has(args[0]))) {
          await workspace.startup
          if (!current()) throw new Error('工作台页面已关闭或重新加载。')
        }
        if (commands.restoring && (channel !== 'workspace:invoke' ||
            (args[0] !== 'data:cancel' && args[0] !== 'data:cancel-storage')))
          throw new Error('正在恢复工作台备份。')
        if (workspace.closed) throw new Error('工作台正在关闭。')
        const wire: readonly unknown[] = args
        const acknowledge = channel === 'workspace:invoke' && wire.length === 3 && wire[2] === 'revision-v1'
        if (acknowledge) args.pop()
        const before = commands.revision
        const result = await handlers[channel](context, ...args)
        if (acknowledge && commands.revision > before) {
          return {kind: 'revision-v1', revision: commands.revision, result} satisfies RevisionReply
        }
        return result
      } catch (error) {
        throw new Error(redact(errorMessage(error) || '操作失败。').slice(0, 1400))
      }
    })
  }
  for (const channel of Object.keys(handlers)) if (hasKey(handlers, channel)) register(channel)
}
