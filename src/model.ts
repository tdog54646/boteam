import type { DelegationFacts, DraftReceipt, HistoryPage, ViewActivity, ViewVersion } from '../shared/contracts/workspace-views.mts';
import type { WorkspaceSnapshot } from "../shared/renderer-models.mts";
import type { delegationViews } from "./botDelegationViews.ts";
export type * from "../shared/renderer-models.mts";
import type { Invoke, CommandName, CommandCall, CommandArgs, CommandResult } from "../shared/ipc.mts";
export type { Invoke, CommandMap, CommandName, CommandArgs, CommandResult, CommandCall } from "../shared/ipc.mts";

export type { Translate } from "./preferenceChoices.ts";
export type SelectPage = (page: string) => void;
export type ShowError = (message: string) => void;
export type OpenChat = (chatId: string, taskId?: string) => void;
export type { Awaitable } from "../shared/async-types.mts";

export interface WindowView {
  version: ViewVersion;
  refreshAt: number;
  receipts: DraftReceipt[];
  activity: Omit<ViewActivity,"live">;
  delegations: DelegationFacts;
  page: (Omit<HistoryPage,"messages"|"tasks"> & {pinned: number; firstId?:string; lastId?:string}) | null;
  historyVersion: number;
  sideVersion: number;
}
export interface RendererState extends WorkspaceSnapshot {
  view?: WindowView;
  timeline: WorkspaceSnapshot["messages"];
  taskTimeline: WorkspaceSnapshot["tasks"];
  delegation: ReturnType<typeof delegationViews>;
}

export type Refresh = (incremental?: boolean) => Promise<RendererState>;

export interface WorkspaceProps {
  state: RendererState;
  invoke: Invoke;
  refresh: Refresh;
}
export interface SettingsProps extends WorkspaceProps {
  page: string;
}

export type LocalAgent = (typeof import("../shared/agent-catalog.mts").agentCatalog)[number];
export type Timer = ReturnType<typeof setTimeout>;
export type PickId = (id: string) => void;

export interface AccountRailProps {
  providerAccounts?: WorkspaceSnapshot["agentSettings"]["providerAccounts"];
  accounts: WorkspaceSnapshot["accounts"];
  quotas: WorkspaceSnapshot["quotas"];
  accountTokenUsage: import("./accountTokenUsage.ts").TokenUsage;
  invoke: Invoke;
}

export interface MenuAnchor {
  anchor?: HTMLElement;
  x?: number;
  y?: number;
}

export interface ChatActionPayload {
  x?: number;
  y?: number;
  botId?: string | null;
  target?: string;
  throughMessageId?: string;
  sectionId?: string | null;
  projectId?: string | null;
}

export interface MenuItem {
  id: string;
  text: string;
  icon?: import("lucide-react").LucideIcon;
  description?: string;
  key?: string;
  payload?: ChatActionPayload & {key?: keyof typeof import("./preferenceChoices.ts").choices, value?: string};
  selected?: boolean;
  disabled?: boolean;
  danger?: boolean;
  children?: MenuItem[];
}

export interface NavigationHistory {
  back: boolean;
  forward: boolean;
  move: (direction: number) => void;
}

export type ChatAction = (action: string, item: {id: string}, payload?: ChatActionPayload) => void;
export type ShowChatMenu = (chat: {id: string}, anchor: MenuAnchor, variant: string) => void;

export type ProjectAction = "setProjectPinned" | "moveProjectToSection" | "revealProjectFolder" | "openProjectFolder";
export interface InitialChatProject {
  chatId: string;
  expectedProjectId: string | null;
  expectedProjectCwd?: string | null;
}

export interface ProjectChooserProps {
  projects: WorkspaceSnapshot["projects"];
  projectId?: string | null;
  onSelect: (id: string | null) => void;
  onCreate: () => void;
  disabled?: boolean;
}

