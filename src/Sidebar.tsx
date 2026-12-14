import { useSearch } from "./workspace/useQuery";
import type { Chat, ChatAction, ChatDraft, CommandCall, ProjectAction, ContextTrigger, InstalledAgents, MenuAnchor, NavigationHistory, OpenBotHome, OpenChat, OpenDialog, PickId, Project, SelectPage, ShowChatMenu, Timer, WorkspaceProps } from "./model.ts";
import { BotAvatar } from "./BotAvatar";
import { SidebarBotHeading } from "./SidebarBotHeading";
import { agentsById } from "../shared/agent-catalog.mts";
import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Bot, ChevronDown, ClipboardList, Ellipsis, Folder, FolderOpen, Plus,
  FolderPlus, House, ListFilter, MessageSquare, Pin, PinOff, Search,
  Settings, SlidersHorizontal, SquarePen, UsersRound,
} from "lucide-react";
import { IconButton, Notice, ProviderIcon, errorText } from "./ui";
import {
  ChatRows, MenuItem, RailTaskState, shortDate, SidebarPopup, SidebarSection, type ChatRowProps,
  type SidebarAnchor,
} from "./SidebarParts";
import { SidebarTitlebar } from "./WorkspaceNavigation";
import { useLanguage, usePreferences } from "./preferences";
import { shortcutLabel } from "./shortcuts";
import { ProjectMenu } from "./ProjectMenu";
import { ChatRowTitle } from "./ChatRowTitle";
import { delegationWorkStatus } from "./botDelegationViews";
import { sidebarBotActivity } from "./sidebarBotActivity";
import { sidebarBotChats } from "./sidebarBotChats";
import { chatSearch } from "./chatSearch";
import "./project-sidebar.css";

import type { DelegationView } from "./botDelegationViews.ts";

import { booleanFlags, readStoredObject } from "./storedValues.ts";

interface SidebarPreferences {
  grouped?: boolean;
  recentProjects?: boolean;
  folded?: Record<string, boolean>;
  sort?: string;
  filter?: string;
}
type PopupType = "workbench" | "agent" | "layout" | "recent" | "bot-settings" | "bot-add";
type SidebarMenu =
  | (SidebarAnchor & {type: PopupType | "project", projectId?: string})
  | {type: "projectMenu", projectId: string, anchor: MenuAnchor, keyboard?: never}
  | {type: "botMenu", botId: string, anchor: MenuAnchor, keyboard?: never, projectId?: never};

interface BotChatTreeProps {
  bot: WorkspaceProps["state"]["bots"][number];
  sideChats: Chat[];
  work: DelegationView[];
  activity: ReturnType<typeof sidebarBotActivity>;
  rowProps: ChatRowProps;
  openHome: OpenBotHome;
  openTask: OpenChat;
}
interface SidebarProps extends WorkspaceProps {
  page: string;
  select: SelectPage;
  prepareConversation: () => void;
  open: OpenDialog;
  disabled: boolean;
  collapse: () => void;
  history: NavigationHistory;
  onChatMenu: ShowChatMenu;
  onChatAction: ChatAction;
  menuChatId?: string | null;
  onNewChat: (projectId?: string) => void;
  installed: InstalledAgents;
  selectedProvider?: string;
  onSelectAgent: PickId;
  preparing: boolean;
  openBotHome: OpenBotHome;
  openBotSideChat: PickId;
  onBotSettings: PickId;
  onOpenTask: OpenChat;
  draftingBotId?: string;
  legacyDrafts: [string, ChatDraft][];
  dialogOpen: boolean;
}

const noProjects: Project[] = [];
const preferenceKey = "boteam.sidebar.preferences.v1";
function preferences(): SidebarPreferences {
  const { grouped, recentProjects, filter, sort, folded } = readStoredObject(preferenceKey);
  return {
    ...(typeof grouped === "boolean" && { grouped }),
    ...(typeof recentProjects === "boolean" && { recentProjects }),
    ...(typeof filter === "string" && { filter }),
    ...(typeof sort === "string" && { sort }),
    folded: booleanFlags(folded),
  };
}

