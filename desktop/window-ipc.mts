import type { WindowRequests } from '../shared/ipc.mts'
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
  function register<K extends keyof WindowRequests>(channel: K) {
    ipcMain.handle(channel, async (event: IpcMainInvokeEvent, ...args: Parameters<WindowRequests[K]>) => {
      const context = windows.get(event.sender)
      if (!context || event.senderFrame !== event.sender.mainFrame || event.senderFrame.url !== page)
        throw new Error('只允许本地工作台发起请求。')
      try {
        if (commands.restoring && (channel !== 'workspace:invoke' ||
            (args[0] !== 'data:cancel' && args[0] !== 'data:cancel-storage')))
          throw new Error('正在恢复工作台备份。')
        if (workspace.closed) throw new Error('工作台正在关闭。')
        return await handlers[channel](context, ...args)
      } catch (error) {
        throw new Error(redact(errorMessage(error) || '操作失败。').slice(0, 1400))
      }
    })
  }
  for (const channel of Object.keys(handlers)) if (hasKey(handlers, channel)) register(channel)
}
