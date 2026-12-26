import type {
  RegistryRequest, RegistryPackage, PluginRegistry, PluginServiceRequest, PluginConnection, PluginAudit, PluginChange, PluginDetail, PluginInstall, PluginListing, PluginMenu, PluginPreview, PluginReceipt,
  PluginResult, PluginReview, PluginNavigation, EditorAction, PluginScope, PluginValue, PluginPanelRequest, PluginBounds, PluginNavigationHint,
} from './contracts/plugins.mts'

type Language = {language?: string}
export interface PluginCommands {
  pluginRegistry: RegistryRequest
  pluginReport: {source:RegistryPackage['source']; id:string} & Language
  pluginServiceAccess: PluginServiceRequest
  pluginEditorAction: {key:string; action:EditorAction}
  pluginEditorAppearance: {key:string; dark:boolean; scale:number}
  pluginOpenPanel: PluginPanelRequest
  pluginResizePanel: {key:string; bounds:PluginBounds}
  pluginNavigationHint: {key:string; hint:PluginNavigationHint | null}
  pluginClosePanel: {key:string}
  pluginNavigation: Record<string,never>
  pluginPin: {id:string; revision:number; pinned:boolean}
  pluginList: {offset?: number}
  pluginDetail: {id: string; digest?: string}
  pluginPick: {builtin?: string; registry?:RegistryPackage; target?: string; checkOnly?: boolean} & Language
  pluginInstall: {previewId: string; digest: string; operationId: string}
  pluginReview: PluginReview
  pluginRecover: PluginChange
  pluginDisable: PluginChange & {scope?: PluginScope}
  pluginRemove: PluginChange & Language
  pluginConfigure: PluginChange & {key: string; value: PluginValue}
  pluginContributions: PluginScope
  pluginAction: {ref: string; language: 'zh'|'en'; confirm?: boolean}
  pluginActivity: {id: string; offset?: number}
  pluginReceipt: {operationId: string}
  pluginExport: ({builtin: string; id?: never; previewId?:never} | {id: string; builtin?: never; previewId?:never} |
    {previewId:string; id?:never; builtin?:never}) & Language
  pluginServices: {botId: string}
}
export interface PluginReplies {
  pluginRegistry: PluginRegistry[]
  pluginReport: boolean
  pluginServiceAccess: PluginConnection|null
  pluginEditorAction: boolean
  pluginEditorAppearance: void
  pluginOpenPanel: void
  pluginResizePanel: void
  pluginNavigationHint: boolean
  pluginClosePanel: void
  pluginNavigation: PluginNavigation[]
  pluginPin: void
  pluginList: {entries: PluginListing[]; total: number; revision: number; safeMode: boolean}
  pluginDetail: PluginDetail
  pluginPick: PluginPreview | null
  pluginInstall: PluginInstall
  pluginReview: PluginInstall | null
  pluginRecover: PluginInstall
  pluginDisable: PluginInstall
  pluginRemove: PluginReceipt | null
  pluginConfigure: PluginInstall
  pluginContributions: PluginMenu[]
  pluginAction: PluginResult
  pluginActivity: PluginAudit[]
  pluginReceipt: PluginReceipt | null
  pluginExport: boolean
  pluginServices: {names: string[]; revision: string}
}
