import type { FileReference, Invoke, LocalePair, Participant, RendererState, Translate } from "./model.ts";
import { useFileMenu, useNewDrawing, useOpenInEditor } from "./fileMenu";
import { useLanguage } from "./preferences";
import React, { lazy, Suspense, useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import {
  Bot, Check, ChevronDown, Ellipsis, File, FileDiff, FileText, Folder, Folders, Globe2, LayoutGrid,
  List, Maximize2, MessageSquare, Minimize2, PanelRight, PenTool, Plus, Search, SquareTerminal, X,
  type LucideIcon,
} from "lucide-react";
import { SourceAttachmentView } from "./SourceAttachmentView";
import { SubagentsPanel } from "./Subagents";
import { WorkspaceSideChat, sideChatDraftScope } from "./WorkspaceSideChat";
import { addComposerAnnotation } from "./composerDrafts";
import { parseFileReference } from "../shared/file-preview-rules.mts";
import { errorText, IconButton, Spinner } from "./ui";
import {
  BrowserView, ChangesView, DocumentView, FilesView, webAddress,
} from "./WorkspaceViews";
import "./workspace-panel.css";

import type { FileEntry } from "../shared/panel-commands.mts";
import type { Subagent } from "./subagentStatus.ts";
import { bindPanel, type FileDraft, type OpenPanel, type PanelCall, type PanelTab, type PanelDetails, type PanelRequest, type PanelTarget } from "./panels.ts";

type TabPatch = Pick<PanelDetails, "title" | "location" | "botId" | "focusSeq" | "dirty" | "draft" | "agentKey" | "line" | "column" | "endLine" | "jumpSeq" | "allowWorkspaceAbsolute">
  | { type: "file", path: string, dirty: boolean };
interface WorkspacePanelProps {
  chatId?: string;
  botId?: string;
  draftScope: string;
  initialProjectCwd?: string | null;
  bots?: Participant[];
  agents?: Subagent[];
  invoke: Invoke;
  state: RendererState;
  request?: PanelRequest | null;
  visible?: boolean;
  expanded?: boolean;
  onToggleExpanded: () => void;
  onClose: () => void;
  onBotHome?: () => void;
}
interface TabContentProps extends Pick<WorkspacePanelProps, "chatId" | "initialProjectCwd" | "invoke" | "draftScope" | "state"> {
  bots: Participant[];
  agents: Subagent[];
  tab: PanelTab;
  active: boolean;
  openTab: (target: PanelTarget, replaceId?: string | null) => void;
  patchTab: (id: string, change: TabPatch) => void;
}
interface SearchResult { value: string, entries?: FileEntry[], truncated?: boolean, error?: string }
type ToolType = "page" | "changes" | "terminal" | "files" | "sidechat";

const TerminalView = lazy(() => import("./WorkspaceTerminal"));

// Keep uncommitted editors available when navigation unmounts a chat or changes its bot.
const draftsByScope = new Map<string, Map<string, PanelTab>>();

const tools: {type: ToolType, name: LocalePair, icon: LucideIcon}[] = [
  { type: "page", name: ["新建页面", "New page"], icon: FileText },
  { type: "changes", name: ["变更", "Changes"], icon: FileDiff },
  { type: "terminal", name: ["终端", "Terminal"], icon: SquareTerminal },
  { type: "files", name: ["文件", "Files"], icon: Folders },
  { type: "sidechat", name: ["侧边聊天", "Side chat"], icon: MessageSquare },
];
const icons: Record<string, LucideIcon> = { home: Plus, file: File, attachment: File, url: Globe2, agents: Bot, ...Object.fromEntries(tools.map((tool) => [tool.type, tool.icon])) };
function tabName(tab: PanelTab, tr: Translate) {
  if (tab.type === "agents") return tr("子智能体", "Subagents");
  return tab.title || tab.path?.split("/").at(-1) || (tab.url && new URL(tab.url).hostname)
    || tr(...(tools.find((tool) => tool.type === tab.type)?.name || ["新标签页", "New tab"]));
}
function newTab(details: PanelTarget): PanelTab {
  return { id: crypto.randomUUID(), ...details };
}

function Launcher({ call, open, sideChatAvailable }: {call: PanelCall, open: OpenPanel, sideChatAvailable: boolean}) {
  const tr = useLanguage();
  const newDrawing=useNewDrawing();
  const inEditor=useOpenInEditor(call);
  const [query, setQuery] = useState("");
  const [result, setResult] = useState<SearchResult | null>(null);
  const [menu, setMenu] = useState(false);
  const [list, setList] = useState(() => localStorage.getItem("boteam:panel-list") === "true");
  const menuRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const value = query.trim();
  let fileRef: FileReference | null = null;
  if (/^file:\/\//i.test(value)) fileRef = parseFileReference(value);
  else if (/^(?:\/|~\/|\.\.?\/|[a-z]:[\\/])/i.test(value)) fileRef = { path: value };
  const fileTab: PanelTarget | null = fileRef && { type: "file", ...fileRef, allowWorkspaceAbsolute: true };
  const url = webAddress(value);
  const explicitUrl = /^https?:\/\//i.test(value) && url;
  const searchFiles = Boolean(value && !explicitUrl && !fileRef);
  useEffect(() => {
    if (!searchFiles) return;
    let current = true;
    const timer = setTimeout(() => {
      call("panelSearch", { query: value }).then(
        (data) => { if (current) setResult({ value, entries: data.entries, truncated: data.truncated }); },
        (error: unknown) => { if (current) setResult({ value, error: errorText(error) }); },
      );
    }, 140);
    return () => { current = false; clearTimeout(timer); };
  }, [call, value, searchFiles]);
  useEffect(() => {
    if (!menu) return;
    function outside(event: PointerEvent) { if (!(event.target instanceof Node && menuRef.current?.contains(event.target))) setMenu(false); }
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [menu]);
  const entries = result?.value === value ? result.entries || [] : [];
  function choose(entry: FileEntry) {
    if (entry.kind === "directory") open({ type:"files", path:entry.path });
    else inEditor(entry.path,()=>open({ type:"file", path:entry.path }));
  }
  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!value) return;
    if (fileTab) { open(fileTab); return; }
    if (explicitUrl) { open({ type: "url", url }); return; }
    let matches = entries;
    if (result?.value !== value) {
      try {
        const data = await call("panelSearch", { query: value });
        matches = data.entries;
      } catch (error) {
        if (inputRef.current?.value.trim() === value) setResult({ value, error: errorText(error) });
      }
      if (inputRef.current?.value.trim() !== value) return;
    }
    const name = value.toLowerCase();
    const exact = matches.find((entry) => entry.path.toLowerCase() === name)
      || matches.find((entry) => entry.name.toLowerCase() === name);
    if (exact) choose(exact);
    else if (url) open({ type: "url", url });
    else if (matches[0]) choose(matches[0]);
  }
  return <div className="wp-launcher">
    <div className="wp-launcher-inner">
      <div className="wp-search-area">
        <form className="wp-search" onSubmit={submit}>
          <Search size={16} strokeWidth={1.7} />
          <input ref={inputRef} aria-label={tr("搜索文件或输入网址", "Search files or enter a URL")} placeholder={tr("搜索文件或输入网址", "Search files or enter a URL")} autoComplete="off"
            spellCheck={false} value={query} onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => { if (event.key === "Escape") setQuery(""); }} />
          {query && <IconButton label={tr("清除搜索", "Clear search")} icon={X} onClick={() => setQuery("")} />}
        </form>
        {value && <div className="wp-search-results" aria-label={tr("工作区搜索结果", "Workspace search results")}>
          {fileTab && <button onClick={() => open(fileTab)} onContextMenu={event => open(fileTab, event)}>
            <File size={14} /><span>{tr("打开", "Open")} {fileTab.path}</span>
          </button>}
          {url && <button onClick={() => open({ type: "url", url })}><Globe2 size={14} /><span>{tr("打开", "Open")} {url}</span></button>}
          {searchFiles && (result?.value !== value ? <p><Spinner size={14} /> {tr("正在搜索…", "Searching…")}</p> :
            result.error ? <p role="alert">{result.error}</p> :
            entries.length ? entries.map((entry) =>
              <button key={entry.path} onClick={() => choose(entry)} title={entry.path}
                onContextMenu={event => open({ type: "file", path: entry.path }, event)}>
                {entry.kind === "directory" ? <Folder size={14} /> : <File size={14} />}
                <span>{entry.path}</span>
              </button>) : <p>{tr("没有找到相关文件", "No matching files")}</p>)}
          {searchFiles && result?.value === value && result.truncated && <p>{tr("可输入更完整的路径缩小范围。", "Enter a more specific path to narrow the search.")}</p>}
        </div>}
      </div>
      <div className="wp-launcher-heading">
        <span>{tr("打开", "Open")}</span>
        <div className="wp-more" ref={menuRef} onKeyDown={(event) => {
          if (event.key === "Escape") { setMenu(false); menuRef.current?.querySelector("button")?.focus(); }
        }}>
          <IconButton icon={Ellipsis} label={tr("打开选项", "Open options")} aria-expanded={menu} onClick={() => setMenu(!menu)} />
          {menu && <div className="wp-option-menu">
            {[{ value: false, Icon: LayoutGrid, label: tr("卡片视图", "Card view") }, { value: true, Icon: List, label: tr("列表视图", "List view") }]
              .map(({value, Icon, label}) => <button key={label} onClick={() => {
                setList(value);
                localStorage.setItem("boteam:panel-list", String(value));
                setMenu(false);
              }}><Icon size={14} />{label}{list === value && <Check size={13} />}</button>)}
          </div>}
        </div>
      </div>
      <div className={`wp-tiles ${list ? "wp-list-mode" : ""}`}>
        {newDrawing && <button onClick={newDrawing}>
          <PenTool size={16} strokeWidth={1.7}/><span>{tr("新建 Excalidraw 画布","New Excalidraw drawing")}</span>
        </button>}
        {tools.filter(tool => tool.type !== "sidechat" || sideChatAvailable).map(({ type, name, icon: Icon }) =>
          <button key={type} onClick={() => open({ type })}>
            <Icon size={16} strokeWidth={1.7} /><span>{tr(...name)}</span>
          </button>)}
      </div>
    </div>
  </div>;
}

