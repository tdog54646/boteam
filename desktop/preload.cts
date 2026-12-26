import type { DesktopBridge, RevisionReply, WindowRequests, WindowEvents } from '../shared/ipc.mts'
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
// Let the normal coalesced broadcast win. If the last notification was lost,
// the successful command itself still tells this window which version to read.
// A retry here is always a read, never a second invocation of the command.
const observers = new Set<Parameters<DesktopBridge['subscribe']>[0]>()
let observed = -1, committed = -1
let verification: ReturnType<typeof setTimeout> | undefined
function verifyCommit(revision: number) {
  committed = Math.max(committed, revision)
  if (committed <= observed || verification !== undefined) return
  verification = setTimeout(() => {
    verification = undefined
    if (committed > observed) for (const callback of observers) callback(true)
  }, 100)
}
function request<K extends keyof WindowRequests>(channel: K): WindowRequests[K] {
  return async (...args: unknown[]) => {
    if (channel !== 'workspace:invoke') return ipcRenderer.invoke(channel, ...args)
    const [method, payload] = args
    const read = method === 'snapshot' || method === 'readViews'
    if (read) {
      const response = await ipcRenderer.invoke(channel, ...args)
      const version = method === 'snapshot' ? response?.revision : response?.version?.revision
      if (Number.isSafeInteger(version)) observed = Math.max(observed, version)
      return response
    }
    const protocol: RevisionReply['kind'] = 'revision-v1'
    const value = await ipcRenderer.invoke(channel, method, payload, protocol)
    if (value?.kind !== protocol || !Number.isSafeInteger(value.revision)) return value
    verifyCommit(value.revision)
    return value.result
  }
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
  onEditorStatus: callback => subscribe('workspace:editorStatus', callback),
  onPluginClosed: callback => subscribe('workspace:pluginClosed', callback),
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
    observers.add(callback)
    const stop = subscribe('workspace:changed', mode => callback(mode === 'incremental'))
    return () => { observers.delete(callback); stop() }
  },
}
contextBridge.exposeInMainWorld('boteam', bridge)
