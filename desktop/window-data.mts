import type { CommandName } from '../shared/ipc.mts'
import type { WindowContext, WindowHandlers } from './workspace-types.mts'
import type { Workspace } from './workspace.mts'
import { exportWorkspaceBackup, readStorageUsage, stageWorkspaceRestore } from './settings-data.mts'

type Host = Pick<typeof import('electron'), 'app' | 'dialog'>
type DataCommand = Extract<CommandName, `data:${string}`>

// Storage scans belong to an individual window. Backup and restore share one
// exclusive operation across all windows. Only its owner can cancel it.
export function createDataCommands(workspace: Workspace, {app, dialog}: Host, busyForRestore: () => boolean) {
  let operation: {owner: WindowContext; controller: AbortController} | null = null
  let restoring = false
  const filters = [{name: 'BoTeam', extensions: ['boteam']}]

  async function exclusive<T>(owner: WindowContext, run: (signal: AbortSignal) => Promise<T>) {
    if (operation) throw new Error('另一项备份操作仍在进行。')
    const controller = new AbortController()
    operation = {owner, controller}
    try { return await workspace.accountOperation(run(controller.signal)) }
    finally { operation = null }
  }

  const commands = {
    'data:cancel-storage'(context) {
      context.storageRead?.abort()
    },
    async 'data:storage'(context) {
      context.storageRead?.abort()
      const scan = new AbortController()
      context.storageRead = scan
      try {
        const usage = await readStorageUsage(workspace.root, scan.signal)
        const cache = await context.window.webContents.session.getCacheSize()
        scan.signal.throwIfAborted()
        return {...usage, cache}
      } finally {
        if (context.storageRead === scan) context.storageRead = null
      }
    },
    async 'data:clear-cache'({window}) {
      await window.webContents.session.clearCache()
      return true
    },
    'data:cancel'(context, {language}) {
      if (operation?.owner === context)
        operation.controller.abort(new Error(language === 'en' ? 'Operation canceled.' : '操作已取消。'))
    },
    'data:export'(context, {language}) {
      return exclusive(context, async signal => {
        const result = await dialog.showSaveDialog(context.window, {
          title: language === 'en' ? 'Export workspace backup' : '导出工作台备份',
          defaultPath: 'BoTeam-' + new Date().toISOString().slice(0, 10) + '.boteam', filters,
        })
        if (result.canceled || !result.filePath) return null
        signal.throwIfAborted()
        await exportWorkspaceBackup(workspace.root, result.filePath, signal)
        return {path: result.filePath}
      })
    },
    'data:restore'(context, {language}) {
      return exclusive(context, async signal => {
        const tr = (zh: string, en: string) => language === 'en' ? en : zh
        const result = await dialog.showOpenDialog(context.window, {
          title: tr('选择 BoTeam 备份', 'Choose a BoTeam backup'), properties: ['openFile'], filters,
        })
        if (result.canceled || !result.filePaths[0]) return null
        signal.throwIfAborted()
        const answer = await dialog.showMessageBox(context.window, {
          type: 'warning', title: tr('恢复工作台', 'Restore workspace'),
          message: tr('用此备份替换当前工作台并重新启动？', 'Replace this workspace with the backup and restart?'),
          detail: tr('当前聊天、Bot、项目、附件和内置工作目录将被替换。如需保留当前数据，请先导出备份。恢复后需重新安装并授权工作台插件。请先单独导出插件包和需要保留的插件数据。恢复后请重新连接频道并检查定时任务。',
            'Current chats, bots, projects, attachments and managed working folders will be replaced. Export a backup first to retain the current data. Export plugin packages and their data separately. Reinstall and approve workbench plugins, reconnect channels and review paused schedules after restoring.'),
          buttons: [tr('取消', 'Cancel'), tr('恢复并重启', 'Restore and restart')], defaultId: 0, cancelId: 0,
        })
        if (answer.response !== 1) return null
        const available = () => !busyForRestore() && workspace.pendingAccounts.size <= 1
        if (!available()) throw new Error('请先结束当前任务、登录、终端和文件操作，再恢复备份。')
        restoring = true
        try {
          signal.throwIfAborted()
          workspace.plugins.clear()
          await stageWorkspaceRestore(workspace.root, result.filePaths[0], available, signal)
          app.relaunch()
          setImmediate(() => app.quit())
          return {restarting: true}
        } catch (error) {
          restoring = false
          throw error
        }
      })
    },
  } satisfies WindowHandlers<DataCommand>
  return {commands, get restoring() { return restoring }}
}