function TabContent({ tab, chatId, initialProjectCwd, active, invoke, bots, agents, openTab, patchTab, draftScope, state }: TabContentProps) {
  const tr = useLanguage();
  const call = useMemo(() => bindPanel(invoke, {
    chatId, botId: tab.botId, fileTaskId: tab.fileTaskId, expectedProjectCwd: initialProjectCwd,
  }), [invoke, chatId, tab.botId, tab.fileTaskId, initialProjectCwd]);
  const setTitle = useCallback((title: string) => patchTab(tab.id, { title }), [tab.id, patchTab]);
  const onNavigate = useCallback((location: string) => patchTab(tab.id, { location }), [tab.id, patchTab]);
  function onDraft(draft: FileDraft | null) {
    if (draft) {
      const saved = draftsByScope.get(draftScope) || new Map<string, PanelTab>();
      saved.set(tab.id, { ...tab, draft, dirty: true });
      draftsByScope.set(draftScope, saved);
    } else {
      const saved = draftsByScope.get(draftScope);
      saved?.delete(tab.id);
      if (!saved?.size) draftsByScope.delete(draftScope);
    }
    if (Boolean(draft) !== Boolean(tab.dirty)) patchTab(tab.id, { dirty: Boolean(draft), draft: undefined });
  }
  const fileMenu = useFileMenu(invoke);
  function open(details: PanelTarget, event?: React.MouseEvent) {
    const next = { botId: tab.botId, fileTaskId: tab.fileTaskId, ...details };
    const preview = () => openTab(next, tab.type === "home" ? tab.id : null);
    if (event && next.type === "file") {
      const {path, line, endLine, column, allowWorkspaceAbsolute, botId, fileTaskId} = next;
      fileMenu(event, {path, line, endLine, column, allowWorkspaceAbsolute, botId, fileTaskId, chatId, expectedProjectCwd: initialProjectCwd}, preview);
    }
    else preview();
  }
  let view: React.ReactNode;
  switch (tab.type) {
    case "sidechat": {
      if (!chatId) break;
      const actor = bots.find(bot => bot.id === tab.botId);
      const thread = state?.sideChats?.find(item => item.parentId === chatId && item.botId === tab.botId && item.accountId === actor?.accountId);
      view = <WorkspaceSideChat key={JSON.stringify([tab.botId,actor?.accountId])} invoke={invoke} revision={state?.view?.sideVersion} tab={tab} chatId={chatId} bots={bots} thread={thread} active={active} call={call} open={open}
        chooseBot={next => openTab({type:"sidechat",botId:next},tab.id)} />;
      break;
    }
    case "agents": view = chatId && <SubagentsPanel agents={agents} agentKey={tab.agentKey} chatId={chatId} invoke={invoke} activeTab={active}
      open={open} select={agentKey => patchTab(tab.id, { agentKey })} />; break;
    case "attachment": view = chatId && <SourceAttachmentView chatId={chatId} attachmentId={tab.attachmentId}
      title={tab.title} invoke={invoke} onOpenUrl={url => open({type:"url",url})} />; break;
    case "files": view = <FilesView initialPath={tab.path} call={call} open={open} />; break;
    case "changes": view = <ChangesView active={active} call={call} open={open} delivery={tab.delivery} botId={tab.botId}/>; break;
    case "terminal": view = <Suspense fallback={<div className="wp-empty"><Spinner /> {tr("正在打开终端…", "Opening terminal…")}</div>}>
      <TerminalView active={active} call={call} />
    </Suspense>; break;
    case "file":
    case "page":
      view = <DocumentView tab={tab} call={call} open={open} onDraft={onDraft}
        onSaved={(path) => patchTab(tab.id, { type: "file", path, dirty: false })} />; break;
    case "url": view = <BrowserView url={tab.url} onNavigate={onNavigate} setTitle={setTitle} />; break;
    default: view = <Launcher call={call} open={open} sideChatAvailable={bots.length > 0 && state?.chats?.some(chat => chat.id === chatId && !chat.archived && chat.openMode !== "terminal")} />;
  }
  return <section className="wp-tab-body" role="tabpanel" aria-labelledby={"wp-tab-" + tab.id}
    id={"wp-panel-" + tab.id} hidden={!active}>
    {!tab.delivery && bots.length > 1 && (tab.type === "home" || tab.type === "files" || tab.type === "changes") &&
      <label className="wp-scope">
        <Folder size={13} />
        <select aria-label={tr("成员工作目录", "Member working directories")} value={tab.fileTaskId ? "task:" + tab.fileTaskId : tab.botId || bots[0]?.id}
          onChange={(event) => openTab({ type: tab.type, botId: event.target.value }, tab.id)}>
          {tab.fileTaskId && <option value={"task:" + tab.fileTaskId}>
            {bots.find(bot => bot.id === tab.botId)?.name} {tr("的并行工作树", "parallel worktree")}
          </option>}
          {bots.map((bot) => <option key={bot.id} value={bot.id}>{bot.name} {tr("的工作目录", " working directory")}</option>)}
        </select><ChevronDown size={12} />
      </label>}
    {view}
  </section>;
}

