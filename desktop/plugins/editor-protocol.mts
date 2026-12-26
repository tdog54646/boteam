import type { EditorContent } from './editor-files.mts'

export type EditorAppearance={language:'zh'|'en';dark:boolean}
export type DocumentState={content:EditorContent; readOnly:boolean;version:number}
export type EditorStart=DocumentState & {view?:unknown;storage:Record<string,string>}
export type EditorRequest=
  | {kind:'flush'|'snapshot'}
  | {kind:'saved';revision:number}
  | {kind:'outside';doc:DocumentState}
  | {kind:'theme';dark:boolean}
  | {kind:'storage';key:string;value:string|null}
export type EditorReply={dirty:boolean;revision:number;content?:EditorContent}
export type EditorUpdate=
  | {kind:'dirty';dirty:boolean}
  | {kind:'view';value:unknown}
  | {kind:'storage';key:string;value:string|null}
export type EditorBridge={
  start:()=>Promise<EditorStart>
  update:(item:EditorUpdate)=>void
  subscribe:(respond:(message:EditorRequest)=>Promise<EditorReply>)=>void
  exportFile:(input:unknown)=>Promise<{status:'saved'|'cancelled'}>
  openLink:(url:string)=>Promise<{opened:boolean}>
}
export type EditorOptions=EditorAppearance & {links:boolean;exportFiles:boolean}
