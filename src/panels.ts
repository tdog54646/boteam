import type { PanelMethod, PanelScope, DeliveryTarget } from "../shared/panel-commands.mts";
import type { Annotation, CommandArgs, CommandResult, FileReference } from "./model.ts";

// Bind the workspace context once without changing which payload and response
// correspond to each panel command.
export type SideAction = "panelSideChatSend" | "discardAnnotationImage" | "cancel" | "answerQuestions" | "approve";
export type ViewMode = "preview" | "source";
export type PanelCall = <K extends PanelMethod | SideAction>(method: K, payload: CommandArgs<K>) => Promise<CommandResult<K>>;
export function bindPanel(call: PanelCall, scope: PanelScope): PanelCall {
  return (method, payload) => call(method, { ...payload, ...scope });
}

export type FileData = CommandResult<"panelRead">;
export type FileSave = CommandResult<"panelSave"> | {error: string};
export interface FileDraft {
  name: string;
  content: string;
  file: FileData | null;
  saving?: Promise<FileSave>;
}

export interface PanelDetails extends Partial<FileReference> {
  delivery?: DeliveryTarget;
  botId?: string;
  fileTaskId?: string;
  title?: string;
  directory?: string;
  location?: string;
  url?: string;
  newTab?: boolean;
  allowWorkspaceAbsolute?: boolean;
  agentKey?: string | null;
  selection?: Annotation;
  attachmentId?: string;
  jumpSeq?: number;
  focusSeq?: number | string;
  dirty?: boolean;
  draft?: FileDraft | null;
}

export type PanelTarget = PanelDetails & (
  | {type: "file", path: string}
  | {type: "url", url: string}
  | {type: "attachment", attachmentId: string}
  | {type: "home" | "files" | "page" | "changes" | "terminal" | "sidechat" | "agents"}
);
export type PanelTab = PanelTarget & {id: string};
export type PanelRequest = PanelTarget & {id: number};
export type OpenPanel = (target: PanelTarget, event?: React.MouseEvent) => void;
export type ShowPanel = (target?: PanelTarget | {type: "botProfile", section: string, botId: string, memoryRunId?: string}, key?: string) => void;

export interface PreviewSource {
  "data-annotation-source": string;
  "data-annotation-source-id": string;
  "data-annotation-bot-id"?: string | null;
}
export interface PreviewSurface {
  annotation?: PreviewSource;
  zoom?: number;
  regionMode?: boolean;
}