export function WorkspacePanel({ chatId, botId, draftScope, initialProjectCwd, bots = [], agents = [], invoke, visible = true, expanded = false,
  onToggleExpanded, onClose, onBotHome, request, state }: WorkspacePanelProps) {
  const tr = useLanguage();
  const fileMenu = useFileMenu(invoke);
  const [tabs, setTabs] = useState<PanelTab[]>(() => {
    const drafts = draftsByScope.get(draftScope);
    return drafts?.size ? [...drafts.values()] : [newTab({ type: "home", botId })];
  });
  const [selected, select] = useState(() => tabs[0]?.id);
  const [discard, setDiscard] = useState<string | null>(null);
  const openedRequest = useRef<number | null>(null);
  const patchTab = useCallback((id: string, change: TabPatch) => {
    setTabs((items) => items.map((item) => item.id === id ? { ...item, ...change } : item));
  }, []);
  function openTab(details: PanelTarget, replaceId?: string | null) {
    const next = newTab({ botId, ...details });
    if (next.type === "sidechat") {
      if (!chatId) return;
      next.botId = bots.find(bot => bot.id === next.botId)?.id || botId;
      if (next.selection) {
        addComposerAnnotation(sideChatDraftScope(chatId,next.botId),next.selection);
        delete next.selection;
      }
      const prior = tabs.find(tab => tab.type === "sidechat");
      if (prior) {
        patchTab(prior.id, {botId:next.botId,focusSeq:next.focusSeq || crypto.randomUUID()});
        select(prior.id);
        return;
      }
    }
    setTabs((items) => replaceId ? items.map((item) => item.id === replaceId ? next : item) : [...items, next]);
    select(next.id);
    setDiscard(null);
  }
  const openRequestedTab = useEffectEvent((request: PanelRequest) => {
    const { id, ...details } = request;
    if (details.type === "url") {
      const location = webAddress(details.url || "");
      if (!location) return;
      details.url = location;
      if (details.newTab) {
        openTab({ type: "url", url: details.url });
        return;
      }
    }
    const current = tabs.find((tab) => tab.id === selected);
    if (details.type === "sidechat") {
      openTab({...details,focusSeq:id},current?.type === "home" ? current.id : null);
      return;
    }
    const existing = tabs.find((tab) => tab.type === details.type &&
      (tab.botId || botId) === (details.botId || botId) && tab.fileTaskId === details.fileTaskId &&
      JSON.stringify(tab.delivery) === JSON.stringify(details.delivery) &&
      tab.path === details.path && (tab.location || tab.url) === details.url &&
      tab.attachmentId === details.attachmentId);
    if (existing) {
      if (details.type === "agents") patchTab(existing.id, { agentKey: details.agentKey });
      if (details.type === "file") {
        patchTab(existing.id, {
          line: details.line ?? null,
          column: details.column ?? null,
          endLine: details.endLine ?? null,
          allowWorkspaceAbsolute: Boolean(existing.allowWorkspaceAbsolute || details.allowWorkspaceAbsolute),
          jumpSeq: id,
        });
      }
      select(existing.id);
    }
    else openTab({ ...details, ...(details.type === "file" && { jumpSeq: id }) }, current?.type === "home" ? current.id : null);
  });
  useEffect(() => {
    if (!visible || !request || request.id === openedRequest.current) return;
    openedRequest.current = request.id;
    openRequestedTab(request);
  }, [request, visible]);
  useEffect(() => {
    if (visible) document.getElementById("wp-tab-" + selected)?.parentElement?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [selected, visible]);
  function closeTab(id: string, confirmed = false) {
    const index = tabs.findIndex((tab) => tab.id === id);
    const tab = tabs[index];
    if (!tab) return;
    if (tab.dirty && !confirmed) { select(id); setDiscard(id); return; }
    setDiscard(null);
    const drafts = draftsByScope.get(draftScope);
    drafts?.delete(id);
    if (!drafts?.size) draftsByScope.delete(draftScope);
    const rest = tabs.filter((tab) => tab.id !== id);
    const neighbor = rest[index] ?? rest.at(-1);
    if (!neighbor) {
      const home = newTab({ type: "home", botId });
      setTabs([home]);
      select(home.id);
      onClose();
    } else {
      setTabs(rest);
      if (id === selected) select(neighbor.id);
    }
  }
  return <aside className={`workspace-panel ${expanded ? "wp-expanded" : ""}`} aria-label={tr("右侧工作区", "Workspace panel")} hidden={!visible}>
    <header className="wp-header">
      <div className="wp-tabs" role="tablist" aria-label={tr("工作区标签", "Workspace tabs")}>
        {tabs.map((tab, i) => {
          const name = tabName(tab, tr);
          const Icon = icons[tab.type] || File;
          return <div className={`wp-tab ${selected === tab.id ? "selected" : ""}`} key={tab.id}>
            <button className="wp-tab-select" role="tab" aria-selected={selected === tab.id}
              id={"wp-tab-" + tab.id} aria-controls={"wp-panel-" + tab.id} title={name}
              tabIndex={selected === tab.id ? 0 : -1} onClick={() => select(tab.id)}
              onContextMenu={tab.type === "file" ? event => fileMenu(event, {
                chatId, botId: tab.botId, path: tab.path, line: tab.line, column: tab.column, fileTaskId: tab.fileTaskId, expectedProjectCwd: initialProjectCwd,
              }, () => select(tab.id)) : undefined}
              onKeyDown={(event) => {
                if (event.key === "Delete") { event.preventDefault(); closeTab(tab.id); return; }
                const shortcuts: Record<string, number> = { ArrowRight: (i + 1) % tabs.length, ArrowLeft: (i + tabs.length - 1) % tabs.length,
                  Home: 0, End: tabs.length - 1 };
                const index = shortcuts[event.key];
                if (index === undefined) return;
                const target = tabs[index];
                if (!target) return;
                event.preventDefault();
                select(target.id);
                document.getElementById("wp-tab-" + target.id)?.focus();
              }}><Icon size={15} /><span>{name}{tab.dirty && " ·"}</span></button>
            <IconButton icon={X} label={tr("关闭标签页 ", "Close tab ") + name} onClick={() => closeTab(tab.id)} />
          </div>;
        })}
      </div>
      <IconButton icon={Plus} label={tr("添加标签页", "Add tab")} onClick={() => openTab({ type: "home" })} />
      <div className="wp-header-spacer" />
      {onBotHome && <IconButton icon={Bot} label={tr("返回 Bot 主页", "Back to bot home")} onClick={onBotHome} />}
      <IconButton icon={expanded ? Minimize2 : Maximize2} label={expanded ? tr("恢复侧栏大小", "Restore sidebar width") : tr("展开工作区", "Expand workspace")}
        onClick={onToggleExpanded} />
      <IconButton icon={PanelRight} label={tr("关闭右侧工作区", "Close workspace")} className="wp-toggle" onClick={onClose} />
    </header>
    {discard && <div className="wp-discard" role="alert">
      <span>{tr("页面有未保存的修改。", "This page has unsaved changes.")}</span>
      <button onClick={() => setDiscard(null)}>{tr("继续编辑", "Keep editing")}</button>
      <button onClick={() => closeTab(discard, true)}>{tr("放弃并关闭", "Discard and close")}</button>
    </div>}
    {tabs.map((tab) => <TabContent key={tab.id} tab={tab} chatId={chatId} initialProjectCwd={initialProjectCwd} active={visible && selected === tab.id}
      invoke={invoke} bots={bots} agents={agents} state={state} draftScope={draftScope} openTab={openTab} patchTab={patchTab} />)}
  </aside>;
}
