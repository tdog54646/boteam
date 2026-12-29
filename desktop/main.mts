import type { WindowEvents } from '../shared/ipc.mts'
import type { WindowContext, WorkspaceOptions } from './workspace-types.mts'
import { registerWindowIpc } from './window-ipc.mts'
import { createWindowCommands } from './window-commands.mts'
import { errorMessage } from './errors.mts'
import type { BotTemplate } from '../shared/bot-commands.mts'
import { AgentUpdates } from './agent-updates.mts'
import electron, {
  app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, nativeTheme, Notification, safeStorage,
  shell, type MenuItemConstructorOptions, type WebContents,
} from 'electron'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join } from 'node:path'
import * as codex from './adapters/codex.mts'
import * as claude from './adapters/claude.mts'
import * as antigravity from './adapters/antigravity.mts'
import { localAgentAdapters } from './adapters/local-agents.mts'
import { discoverySources, locate } from './native.mts'
import { Workspace } from './workspace.mts'
import { readWorkspaceSection } from './workspace-snapshot.mts'
import { workspaceFeed, type WorkspaceChange } from '../shared/workspace-updates.mts'
import { applyWorkspaceRestore } from './settings-data.mts'
import { PluginWorkers } from './plugins/workers.mts'
import { spawnWorker } from './plugins/worker-factory.mts'
import { pluginPanels } from './plugins/views.mts'
import { configurePanelBrowser } from './panel-browser.mts'
import { webLinkUrl } from '../shared/web-link.mts'
import { PanelTerminals } from './panel-terminals.mts'
import { linkedChatId } from '../shared/chat-links.mts'
import { requireChat } from './chat-transfer.mts'
import { templateFromLink } from './bot-sharing.mts'
import { openChatDirectory } from './chat-open-targets.mts'
import { installAntigravityCli } from './antigravity-install.mts'
import { clearHtmlPreviews, registerPreviewScheme, setupPreviewProtocol } from './preview-protocol.mts'

function publish<K extends keyof WindowEvents>(target: WebContents, channel: K, value: WindowEvents[NoInfer<K>]) {
  if (!target.isDestroyed()) target.send(channel, value)
}

