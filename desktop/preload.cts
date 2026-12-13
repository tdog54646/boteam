import type { DesktopBridge, WindowRequests, WindowEvents } from '../shared/ipc.mts'
import type { IpcRendererEvent } from 'electron'

const { contextBridge, ipcRenderer, webUtils }: typeof import('electron') = require('electron')

const argument = process.argv.find(value => value.startsWith('--boteam-chat='))
type ImportListener = Parameters<DesktopBridge['onImportBot']>[0]
let importListener: ImportListener | null = null
let pendingImport: Parameters<ImportListener>[0] | null = null
let importClaimed = false
function deliverImport() {
  if (importListener && pendingImport) {
    const template = pendingImport
    pendingImport = null
    importListener(template)
  }
}
function request<K extends keyof WindowRequests>(channel: K): WindowRequests[K] {
  return (...args: unknown[]) => ipcRenderer.invoke(channel, ...args)
}

const dropPaths = request('workspace:dropAttachments')
function subscribe<K extends keyof WindowEvents>(channel: K, receive: (value: WindowEvents[K]) => void) {
  const listener = (_event: IpcRendererEvent, value: WindowEvents[K]) => receive(value)
  ipcRenderer.on(channel, listener)
  return () => ipcRenderer.removeListener(channel, listener)
}

const bridge: DesktopBridge = {
  initialChatId: argument?.slice('--boteam-chat='.length) || null,
  onImportBot(callback) {
    if (!process.argv.includes('--boteam-bot-import')) return () => {}
    importListener = callback
    if (!importClaimed) {
      importClaimed = true
      bridge.invoke('claimBotImport').then(value => { pendingImport = value; deliverImport() })
    } else { deliverImport() }
    return () => { if (importListener === callback) importListener = null }
  },
  onOpenChat: callback => subscribe('workspace:openChat', callback),
  onPreviewLinkMenu: callback => subscribe('workspace:previewLinkMenu', callback),
  invoke: request('workspace:invoke'),
  dropAttachments(scope, files) {
    if (!Array.isArray(files) || files.length > 32) throw new Error('每条消息最多添加 32 个附件。')
    const paths = files.map(file => webUtils.getPathForFile(file))
    if (paths.some(path => !path)) return null
    return dropPaths(scope, paths)
  },
  subscribe(callback) {
    // Unversioned notifications can come from outside the workspace feed.
    return subscribe('workspace:changed', mode => callback(mode === 'incremental'))
  },
}
contextBridge.exposeInMainWorld('boteam', bridge)
