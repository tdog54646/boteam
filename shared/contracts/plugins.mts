import type { editorIds, navigationIcons, pluginExtensions } from '../plugin-file-types.mts'

// Version 1 contributes static content. Version 2 runs outside both the workbench and the main process.
export type PluginText = string | {zh: string; en: string}
export type PluginCategory = 'productivity' | 'writing' | 'coding' | 'language' | 'planning' | 'integration' | 'reference'
export type PanelFeature = 'storage.local' | 'file.open' | 'file.save' | 'items.readCounts'
export type PluginCapability = 'draft.insert' | 'service.check' | PanelFeature | 'panel.open' | 'worker.run' | 'events.task' | 'tool.use'
export type PluginEvent = 'task.finished' | 'settings.changed'
export type PluginFileType = typeof pluginExtensions[number]
export type EditorId = typeof editorIds[number]
export type NavigationIcon = typeof navigationIcons[number]
export interface PluginNavigation {
  launch: PluginLaunch
  source: PluginSource
  name: PluginText
  icon: NavigationIcon
  pinned: boolean
  editor?: EditorId
  openWith?: PluginFileType[]
}
export interface PluginRuntimeSpec {
  scope: 'workspace' | 'private'
  features: PanelFeature[]
  openWith?: PluginFileType[]
  navigation?: {icon: NavigationIcon}
  panel: {html: string; css: string; script: string} | {editor: EditorId; integrity: string}
  worker?: {script: string; events: PluginEvent[]}
  tool?: {backend: 'worker' | 'https'; name: string; description: string}
}
export interface PluginLaunch {id:string; revision:number; scope?:PluginScope}
export interface PluginBounds {x:number; y:number; width:number; height:number}
// The trusted navigation rail supplies a 2x premultiplied BGRA bitmap.
export type PluginNavigationHint = PluginBounds & {pixels:Uint8Array}
export type PluginFileOpen = {launch:PluginLaunch; fileRef:string; source:PluginSource; name:PluginText; editor?:EditorId}
export type PluginPanelRequest = PluginLaunch & {
  fileRef?:string
  key:string; language:'zh'|'en'; dark:boolean; scale:number; bounds:PluginBounds
}
export type EditorAction = 'open'|'new'|'save'|'saveAs'|'reload'|'autoSave'|'close'
export interface EditorStatus {
  key:string
  name:string
  sample:boolean
  readOnly:boolean
  dirty:boolean
  autoSave:boolean
  canAutoSave:boolean
  conflict:boolean
  busy:boolean
  error?:string
}
export type PluginSetting = {id: string; label: PluginText} & (
  | {type: 'boolean'; default: boolean}
  | {type: 'enum'; default: string; values: string[]}
  | {type: 'text'; default: string}
)
export type PluginValue = string | boolean
export interface PluginManifest {
  manifestVersion: 1 | 2
  apiVersion: 1 | 2
  engines: {boteam: string}
  id: string
  version: string
  author: string
  name: PluginText
  description: PluginText
  category: PluginCategory
  execution: 'data' | 'declarative' | 'sandboxed-ui' | 'trusted-worker'
  runtime?: PluginRuntimeSpec
  capabilities: {id: PluginCapability; required: boolean; reason: PluginText}[]
  contributes: {
    templates: {id: string; title: PluginText; text: PluginText}[]
    commands: {id: string; title: PluginText; action: 'draft.insert'; template: string}[]
    cards: {id: string; title: PluginText; action: 'items.readCounts'; command?: string; showCompleted?: string}[]
    serviceRefs: {id: string; title: PluginText}[]
  }
  settings: PluginSetting[]
}
export type RegistrySource = `registry:${string}`
export type PluginSource = 'builtin' | 'local' | RegistrySource
export interface PluginRegistry {
  source: RegistrySource
  location: string|null
  publisher: string
  sequence: number
  expires: number
  checkedAt: number
  count: number
  revoked: number
  broken?: boolean
}
export type RegistryRequest = {language?:string} & (
  {operation:'list'} | {operation:'subscribe';key:string;location:string|null} |
  {operation:'refresh'|'remove';source:RegistrySource;sequence:number})
export type RegistryPackage = {source:RegistrySource;id:string}
export interface PluginRelease {
  publisher:string
  notes:string
  minimum:string
  size:number
  digest:string
  expires:number
}
export type PluginScope = {botId: string; chatId: string | null}
export interface PluginGrant {
  scope: PluginScope
  capabilities: PluginCapability[]
  bindings: {ref: string; name: string; revision: string}[]
}
export type PluginVersion = {version: string; digest: string}
export interface PluginInstall extends PluginVersion {
  id: string
  revision: number
  enabled: boolean
  quarantined: boolean
  suspensionPending?: boolean
  blockedReason?: string
  candidate?: PluginVersion
  previous?: PluginVersion
}
export interface PluginListing extends Pick<PluginManifest,'id'|'name'|'author'|'category'|'description'|'execution'|'version'> {
  source: PluginSource
  release?: PluginRelease
  install?: PluginInstall
  retired?: boolean
  update?: boolean
  scope?: PluginRuntimeSpec['scope']
  openWith?: PluginFileType[]
  editor?: EditorId
  navigation?: {icon: NavigationIcon}
}
export interface PluginDetail {
  source: PluginSource
  install: PluginInstall
  manifest: PluginManifest
  grants: PluginGrant[]
  settings: Record<string,PluginValue>
}
export type PluginPreview = {
  source: PluginSource
  release?:PluginRelease
  manifest: PluginManifest
  digest: string
  previewId: string
  expires: number
  target?: PluginInstall
}
export interface PluginChange {
  id: string
  revision: number
  operationId: string
}
export type PluginReview = PluginChange & {
  digest: string
  scope?: PluginScope
  capabilities: PluginCapability[]
  bindings?: PluginGrant['bindings']
  language?: string
  trustCode?: boolean
}
export type PluginReceipt = PluginInstall & {removed?: boolean}
export type PluginActionName = 'install' | 'stage' | 'enable' | 'update' | 'rollback' | 'disable' | 'revoke' | 'configure' | 'remove' | 'insert' | 'counts' | 'check' | 'open' | 'worker' | 'quarantine' | 'tool' | 'recover'
export type PluginAudit = {time: number; action: PluginActionName; version: string}
export interface PluginButton {
  ref: string
  title: PluginText
}
export interface PluginConnection {revision:string; destination:string; authenticated:boolean}
export type PluginServiceRequest = PluginLaunch & {scope:PluginScope;language?:string} & (
  {operation:'status'} | {operation:'connect';url:string;token?:string;expected:string|null} |
  {operation:'disconnect';expected:string})
export interface PluginTurnSelection {id:string; version:string; name:string; ref:string}
export interface PluginOffer {
  selection:PluginTurnSelection
  description:string
  destination:string | null
  expires:number
}
export interface PluginMenu {
  id: string
  name: PluginText
  source: PluginSource
  panel?: PluginLaunch
  tool?: PluginOffer
  commands: PluginButton[]
  cards: PluginButton[]
  services: PluginButton[]
}
export type PluginCounts = Record<'planned'|'working'|'waiting'|'needs_you'|'done'|'canceled',number>
export interface PluginResult {
  text?: string
  confirm?: string
  counts?: PluginCounts
  showCompleted?: boolean
  button?: PluginButton
  status?: 'unbound' | 'changed' | 'login' | 'unsupported' | 'configured'
  time?: number
}