const dir = dirname(fileURLToPath(import.meta.url))
const page = pathToFileURL(join(dir, '../index.html')).href
app.setName('BoTeam')
if (!app.requestSingleInstanceLock()) app.quit()
else {
  registerPreviewScheme(electron.protocol)
  let workspace: Workspace
  let refresh: NodeJS.Timeout | undefined
  const windows = new Map<WebContents, WindowContext>()
  const pendingLinks: string[] = []
  const currentWindow = () => BrowserWindow.getFocusedWindow() || windows.values().next().value?.window

  function focus(window: BrowserWindow) {
    if (window.isMinimized()) window.restore()
    window.show()
    window.focus()
  }

  function openWindow(initialChatId: string | null = null, botImport: BotTemplate | null = null) {
    const window = new BrowserWindow({
      width: 1260,
      height: 840,
      minWidth: 800,
      minHeight: 560,
      title: 'BoTeam',
      backgroundColor: nativeTheme.shouldUseDarkColors ? '#181818' : '#ffffff',
      titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
      trafficLightPosition: { x: 14, y: 15 },
      webPreferences: {
        preload: join(dir, 'preload.cjs'),
        additionalArguments: botImport ? ['--boteam-bot-import'] : initialChatId ? ['--boteam-chat=' + initialChatId] : [],
        sandbox: true,
        contextIsolation: true,
        webviewTag: true,
        nodeIntegration: false,
      },
    })
    const contents = window.webContents
    const context: WindowContext = { window, initialChatId, botImport, terminals: new PanelTerminals() }
    windows.set(contents, context)
    configurePanelBrowser(contents)
    contents.on('context-menu', (event, params) => {
      if (!params.frameURL?.startsWith('boteam-preview://frame/')) return
      const url = webLinkUrl(params.linkURL)
      if (!url) return
      event.preventDefault()
      publish(contents, 'workspace:previewLinkMenu', {url,x:params.x,y:params.y})
    })
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    window.webContents.on('will-navigate', (event, url) => {
      if (url !== page) event.preventDefault()
    })
    // Release native sessions owned by a closed, reloaded or crashed renderer.
    const resetRenderer = () => {
      context.documentRevision = (context.documentRevision ?? 0) + 1
      context.viewedChatId = null
      workspace.plugins.forget(context)
      context.storageRead?.abort()
      clearHtmlPreviews(context)
      workspace.avatarGeneration.cancelOwner(window)
      workspace.accounts.cancelAllLogins(window)
      workspace.channels.cancelSetupsForWindow(window)
      context.terminals.close()
    }
    window.webContents.on('did-navigate', resetRenderer)
    window.webContents.on('render-process-gone', resetRenderer)
    window.webContents.session.setPermissionRequestHandler((_wc, _permission, done) => done(false))
    window.webContents.session.webRequest.onBeforeSendHeaders(
      { urls: ['http://*/*', 'https://*/*'] },
      (_details, done) => done({ cancel: true }),
    )
    window.loadURL(page)
    window.on('closed', () => {
      resetRenderer()
      windows.delete(contents)
    })
    return window
  }

  function openLink(url: string) {
    const template = templateFromLink(url)
    if (template) { openWindow(null, template); return }
    const id = linkedChatId(url)
    if (!id) throw new Error('这不是有效的 BoTeam 聊天链接。')
    requireChat(workspace.db, id)
    const target = [...windows.values()].find(entry => entry.initialChatId === id)
    if (target) {
      focus(target.window)
      publish(target.window.webContents, 'workspace:openChat', id)
    } else openWindow(id)
  }

  function incomingLink(url: string) {
    if (!workspace) { pendingLinks.push(url); return }
    try { openLink(url) } catch (error) {
      const owner = currentWindow() || openWindow()
      void dialog.showMessageBox(owner, { type: 'info', message: errorMessage(error) })
    }
  }
  const linkArgument = (args: string[]) => args.find(arg => /^boteam:/i.test(arg))
  const startupLink = linkArgument(process.argv)
  if (startupLink) pendingLinks.push(startupLink)
  app.on('open-url', (event, url) => { event.preventDefault(); incomingLink(url) })
  app.on('second-instance', (_event, argv) => {
    const url = linkArgument(argv)
    if (url) incomingLink(url)
    else if (workspace) focus(currentWindow() || openWindow())
  })
  app.whenReady().then(async () => {
    try {
      await applyWorkspaceRestore(app.getPath('userData'))
    } catch (error) {
      dialog.showErrorBox('BoTeam · 恢复备份', errorMessage(error))
      app.quit()
      return
    }
    setupPreviewProtocol(electron.protocol)
    const feed = workspaceFeed(() => ({
      ...workspace.snapshot(), agentUpdates: updates.snapshot(), agentVersions: updates.versionSnapshot(),
    }), section => readWorkspaceSection(workspace.db, updates, section, workspace.taskAwake?.status))
    const notify = (change?: WorkspaceChange) => {
      feed.changed(change)
      if (!refresh)
        refresh = setTimeout(() => {
          refresh = undefined
          for (const contents of windows.keys()) publish(contents, 'workspace:changed', 'incremental')
        }, typeof change === 'object' && !('chatIds' in change) ? 0 : 35)
    }
    workspace = new Workspace({
      root: app.getPath('userData'),
      pluginSafeMode: process.argv.includes('--disable-workbench-plugins'),
      power: process.platform === 'darwin' ? {
        isOnBatteryPower: () => electron.powerMonitor.isOnBatteryPower(),
        start: type => electron.powerSaveBlocker.start(type),
        stop: id => electron.powerSaveBlocker.stop(id),
        isStarted: id => electron.powerSaveBlocker.isStarted(id),
        monitor(change) {
          const { powerMonitor } = electron
          powerMonitor.on('on-ac', change)
          powerMonitor.on('on-battery', change)
          powerMonitor.on('resume', change)
          return () => {
            powerMonitor.off('on-ac', change)
            powerMonitor.off('on-battery', change)
            powerMonitor.off('resume', change)
          }
        },
      } : undefined,
      safeStorage,
      openServiceUrl: url => shell.openExternal(url),
      isChatVisible: chatId => [...windows.values()].some(context =>
        context.viewedChatId === chatId && !context.window.isDestroyed() && context.window.isFocused()),
      showNotification: Notification.isSupported() ? ({ type, status, name, chatId, language }) => {
        const english = language === 'en'
        const titles = {
          completed: english ? 'Task completed' : '任务完成',
          failed: english ? 'Task failed' : '运行失败',
          approval: english ? 'Approval needed' : '等待审批',
          question: english ? 'Answer needed' : '等待回答',
          schedule: status === 'failed'
            ? (english ? 'Scheduled task failed' : '定时任务失败')
            : (english ? 'Scheduled task completed' : '定时任务完成'),
        }
        const alert = new Notification({ title: titles[type], body: name, silent: false })
        alert.on('click', () => {
          if (workspace.closed) return
          const target = currentWindow() || openWindow(chatId)
          focus(target)
          if (chatId && workspace.db.get<{ id: string }>('SELECT id FROM chats WHERE id=?', chatId))
            publish(target.webContents, 'workspace:openChat', chatId)
        })
        alert.show()
      } : null,
      discoverCodex: async signal => (await locate('codex', undefined, { signal })).bin,
      adapters: { codex, claude, antigravity, ...localAgentAdapters },
      notify, notifySection: notify, notifyChats: chatIds => notify({ chatIds }),
      closeWindowChatTerminals(id: string, options?: {retainedOnly?: boolean}) { for (const context of windows.values()) context.terminals.closeChat(id, options) },
      hasWindowChatTerminal: id => Array.from(windows.values()).some(context => context.terminals.hasLiveChat(id)),
      locate: (provider, source, options) => locate(provider, source, { ...options, userData: app.getPath('userData') }),
      discoverySources,
      installAntigravityCli: signal => installAntigravityCli({ signal }),
      async makeThumbnail(path: string, maxDimension = 240) {
        const dim = Number.isFinite(maxDimension) ? Math.max(32, Math.min(1600, Math.round(maxDimension))) : 240
        const size = { width: dim, height: dim }
        const image = await nativeImage.createThumbnailFromPath(path, size).catch(() => null)
        return image && !image.isEmpty() ? image.toDataURL() : null
      },
      openAntigravityInstall: () => shell.openExternal('https://antigravity.google/docs/getting-started/#download-and-install'),
      openProjectDirectory: directory => openChatDirectory('finder', directory, shell),
      revealProjectDirectory: directory => shell.showItemInFolder(directory),
      async pickFiles(window) {
        if (!window) throw new Error('找不到工作台窗口。')
        const result = await dialog.showOpenDialog(window, {
          properties: process.platform === 'darwin'
            ? ['openFile', 'openDirectory', 'multiSelections', 'noResolveAliases']
            : ['openFile', 'multiSelections'],
          buttonLabel: '添加',
          title: process.platform === 'darwin' ? '添加文件或文件夹' : '添加文件',
        })
        return result.canceled ? [] : result.filePaths
      },
      async pickDirectory(window) {
        if (!window) throw new Error('找不到工作台窗口。')
        const result = await dialog.showOpenDialog(window, {
          properties: ['openDirectory', 'showHiddenFiles'],
          buttonLabel: '选择文件夹',
        })
        return result.canceled ? null : result.filePaths[0] ?? null
      },
      async openUrl(raw) {
        const url = new URL(raw)
        if (
          url.protocol !== 'https:' ||
          ![
            'auth.openai.com',
            'chatgpt.com',
            'claude.ai',
            'platform.claude.com',
            'accounts.google.com',
          ].includes(url.hostname) ||
          url.username ||
          url.password
        )
          throw new Error('原生工具返回了未知的登录地址。')
        await shell.openExternal(url.href)
      },
    } satisfies WorkspaceOptions)
    const onSuspend = () => workspace.botProfiles.maintenance.onSuspend()
    const onResume = () => { workspace.botProfiles.maintenance.onResume(); notify() }
    electron.powerMonitor.on('suspend', onSuspend)
    electron.powerMonitor.on('resume', onResume)
    const updates = new AgentUpdates({locate:provider => workspace.accounts.locateSystem(provider), notify: () => notify('installations')})
    const busyForRestore = () => workspace.closed || updates.busy || workspace.running.size > 0 || workspace.lanes.size > 0 ||
      workspace.threadEdits.size > 0 || workspace.accounts.logins.size > 0 || workspace.channels.setups.size > 0 ||
      [...windows.values()].some(({terminals}) => [...terminals.sessions.values()].some(session => !session.exited)) ||
      !!workspace.db.get("SELECT 1 FROM tasks WHERE status IN ('queued','running','approval') LIMIT 1")
    workspace.plugins.runtime.panels=pluginPanels(workspace.plugins.runtime)
    new PluginWorkers(workspace.plugins.runtime,spawnWorker)
    const commands = createWindowCommands({workspace, host: electron, feed, updates, openWindow, openLink, busyForRestore})

    registerWindowIpc({ipcMain, windows, page, workspace, commands})
    const licenses = app.isPackaged ? join(process.resourcesPath, 'licenses') : join(dir, '../licenses')
    app.setAboutPanelOptions({
      copyright: '© 2026 BoTeam contributors',
      credits: 'GPL-3.0-only · Free to redistribute under GPLv3 · No warranty',
    })
    Menu.setApplicationMenu(
      Menu.buildFromTemplate([
        ...(process.platform === 'darwin'
          ? [
              {
                label: 'BoTeam',
                submenu: [
                  { role: 'about', label: '关于 BoTeam' },
                  { label: '开源许可 / Licenses…', click: async () => {
                    const error = await shell.openPath(licenses)
                    if (error) dialog.showErrorBox('BoTeam · Licenses', error)
                  } },
                  { type: 'separator' },
                  { role: 'hide', label: '隐藏 BoTeam' },
                  { role: 'quit', label: '退出 BoTeam' },
                ],
              },
            ] satisfies MenuItemConstructorOptions[]
          : []),
        {
          label: '编辑',
          submenu: (['undo', 'redo', 'cut', 'copy', 'paste', 'selectAll'] as const).map((role) => ({ role })),
        },
        {
          label: '窗口',
          submenu: [
            { role: 'minimize', label: '最小化' },
            { role: 'togglefullscreen', label: '切换全屏' },
          ],
        },
      ]),
    )
    if (app.isPackaged && process.platform !== 'darwin') app.setAsDefaultProtocolClient('boteam')
    if (pendingLinks.length) for (const link of new Set(pendingLinks.splice(0))) incomingLink(link)
    else openWindow()
    void workspace.accountOperation(workspace.warmModelCatalogs()).catch(error => {
      if (workspace.closed) return
      dialog.showErrorBox('BoTeam · 启动工作台', errorMessage(error))
      app.quit()
    })
    app.on('activate', () => {
      if (!windows.size) openWindow()
    })
    app.on('window-all-closed', () => { if (!updates.busy) app.quit() })
    let readyToQuit = false
    let checkingEditors = false
    app.on('before-quit', (event) => {
      if (readyToQuit || (workspace.closed && !checkingEditors)) return
      event.preventDefault()
      if (checkingEditors) return
      checkingEditors = true
      void prepareToQuit().catch(() => { checkingEditors = false })
    })
    async function prepareToQuit() {
      if (!workspace.closed && await workspace.plugins.runtime.panels?.prepareQuit?.() === false) {
        checkingEditors = false
        return
      }
      electron.powerMonitor.off('suspend', onSuspend)
      electron.powerMonitor.off('resume', onResume)
      clearTimeout(refresh)
      clearHtmlPreviews()
      for (const context of windows.values()) context.terminals.close()
      if (!workspace.closed)
        Promise.allSettled([commands.clearSecrets(), updates.close(), workspace.close()]).finally(() => {
          readyToQuit = true
          app.quit()
        })
    }
  })
}