function BotChatTree({ bot, sideChats, work, activity, rowProps, openHome, openTask }: BotChatTreeProps) {
  const t = useLanguage();
  const [showAll, setShowAll] = useState(false);
  const { rows, hasMore } = sidebarBotChats(sideChats, work, showAll);
  return <div className="project-chats" id={"bot-chats-" + bot.id}>
    <button className="rail-row thread-row" onClick={() => openHome(bot.id)}>
      <span className="rail-chat-origin"><House/><RailTaskState status={activity.byChat.get(bot.homeChatId || "")}/></span>
      <span>{t("主聊天", "Home chat")}</span>
    </button>
    {rows.map(({chat, work}) => {
      if (chat) return <ChatRows key={chat.id} {...rowProps} chats={[chat]} botChatStatus={activity.byChat}/>;
      const instruction = work.instruction || t("任务", "Task");
      const type = work.mode === "review" ? t("群内审查", "Group review") : t("群内任务", "Group task");
      return <button type="button" className="rail-row thread-row" key={work.childTaskId}
        title={`${type} · ${work.targetChat?.name} · ${instruction}`}
        onClick={() => openTask(work.childChatId, work.childTaskId)}>
        <span className="rail-chat-origin"><ClipboardList size={14} aria-hidden="true"/>
          <RailTaskState status={delegationWorkStatus(work)}/></span>
        <ChatRowTitle>{instruction}</ChatRowTitle>
        {Boolean(work.unread) && <i className="chat-unread-dot" role="img" aria-label={t("未读", "Unread")}/>}
      </button>;
    })}
    {hasMore && <button type="button" className="rail-row thread-row sidebar-bot-more"
      aria-expanded={showAll} onClick={() => setShowAll(value => !value)}>
      <Ellipsis size={14}/><span>{showAll ? t("收起", "Show less") : t("更多", "More")}</span>
    </button>}
  </div>;
}

