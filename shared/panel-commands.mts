import type { Annotation, ChatDraft } from './renderer-models.mts'
import type { PluginFileOpen } from './contracts/plugins.mts'
import type { SentMessage } from './contracts/common.mts'

export type DeliveryTarget =
  | { kind: 'worker'; jobId: string; parentTaskId: string }
  | { kind: 'member'; taskId: string }

export interface PanelScope {
  chatId?: string | null
  botId?: string | null
  draft?: ChatDraft
  botWorkspace?: boolean
  fileTaskId?: string | null
  expectedProjectCwd?: string | null
}
export interface TerminalSize { rows?: number; cols?: number }
export interface TerminalStart extends TerminalSize { restart?: boolean }
export interface TerminalSession { id: string; cwd: string }
export interface TerminalOutput { output: string; offset: number; exited: boolean; code: number | null; restart?: boolean; accountNotice?: string }
export interface TerminalCommands {
  panelTerminalRead: { id: string; offset?: number }
  panelTerminalInput: { id: string; input: string }
  panelTerminalResize: { id: string } & TerminalSize
  panelTerminalInterrupt: { id: string }
  panelTerminalClose: { id: string }
  panelTerminalStop: { id: string }
}
export type TerminalOperation = keyof TerminalCommands
export type TerminalAction = {
  [K in TerminalOperation]: [method: K, scope: string, payload: TerminalCommands[K]]
}[TerminalOperation]
export type InstallationOperation = Exclude<TerminalOperation, 'panelTerminalStop'>
export type InstallationCommand = {
  [K in InstallationOperation]: { provider: string; operation: K } & TerminalCommands[K]
}[InstallationOperation]

interface PathRef { path: string }
export interface FileMenuInput extends PathRef {
  language?: string
  x?: number
  y?: number
  line?: number | null
  endLine?: number | null
  column?: number | null
  allowWorkspaceAbsolute?: boolean
}
export interface PanelOperations extends TerminalCommands {
  panelTerminalStart: TerminalStart
  panelAgentStart: TerminalStart
  panelFiles: {path?: string}
  panelSearch: {query: string}
  panelExistingFiles: {paths: string[]}
  panelRead: PathRef & {allowWorkspaceAbsolute?: boolean}
  panelSave: PathRef & {content: string; revision?: string}
  panelReveal: PathRef
  panelChanges: { delivery?: DeliveryTarget }
  panelDiff: PathRef & { delivery?: DeliveryTarget } & (
    | {range: 'committed'; revision: string} | {range?: 'working'; revision?: never}
  )
  panelSideChatSend: {chatId: string; botId: string; text: string; annotations?: Annotation[]; requestId: string}
  panelOpenEditor: PathRef
  panelFileMenu: FileMenuInput
}
export type PanelCommands = { [K in keyof PanelOperations]: PanelScope & PanelOperations[K] }
export type PanelMethod = keyof PanelOperations
export interface FileEntry { name: string; path: string; kind: 'directory' | 'file' }
export interface FileListing { root: string; entries: FileEntry[]; truncated: boolean }
export interface FileChange { path: string; status: string; added: number; removed: number; overlap?: string[] }
export interface DeliveryComparison {
  base: string | null
  head: string | null
  tip: string | null
  changed: boolean | null
  dirtyStart: boolean
  revision: string
  added: number
  removed: number
  // Null distinguishes an unverifiable range from a verified empty diff.
  files: FileChange[] | null
  incompleteOverlap?: boolean
}
export interface ChangeList {
  root: string
  repo: string | null
  branch: string
  added: number
  removed: number
  files: FileChange[]
  comparison?: DeliveryComparison
}

export interface DocumentRun {
  text: string
  bold?: boolean
  italic?: boolean
  underline?: boolean
  strike?: boolean
  code?: boolean
  href?: string
}
export interface Paragraph {
  type: 'paragraph'
  level?: number
  list?: boolean
  listLevel?: number
  align?: string
  runs: DocumentRun[]
  images?: string[]
}
export type DocumentBlock = Paragraph | {type: 'table'; rows: {text: string; colSpan?: number}[][]}
export interface Sheet {
  name: string
  rows: string[][]
  rowNumbers?: number[]
  colCount: number
  totalRows: number
  truncatedRows: boolean
}
export interface Slide {
  number: number
  title: string
  items: {text: string; level: number}[]
  images?: string[]
  tables?: string[][][]
}
export type StructuredPreview = {blocks: DocumentBlock[]} | {sheets: Sheet[]} | {slides: Slide[]}
export type PreviewKind = 'image' | 'binary' | 'markdown' | 'html' | 'svg' | 'pdf' | 'spreadsheet'
  | 'docx' | 'pptx' | 'ipynb' | 'tex' | 'mermaid' | 'audio' | 'video' | 'code' | 'json'
export interface FilePreview {
  path: string
  resolvedDir: string
  name: string
  sizeBytes: number
  previewKind: PreviewKind
  category: string
  subtitle: string
  language: string | null
  mode: 'none' | 'toggle' | 'always' | 'source'
  editable: boolean
  maxBytes: number
  binary: boolean
  truncated: boolean
  oversize: boolean
  content: string | null
  revision: string | null
  src?: string | null
  limitMessage?: string
  previewError?: string
  base64?: string
  svgSrc?: string
  renderedHtml?: string
  structured?: StructuredPreview
}
export type AttachmentPreview = (FilePreview & {kind: 'file'}) | {kind: 'folder'; entries: FileEntry[]}

export interface PanelReplies {
  panelTerminalStart: TerminalSession
  panelAgentStart: TerminalSession
  panelTerminalRead: TerminalOutput
  panelFiles: FileListing
  panelSearch: PanelReplies['panelFiles']
  panelExistingFiles: string[]
  panelRead: FilePreview
  panelSave: {path: string; revision: string}
  panelReveal: boolean | null
  panelChanges: ChangeList
  panelDiff: {diff: string; truncated: boolean}
  panelSideChatSend: SentMessage
  panelOpenEditor: PluginFileOpen | null
  panelFileMenu: 'preview' | PluginFileOpen | null | void
}