export type AppDialog = {id?: string, returnTo?: AppDialog} & (
  | {type: "bot", key?: string, template?: import("../shared/renderer-models.mts").BotTemplate}
  | {type: "chat" | "group" | "draftGroup", kind?: "group", projectId?: string}
  | {type: "login" | "removeBot", id: string}
  | {type: "search" | "activity"}
  | {type: "chatAction", id: string, action: string}
  | {type: "channelSetup", id: string, botId?: string, requestId?: string}
  | {type: "project", initialFolder?: string, initialChat?: InitialChatProject, onCreated?: PickId}
  | {type: "projectAction", id: string, action: "section" | "remove" | "archive", expectedChatIds?: string[]}
  | {type: "directory", id: string, action: string, payload: ChatActionPayload,
     directories: CommandResult<"chatDirectories">}
);
export type OpenDialog = (dialog: AppDialog) => void;

export interface SettingsNavigationProps extends SettingsProps {
  open: OpenDialog;
  select: SelectPage;
}

export type OpenTarget = CommandResult<"chatOpenTargets">[number];
export interface ChatMenu {
  chatId: string;
  anchor: MenuAnchor;
  variant: string;
}

export interface InstalledAgents {
  agents: LocalAgent[];
  loading: boolean;
  error: string;
  retry: () => void;
}
export type OpenBotHome = (id: string, tab?: string, section?: string) => void;
export type ContextTrigger = React.MouseEvent<HTMLElement> | React.KeyboardEvent<HTMLElement>;
export type RunCommand<K extends CommandName = CommandName> = (...args: CommandCall<K>) => Promise<boolean | undefined>;

export type AccountIdentity = Pick<import("../shared/renderer-models.mts").Account, "id" | "provider" | "status" | "identity">
  & Partial<import("../shared/renderer-models.mts").Account>;
export type ShareSelection = Required<Pick<CommandArgs<"botCloudPublish">,
  "revision" | "includeSoul" | "includeMemory" | "automationSelection">>;
export type { ScheduleInput } from "../shared/chat-commands.mts";

export type ChannelCall<K extends Extract<CommandName, `channel${string}`>> = {
  [M in K]: [method: M, payload: Omit<CommandArgs<M>, "id">]
}[K];
export type ChannelPlatform = ReturnType<typeof import("../shared/channel-catalog.mts").platformById>;
export interface ChannelBinding {
  platform: ChannelPlatform;
  config?: WorkspaceSnapshot["channels"][number];
  invoke: Invoke;
}

export type FileReference = Pick<CommandArgs<"panelFileMenu">, "path" | "line" | "column" | "endLine">;
export interface MarkdownLinks {
  onOpenFile: (ref: FileReference, event?: React.MouseEvent) => void;
  onOpenUrl: (url: string) => void;
  onOpenChatLink: (url: string) => void;
}
export type ItemResource =
  | ({type: "file", allowWorkspaceAbsolute: boolean, botId: string} & FileReference)
  | {type: "url", url: string, botId: string};
export interface ItemNavigation {
  onOpenChat: OpenChat;
  onOpenItemResource: (chatId: string, request: ItemResource) => void;
}
export type { ItemPatch } from "../shared/contracts/bot-items.mts";
export type ItemAction = "botSetItem" | "botItemComment" | "openChatLink";
export interface ItemControls {
  busy: boolean;
  act: RunCommand<ItemAction>;
  onOpenItem: (id: string, siblings?: string[]) => void;
}
export interface QuestionHandle {
  type: (words: string, attachmentIds: string[]) => Promise<boolean>;
}
export type AnswerChoice = (
  words: string, editFirst: boolean, submission?: CommandArgs<"botItemComment">["submission"],
  attachmentIds?: string[], asComment?: boolean
) => Promise<boolean | undefined> | undefined;

export interface BotBinding {
  bot: WorkspaceSnapshot["bots"][number];
  invoke: Invoke;
}
export interface ProfilePageProps extends BotBinding {
  onOpenFile: () => void;
  memoryRunId?: string | null;
}