export function Sidebar({ state, page, select, prepareConversation, open, disabled, collapse, history, onChatMenu, onChatAction,
  menuChatId, invoke, refresh, onNewChat, installed, selectedProvider, onSelectAgent, preparing, openBotHome, openBotSideChat, onBotSettings, onOpenTask, draftingBotId, legacyDrafts, dialogOpen }: SidebarProps) {
  const { t, shortcuts } = usePreferences();
  const filters = [["all", t("全部", "All")], ["unread", t("未读", "Unread")], ["running", t("进行中", "Running")]];
  const [prefs, setPrefs] = useState(preferences);
  const [popup, setPopup] = useState<SidebarMenu | null>(null);
  const [error, setError] = useState("");
  const [picking, setPicking] = useState(false);
  const timer = useRef<Timer | undefined>(undefined);
  const projects = disabled ? noProjects : state.projects || noProjects;
  const bots = state.bots.filter(bot => !bot.archived);
  const selectedAgent = agentsById[selectedProvider || ""];
  const chats = state.chats;
  const { delegation, timeline, taskTimeline, messages } = state;
  const summary = state.view?.activity;
  const activity = useMemo(() => sidebarBotActivity({ chats, tasks: summary?.tasks ?? taskTimeline, messages: summary ? [] : timeline }, delegation),
    [chats, summary?.tasks, taskTimeline, timeline, delegation]);
  const { runningIds } = activity;
  const previews = useMemo(()=>summary ? new Map(summary.previews.map(p=>[p.botId,p.text])) :
    messages===timeline ? activity.previews : activity.readPreviews(messages),[summary,messages,timeline,activity]);
  const project = popup?.projectId ? projects.find(p => p.id === popup.projectId) : undefined;
  const sections = state.chatSections || [];
  const filter = prefs.filter || "all";
  const grouped = prefs.grouped !== false;
  const visible = disabled ? [] : chats.filter(c => !c.archived);
  const bySideBot = Map.groupBy(visible, chat => chat.sideBotId);
  const byChat = new Map(chats.map(chat => [chat.id, chat]));
  const botGroups = visible.filter(chat => chat.kind === "group");
  const currentChat = byChat.get(page);
  const currentBot = bots.find(bot => bot.id === (currentChat?.homeBotId || currentChat?.sideBotId || draftingBotId) || page === "bot-settings:" + bot.id);
  const active = visible.filter(chat => chat.kind !== "group" && !chat.homeBotId && !chat.sideBotId);
  const matches = (c: Chat) => filter === "all" || (filter === "unread" ? c.unread : runningIds.has(c.id));
  const pinned = active.filter(c => c.pinned && matches(c));
  const regular = active.filter(c => !c.pinned && matches(c));
  const projectIds = new Set(projects.map(p => p.id));
  const sectionIds = new Set(sections.map(s => s.id));
  const free = regular.filter(c => !sectionIds.has(c.sectionId || ""));
  const byProject = Map.groupBy(free, chat => chat.projectId);
  const bySection = Map.groupBy(regular, chat => chat.sectionId);
  const recent = free.filter(c => !grouped || prefs.recentProjects || !projectIds.has(c.projectId || ""))
    .slice().sort((a, b) => prefs.sort === "created" ? b.creationOrder - a.creationOrder : b.updatedAt.localeCompare(a.updatedAt));
  const rowProps: ChatRowProps = { selected: page, select, prepareConversation, runningIds, onChatAction, menuChatId, onChatMenu: (...args) => { dismiss(); onChatMenu(...args); } };
  useEffect(() => {
    const changed = (e: StorageEvent) => { if (e.key === preferenceKey) setPrefs(preferences()); };
    window.addEventListener("storage", changed);
    return () => { clearTimeout(timer.current); window.removeEventListener("storage", changed); };
  }, []);
  useEffect(() => {
    clearTimeout(timer.current);
    setPopup(null);
  }, [page]);
  useEffect(() => {
    const anchor = popup?.type === "projectMenu" || popup?.type === "botMenu" ? popup.anchor.anchor : popup?.anchor;
    if (dialogOpen || (popup && !anchor?.isConnected)) {
      clearTimeout(timer.current);
      setPopup(null);
    }
  }, [dialogOpen, popup, projects, prefs]);
  function update(changes: SidebarPreferences) {
    const next = { ...preferences(), ...changes };
    setPrefs(next);
    try { localStorage.setItem(preferenceKey, JSON.stringify(next)); } catch {}
  }
  function disclosure(key: string, initial = true) {
    const expanded = prefs.folded?.[key] === undefined ? initial : !prefs.folded[key];
    return { expanded, toggle: () => update({ folded: { ...preferences().folded, [key]: expanded } }) };
  }
  function dismiss() { clearTimeout(timer.current); setPopup(null); }
  function show(event: React.MouseEvent<HTMLElement>, type: PopupType) {
    clearTimeout(timer.current);
    setPopup(popup?.type === type ? null : { type, anchor: event.currentTarget, keyboard: event.detail === 0 });
  }
  function choose(fn: () => void) {
    if (popup?.keyboard) (popup.trigger || popup.anchor)?.focus({ preventScroll: true });
    dismiss(); fn();
  }
  function delayClose() {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setPopup(current => current?.type === "project" ? null : current), 180);
  }
  function hoverProject(anchor: HTMLElement, projectId: string) {
    clearTimeout(timer.current);
    if (dialogOpen || (popup && popup.type !== "project")) return;
    timer.current = setTimeout(() => {
      if (anchor.isConnected) setPopup({ type: "project", projectId, anchor });
    }, 420);
  }
  function openProjectMenu(projectId: string, trigger: HTMLElement, point?: {x: number, y: number}) {
    clearTimeout(timer.current);
    const rect = trigger.getBoundingClientRect();
    setPopup({ type: "projectMenu", projectId, anchor: { anchor: trigger, x: point?.x ?? rect.left, y: point?.y ?? rect.bottom + 4 } });
  }
  async function importProject() {
    if (picking || disabled) return;
    dismiss(); setPicking(true); setError("");
    try {
      const folder = await invoke("pickDirectory");
      if (folder) open({ type: "project", initialFolder: folder });
    } catch (e) { setError(errorText(e)); }
    finally { setPicking(false); }
  }
  async function updateProject(...call: CommandCall<ProjectAction>) {
    try { setError(""); await invoke(...call); await refresh(); }
    catch (e) { setError(errorText(e)); }
  }
  function projectRows(list: Project[]) {
    return list.map(p => {
      const tree = disclosure("project:" + p.id);
      const children = byProject.get(p.id) || [];
      const FolderIcon = tree.expanded && children.length ? FolderOpen : Folder;
      const showing = project?.id === p.id;
      const menuOpen = showing && popup?.type === "projectMenu";
      function context(event: ContextTrigger, keyboard: boolean) {
        event.preventDefault();
        const trigger = event.currentTarget.querySelector<HTMLElement>(".project-toggle")!;
        openProjectMenu(p.id, trigger, keyboard || !("clientX" in event) ? undefined : { x: event.clientX, y: event.clientY });
      }
      return <div key={p.id} className="sidebar-project" data-project-id={p.id}>
        <div className={`sidebar-project-row ${showing ? "showing" : ""}`} onPointerEnter={e => {
          if (e.pointerType !== "touch") hoverProject(e.currentTarget, p.id);
        }} onPointerLeave={delayClose} onContextMenu={e => context(e, false)} onKeyDown={e => {
          if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) context(e, true);
        }}>
          <button className="rail-row project-toggle" title={p.name} aria-expanded={tree.expanded}
            onClick={() => { dismiss(); tree.toggle(); }}><FolderIcon/><span>{p.name}</span></button>
          <div className="project-row-tools">
            <IconButton icon={Ellipsis} label={p.name + " 的项目操作"} aria-expanded={menuOpen} aria-haspopup="menu"
              onClick={e => {
                if (menuOpen) dismiss();
                else openProjectMenu(p.id, e.currentTarget);
              }}/>
            <IconButton icon={SquarePen} label={"在 " + p.name + " 中新建聊天"} onClick={() => choose(() => onNewChat(p.id))}/>
          </div>
        </div>
        {tree.expanded && children.length > 0 && <div className="project-chats"><ChatRows {...rowProps} chats={children}/></div>}
      </div>;
    });
  }

  return <aside className="sidebar project-sidebar" aria-label={t("侧栏", "Sidebar")} onKeyDown={e => {
    if (e.key === "ArrowDown" && e.target instanceof HTMLElement && e.target.matches('button[aria-haspopup="menu"], button[aria-haspopup="dialog"]') && (!popup || popup?.type === "project")) {
      e.preventDefault(); e.target.click();
    }
  }}>
    <SidebarTitlebar collapse={collapse} history={history} disabled={disabled}/>
    <nav className="rail-primary" aria-label={t("工作台", "Workspace")}>
      <div className="workbench-heading">
        <button className="workbench-switch" aria-label={t("切换工作台", "Switch workspace")} aria-haspopup="menu" aria-expanded={popup?.type === "workbench"}
          disabled={disabled} onClick={e => show(e, "workbench")}>BoTeam <ChevronDown size={14}/></button>
        <IconButton label={t("整理侧边栏", "Organize sidebar")} icon={ListFilter} aria-haspopup="menu" aria-expanded={popup?.type === "layout"}
          className={filter !== "all" || !grouped ? "option-active" : ""} disabled={disabled} onClick={e => show(e, "layout")}/>
        <IconButton label={t("搜索对话", "Search chats")} icon={Search} disabled={disabled} onClick={() => choose(() => open({ type: "search" }))}/>
      </div>
      <button className="rail-row" aria-label={t("新建对话", "New chat")} disabled={disabled} onClick={() => choose(() => onNewChat())}>
        <SquarePen/><span>{t("新建对话", "New chat")}</span>{shortcuts.newChat && <kbd>{shortcutLabel(shortcuts.newChat)}</kbd>}
      </button>
      <button type="button" className="rail-row sidebar-quick-bot" aria-label={t("选择会话智能体", "Choose session agent")}
        title={t("选择会话智能体", "Choose session agent")} disabled={disabled || preparing}
        aria-haspopup="menu" aria-expanded={popup?.type === "agent"} onClick={e => show(e, "agent")}>
        {selectedAgent ? <ProviderIcon provider={selectedAgent.id} size="small"/> : <Bot/>}
        <span>{selectedAgent?.label || t("选择智能体", "Choose an agent")}</span><ChevronDown className="sidebar-bot-chevron"/>
      </button>
    </nav>
    <nav className="rail-history" aria-label={t("聊天列表", "Chat list")}>
      <SidebarSection title={t("Bots", "Bots")} {...disclosure("bots")} actions={<>
        <IconButton icon={SlidersHorizontal} label={t("Bot 设置", "Bot settings")} onClick={e => {
          if (!bots.length) return choose(() => open({ type: "bot" }));
          const target = currentBot ?? (bots.length === 1 ? bots[0] : undefined);
          if (target) return choose(() => onBotSettings(target.id));
          show(e,"bot-settings");
        }}/>
        <IconButton icon={Plus} label={t("添加 Bot 或群组", "Add bot or group")} aria-haspopup="menu"
          aria-expanded={popup?.type === "bot-add"} disabled={disabled} onClick={e => show(e, "bot-add")}/>
      </>}>
        <ChatRows {...rowProps} chats={botGroups} bots={bots} botChatStatus={activity.byChat}/>
        {bots.map(bot => {
          const sideChats = bySideBot.get(bot.id) || [];
          const botWork = delegation.byBot.get(bot.id) || [];
          const work = !disabled ? botWork : botWork.filter(item => item.scope === "direct");
          const current = currentBot?.id === bot.id;
          const tree = disclosure("bot:" + bot.id, current);
          const home = byChat.get(bot.homeChatId || "");
          const atHome = page === bot.homeChatId;
          const unread = Boolean(home?.unread || sideChats.some(chat => chat.unread) ||
            work.some(item => item.scope === "group" && item.unread && item.targetChat && !item.targetChat.archived));
          function activate() {
            if (atHome || !tree.expanded) tree.toggle();
            if (!atHome) openBotHome(bot.id);
          }
          return <div className="sidebar-bot" key={bot.id} data-bot-id={bot.id}>
            <SidebarBotHeading bot={bot} limit={activity.limits.get(bot.id)} openLimit={onOpenTask || select} status={activity.byBot.get(bot.id)} preview={previews.get(bot.id)} expanded={tree.expanded}
              atHome={atHome} current={current} unread={unread} onActivate={activate}
              onNewChat={() => { if (!tree.expanded) tree.toggle(); openBotSideChat(bot.id); }}
              menuAnchor={popup?.type === "botMenu" && popup.botId === bot.id ? popup.anchor : null}
              showMenu={anchor => { clearTimeout(timer.current); setPopup({ type: "botMenu", botId: bot.id, anchor }); }}
              dismiss={dismiss} openHome={openBotHome} openSettings={onBotSettings} remove={id => open({ type: "removeBot", id })}
              invoke={invoke} refresh={refresh} report={setError}/>
            {tree.expanded && <BotChatTree {...{bot,sideChats,work,activity,rowProps}} openHome={openBotHome} openTask={onOpenTask}/>}
          </div>;
        })}
        {legacyDrafts.map(([key, d]) => <button className="rail-row thread-row" key={key} onClick={() => select(key)}>
          <SquarePen/><span>{d.name || (d.kind === "group" ? t("Bot 群组", "Bot group") : bots.find(b => b.id === d.members[0])?.name)} · {t("草稿", "Draft")}</span></button>)}
      </SidebarSection>
      {(pinned.length > 0 || (grouped && projects.some(p => p.pinned))) && <SidebarSection title={t("置顶", "Pinned")} {...disclosure("pinned")}>
        <ChatRows {...rowProps} chats={pinned}/>{grouped && projectRows(projects.filter(p => p.pinned))}
      </SidebarSection>}
      {sections.map(s => <SidebarSection key={s.id} title={s.name} {...disclosure("section:" + s.id)}>
        <ChatRows {...rowProps} chats={bySection.get(s.id) || []}/>
        {grouped && projectRows(projects.filter(p => !p.pinned && p.sectionId === s.id))}
      </SidebarSection>)}
      {grouped && <SidebarSection title={t("项目", "Projects")} {...disclosure("projects")} actions={
        <IconButton icon={FolderPlus} label={t("导入本地项目", "Import local project")} className="project-import" disabled={disabled || picking} onClick={importProject}/>}>
        {projectRows(projects.filter(p => !p.pinned && !sectionIds.has(p.sectionId || "")))}
      </SidebarSection>}
      <SidebarSection title={t("最近", "Recent")} {...disclosure("recent")} actions={<>
        <IconButton label={t("最近聊天选项", "Recent chat options")} icon={SlidersHorizontal} aria-haspopup="menu" aria-expanded={popup?.type === "recent"}
          className={prefs.recentProjects || prefs.sort === "created" ? "option-active" : ""} disabled={disabled} onClick={e => show(e, "recent")}/>
        <IconButton label={t("开始新聊天", "Start new chat")} icon={SquarePen} disabled={disabled} onClick={() => choose(() => onNewChat())}/>
      </>}>
        <ChatRows {...rowProps} chats={recent}/>
        {!recent.length && !disabled && <div className="rail-empty">{filter !== "all" ? t("没有匹配的聊天", "No matching chats") : t("暂无聊天", "No chats yet")}</div>}
      </SidebarSection>
    </nav>
    <Notice>{error}</Notice>
    {popup?.type === "workbench" && <SidebarPopup popup={popup} close={dismiss} title={t("切换工作台", "Switch workspace")}>
      <MenuItem icon={<House size={15}/>} checked={true} onClick={() => choose(() => select("home"))}>{t("首页", "Home")}</MenuItem>
      <hr/><MenuItem icon={<FolderPlus size={15}/>} onClick={importProject}>{t("导入本地项目", "Import local project")}</MenuItem>
    </SidebarPopup>}
    {popup?.type === "agent" && <SidebarPopup popup={popup} close={dismiss} title={t("选择会话智能体", "Choose session agent")}>
      {installed.agents.map(agent => <MenuItem key={agent.id} icon={<ProviderIcon provider={agent.id} size="small"/>}
        radio checked={agent.id === selectedProvider} onClick={() => choose(() => onSelectAgent(agent.id))}>{agent.label}</MenuItem>)}
      {installed.loading && <div className="sidebar-menu-caption">{t("正在检测智能体…", "Finding agents…")}</div>}
      {!installed.loading && !installed.agents.length && <div className="sidebar-menu-caption">{installed.error || t("未检测到已启用的智能体", "No enabled agents found")}</div>}
      <hr/><MenuItem icon={<Settings size={15}/>} onClick={() => choose(() => select("local-accounts"))}>{t("管理智能体", "Manage agents")}</MenuItem>
    </SidebarPopup>}
    {popup?.type === "bot-settings" && <SidebarPopup popup={popup} close={dismiss} title={t("选择 Bot", "Choose a bot")}>
      {bots.map(bot => <MenuItem key={bot.id} icon={<BotAvatar bot={bot} size={18}/>} onClick={() => choose(() => onBotSettings(bot.id))}>{bot.name}</MenuItem>)}
    </SidebarPopup>}
    {popup?.type === "bot-add" && <SidebarPopup popup={popup} close={dismiss} title={t("添加 Bot 或群组", "Add bot or group")}>
      <MenuItem icon={<Bot size={16}/>} onClick={() => choose(() => open({ type: "bot" }))}>{t("新建 Bot", "New bot")}</MenuItem>
      <MenuItem icon={<UsersRound size={16}/>} onClick={() => choose(() => open({ type: "chat", kind: "group" }))}>{t("新建群组", "New group")}</MenuItem>
    </SidebarPopup>}
    {popup?.type === "layout" && <SidebarPopup popup={popup} close={dismiss} title={t("整理侧边栏", "Organize sidebar")}>
      <div className="sidebar-menu-caption">{t("整理侧边栏", "Organize sidebar")}</div>
      {([[true, t("分项目显示", "Group by project")], [false, t("合并显示", "Combined list")]] as const).map(([value,label]) => <MenuItem key={label} checked={grouped === value}
        onClick={() => choose(() => update({ grouped: value }))}>{label}</MenuItem>)}
      <hr/><div className="sidebar-menu-caption">{t("筛选条件", "Filter")}</div>
      {filters.map(([value,label]) => <MenuItem key={value} checked={filter === value} onClick={() => choose(() => update({ filter: value }))}>{label}</MenuItem>)}
    </SidebarPopup>}
    {popup?.type === "recent" && <SidebarPopup popup={popup} close={dismiss} title={t("最近聊天选项", "Recent chat options")}>
      {grouped && <><div className="sidebar-menu-caption">{t("显示", "Show")}</div><MenuItem checked={Boolean(prefs.recentProjects)} onClick={() => choose(() => update({ recentProjects: !prefs.recentProjects }))}>{t("项目中的聊天", "Project chats")}</MenuItem></>}
      <hr/><div className="sidebar-menu-caption">{t("排序方式", "Sort by")}</div>
      {[["updated",t("最近更新", "Last updated")],["created",t("创建时间", "Date created")]].map(([value,label]) => <MenuItem key={value} checked={(prefs.sort || "updated") === value}
        onClick={() => choose(() => update({ sort: value }))}>{label}</MenuItem>)}
    </SidebarPopup>}
    {project && popup?.type === "projectMenu" && <ProjectMenu project={project} sections={sections} chats={chats}
      anchor={popup.anchor} onClose={dismiss} open={open} invokeAction={updateProject}/>}
    {project && popup?.type === "project" && <SidebarPopup popup={popup} close={dismiss} title={project.name + " 项目详情"} card
      onEnter={() => clearTimeout(timer.current)} onLeave={delayClose}>
      <header><Folder size={16}/><strong>{project.name}</strong>
        <IconButton label={project.pinned ? t("取消置顶项目", "Unpin project") : t("置顶项目", "Pin project")} icon={project.pinned ? PinOff : Pin}
          onClick={() => choose(() => updateProject("setProjectPinned", { projectId: project.id, pinned: !project.pinned }))}/></header>
      <div className="project-chat-count"><MessageSquare size={15}/><span>{active.filter(c => c.projectId === project.id).length} {t("次聊天", "chats")}</span></div>
      {project.folders.length > 0 && <div className="project-card-folders">
        {project.folders.map(folder => <button key={folder} type="button" title={folder}
          onClick={() => choose(() => updateProject("openProjectFolder", {projectId: project.id, folder}))}><Folder size={15}/><span dir="rtl"><bdi dir="ltr">{folder}</bdi></span></button>)}
      </div>}
      <button type="button" className="project-edit" onClick={() => choose(() => open({ type: "project", id: project.id }))}><Settings size={15}/>{t("编辑项目", "Edit project")}</button>
    </SidebarPopup>}
  </aside>;
}
export function ChatSearch({ state, invoke, select, prepareConversation }: Pick<SidebarProps, "state" | "prepareConversation" | "invoke"> & {
  select: (chatId: string, messageId?: string) => void;
}) {
  const t = useLanguage();
  const [query, setQuery] = useState("");
  const term = query.trim();
  const continuationInputs = state.delegation.continuationInputs;
  const { chats, projects = noProjects, messages } = state;
  const projectNames = useMemo(() => new Map(projects.map(p => [p.id, p.name])), [projects]);
  const search = useMemo(() => chatSearch(chats, projects, continuationInputs), [chats, projects, continuationInputs]);
  const found = useSearch(invoke,state.view ? {scope:"workspace",query:term} : null,state.revision);
  const { results, hits } = useMemo(() => {
    const hits = new Map<string, string>();
    return { results: search(term, messages, hits, state.view ? found.data ?? [] : undefined), hits };
  }, [search, term, messages, !!state.view, found.data]);
  return (
    <div className="quick-search">
      <label className="quick-search-input">
        <Search size={16} />
        <input
          data-autofocus
          type="search"
          aria-label={t("搜索会话名称或消息", "Search chat names or messages")}
          placeholder={t("搜索聊天、消息、项目或文件夹", "Search chats, messages, projects or folders")}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      </label>
      <div className="search-results" aria-busy={found.loading}>
        {found.error && <Notice>{found.error}</Notice>}
        {results.map((chat) => {
          const Icon = chat.kind === "group" ? UsersRound : MessageSquare;
          return (
            <button key={chat.id} onPointerEnter={prepareConversation} onFocus={prepareConversation} onClick={() => select(chat.id, hits.get(chat.id))}>
              <Icon size={16} />
              <ChatRowTitle>{chat.name}</ChatRowTitle>
              {chat.projectId && projectNames.has(chat.projectId) && <small className="search-result-project">{projectNames.get(chat.projectId)}</small>}
              <time>{shortDate(chat.updatedAt)}</time>
            </button>
          );
        })}
        {!found.loading && !found.error && results.length === 0 && (
          <p>{term ? t("没有找到匹配的对话", "No matching chats") : t("暂无对话", "No chats yet")}</p>
        )}
      </div>
    </div>
  );
}
