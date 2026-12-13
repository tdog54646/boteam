import type { AppDialog, Bot, ChatDraft, CommandCall, CommandName, CommandResult, Invoke, RendererState, Timer, WorkspaceSnapshot } from "./model.ts";
import { isRecord } from "../shared/guards.mts";
import { FileMenuError } from "./fileMenu";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  CircleAlert,
  PanelLeftOpen,
  UsersRound,
  X,
} from "lucide-react";
import { LoginDialog } from "./Accounts";
import "./settings.css";
import { AgentSettings } from "./AgentSettings";
import { AppSettings } from "./AppSettings";
import { AgentTerminal } from "./AgentInstallation";
import { agentsById } from "../shared/agent-catalog.mts";
import { openAgentMode } from "../shared/agent-preferences.mts";
import { ChatToolbar } from "./ChatToolbar";
import { ChatActionMenu } from "./ChatActionMenu";
import { ChatActionDialog, useChatActions } from "./ChatActions";
import "./chat-management.css";
import { SelectionActions } from "./SelectionActions";
import { useWebLinkMenu, WebLinkMenu } from "./WebLinkMenu";
import { delegationViews } from "./botDelegationViews";
import { listSubagents } from "./subagentStatus";
import { Sidebar, ChatSearch } from "./Sidebar";
import { ProjectActionDialog, ProjectDialog } from "./ProjectDialog";
import { Home } from "./Home";
import { platformById } from "../shared/channel-catalog.mts";
import { ScheduleNavigation, SchedulesPage, scheduleCreatePages } from "./Schedules";
import { ArchivedChats, HistoryButtons, SidebarTitlebar, WorkspaceNavigation } from "./WorkspaceNavigation";
import { SettingsNavigation, settingsPages } from "./SettingsNavigation";
import { useInstalledAgents } from "./useInstalledAgents";
import { conversationActors, conversationSpeakers } from "./conversationActors";
import { useAccountTokenUsage } from "./accountTokenUsage";
import { useLanguage, usePreferences } from "./preferences";
import { shortcutFromEvent } from "./shortcuts";
import { composerScope, hasComposerDraft, pruneComposerDrafts, recoverComposerDraft, savedDraftScopes } from "./composerDrafts";
import { draftStorage } from "./draftStorage";
import { applyReplyUpdates, queueRefresh } from "../shared/workspace-updates.mts";
import {
  PANEL_MAX_WIDTH,
  PANEL_MIN_WIDTH,
  PANEL_WIDTH_KEY,
  PaneResizer,
  readStoredPaneWidth,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
  SIDEBAR_WIDTH_KEY,
  writeStoredPaneWidth,
} from "./PaneResizer";
import { Button, errorText, IconButton, lazyView, Modal, Notice, Spinner } from "./ui";

import type { ArgsFor, CommandRequest } from "../shared/ipc.mts";
import type { ChatCreation } from "../shared/chat-commands.mts";
import type { SourceControl, SourceDraft } from "./Composer";
import type { TaskFocus } from "./Conversation";
import type { BotSettingsProps } from "./BotSettings";
import type { PanelRequest, ShowPanel } from "./panels.ts";

type DraftPages = Record<string, ChatDraft>;
interface AgentLaunch { key?: string; replaceDraft?: ChatDraft }
type AppPanel = {key: string} & (
  | {kind: "workspace"; visible: boolean; expanded: boolean; request?: PanelRequest}
  | {kind: "bot"; botId: string; tab: string; section?: string; memoryRunId?: string; profileRequest?: number}
  | {kind: "groupItems"; itemId: string | null}
  | {kind: "closed"}
);

const BotList = lazyView(() => import("./Bots"), "BotList");
const BotDialog = lazyView(() => import("./Bots"), "BotDialog");
const ChatDialog = lazyView(() => import("./Bots"), "ChatDialog");
const ChannelNavigation = lazyView(() => import("./Channels"), "ChannelNavigation");
const Channels = lazyView(() => import("./Channels"), "Channels");
const ChannelSetupDialog = lazyView(() => import("./ChannelSetupDialog"), "ChannelSetupDialog");
const Conversation = lazyView(() => import("./Conversation"), "Conversation");
const WorkspacePanel = lazyView(() => import("./WorkspacePanel"), "WorkspacePanel");
const BotWorkbench = lazyView(() => import("./BotWorkbench"), "BotWorkbench");
const BotGroupItemsPanel = lazyView(() => import("./BotGroupItemsPanel"), "BotGroupItemsPanel");
const ProfilePage = lazyView(() => import("./ProfilePage"), "ProfilePage");
const CodingSettings = lazyView(() => import("./CodingSettings"), "CodingSettings");
const BotSettings = lazyView(() => import("./BotSettings"), "BotSettings");
const DataSettings = lazyView(() => import("./DataSettings"), "DataSettings");
const IntegrationSettings = lazyView(() => import("./IntegrationSettings"), "IntegrationSettings");

// Once opened, retain live terminal sessions and unsaved tabs while hidden.
function ChatPanel(props: React.ComponentProps<typeof WorkspacePanel>) {
  const [opened, setOpened] = useState(props.visible);
  useEffect(() => { if (props.visible) setOpened(true); }, [props.visible]);
  return opened || props.visible ? <WorkspacePanel {...props} /> : null;
}

const empty: RendererState = {
  revision: -1,
  onboarded: false,
  sideChats: [],
  quotas: [],
  botDelegations: [],
  groupReviews: [],
  composerSettings: [],
  botPermissionDefaults: [],
  projectPermissionDefaults: [],
  agentPermissionDefaults: {},
  chatAgentPermissions: [],
  permissionModes: {},
  contextUsage: [],
  tokenMetrics: [],
  channels: [],
  schedules: [],
  nativeThreads: [],
  agentSettings: { openMode: "chat", permission: "full", autoFallback: "native", defaultAgent: null, agents: {} },
  agentVersions: {},
  agentUpdates: {},
  notifications: {},
  desktopNotificationsSupported: false,
  delegation: delegationViews({}),
  timeline: [],
  taskTimeline: [],
  accounts: [],
  bots: [],
  chats: [],
  chatSections: [],
  projects: [],
  messages: [],
  tasks: [],
};
const invoke = bindDraft();
const initialChat = window.boteam?.initialChatId;
const navigationStorage = initialChat ? sessionStorage : localStorage;
const builtInPages = new Set(["home", "schedules", "channels", "profile", ...settingsPages, ...scheduleCreatePages]);
const schedulePrefix = "schedule:";
const channelChatPrefix = "channel-chat:";
const previousPages = new Map([["channel-chats", "channels"], ["accounts", "local-accounts"], ["usage", "local-accounts"]]);
const normalizePage = (id: string) => previousPages.get(id) || id;
const chatIdForPage = (page: string) => page.startsWith(channelChatPrefix) ? page.slice(channelChatPrefix.length) : page;
const homeKey = "home:agent";
const lastAgentKey = "boteam:last-session-agent";
const botSettingsPrefix = "bot-settings:";
const isSettingsPage = (page: string) => settingsPages.includes(page) || page.startsWith(botSettingsPrefix);
const draftPagesStore = draftStorage("boteam:chat-drafts", { sessionFallback: true });
// Keep the full preload contract, including the no-argument snapshot overload.
// Draft chats use the same commands but do not have a persistent chat ID yet.
function bindDraft(resolve?: (chatId?: string) => ChatDraft | undefined): Invoke {
  function send(method: "snapshot"): Promise<WorkspaceSnapshot>;
  function send<K extends CommandName>(method: K, ...args: ArgsFor<NoInfer<K>>): Promise<CommandResult<K>>;
  function send(...call: CommandRequest): Promise<CommandResult<CommandName>>;
  function send(...call: CommandRequest) {
    const [method, payload] = call;
    const chatId = payload && "chatId" in payload && typeof payload.chatId === "string" ? payload.chatId : undefined;
    const draft = resolve?.(chatId);
    if (draft && method === "attachmentPreview" && payload && "attachmentId" in payload)
      return window.boteam.invoke(method, { ...payload, chatId: composerScope(null, draft) });
    if (draft && (method.startsWith("panel") || method === "composerActions" || method === "slashInfo")) {
      type Scoped = Extract<CommandName, `panel${string}` | "composerActions" | "slashInfo">;
      const scoped = [method, { ...payload, chatId: undefined, draft }] as CommandCall<Scoped>;
      return window.boteam.invoke(...scoped);
    }
    return window.boteam.invoke(...call);
  }
  return send;
}

function readDrafts(): DraftPages {
  try {
    const drafts: DraftPages = {};
    for (const [key, raw] of draftPagesStore.all()) {
      if (!isRecord(raw)) continue;
      const {id, kind, provider} = raw;
      const members = raw.members ?? [];
      if (typeof id !== "string" || !Array.isArray(members) ||
          !members.every((member: unknown): member is string => typeof member === "string")) continue;
      const draftKey = "draft:" + id;
      if (kind === "agent") {
        if (typeof provider !== "string" || !Object.hasOwn(agentsById, provider) || (key !== homeKey && key !== draftKey)) continue;
        drafts[key] = { ...raw, id, kind, provider, members };
      } else if ((kind === "direct" || kind === "group") && members.length &&
                 (key === draftKey || (raw.legacyHome && key === "home:" + members[0]))) {
        drafts[key] = { ...raw, id, kind, members };
      }
    }
    return drafts;
  } catch { return {}; }
}
export default function App() {
  const { t, shortcuts } = usePreferences();
  const lastSettingsPage = useRef("local-accounts");
  const settingsSearch = useRef<HTMLInputElement | null>(null);
  const [state, setState] = useState(empty);
  const accountTokenUsage = useAccountTokenUsage(state.taskTimeline);
  const [ready, setReady] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [error, setError] = useState("");
  const [fileError, setFileError] = useState("");
  const [page, setPage] = useState(
    () => normalizePage(navigationStorage.getItem("boteam:page") || initialChat || "home"),
  );
  const [dialog, setDialog] = useState<AppDialog | null>(null);
  const [collapsed, setCollapsed] = useState(false);
  const [sidebarWidth, setSidebarWidth] = useState(() =>
    readStoredPaneWidth(SIDEBAR_WIDTH_KEY, SIDEBAR_MIN_WIDTH, SIDEBAR_MAX_WIDTH),
  );
  const [panelWidth, setPanelWidth] = useState(() =>
    readStoredPaneWidth(PANEL_WIDTH_KEY, PANEL_MIN_WIDTH, PANEL_MAX_WIDTH),
  );
  const shellRef = useRef<HTMLDivElement>(null);
  const [pickerProjectId, setPickerProjectId] = useState<string | null>(null);
  const installed = useInstalledAgents(invoke, state.agentSettings, ready && !isSettingsPage(page));
  const [lastAgent, setLastAgent] = useState(() => localStorage.getItem(lastAgentKey));
  const defaultProvider = installed.agents.find(agent => agent.id === state.agentSettings?.defaultAgent)?.id
    || installed.agents.find(agent => agent.id === lastAgent)?.id;
  const launchSequence = useRef(0);
  const [preparing, setPreparing] = useState(false);
  const [composerBusy, setComposerBusy] = useState(false);
  const [panel, setPanel] = useState<AppPanel | null>(null);
  const [taskFocus, setTaskFocus] = useState<TaskFocus | null>(null);
  const clearTaskFocus = useCallback(() => setTaskFocus(null), []);
  const panelSequence = useRef(0);
  const botNavigation = useRef(0);
  const sourceControl = useRef<SourceControl | null>(null);
  const [sourceDraft, setSourceDraft] = useState<SourceDraft | null>(null);
  const [drafts, setDrafts] = useState(readDrafts);
  const draftPages = useRef(drafts);
  const updateDraft = useCallback((key: string, draft: ChatDraft | null) => {
    const next = { ...draftPages.current };
    if (draft) next[key] = draft;
    else delete next[key];
    draftPages.current = next;
    setDrafts(next);
    try { draftPagesStore.write(key, draft); } catch {}
  }, []);
  const draftKey = page === "home" ? homeKey : page;
  const draft = Object.hasOwn(drafts, draftKey) ? drafts[draftKey] : undefined;
  const currentDraftId = useRef<string | undefined>(null);
  currentDraftId.current = draft?.id;
  const [projectBusy, setProjectBusy] = useState(false);
  const currentPage = useRef(page);
  currentPage.current = page;
  const trail = useRef([page]);
  const [position, setPosition] = useState(0);
  const historyPosition = useRef(0);
  const latest = useRef(empty);
  const hasLaunched = useRef(false);
  useEffect(() => {
    function syncSelection(event: StorageEvent) {
      if (event.storageArea !== localStorage) return;
      if (event.key === lastAgentKey || event.key === null) setLastAgent(localStorage.getItem(lastAgentKey));
      if (draftPagesStore.matches(event.key)) {
        const next = readDrafts();
        draftPages.current = next;
        setDrafts(next);
      }
      if (event.key === SIDEBAR_WIDTH_KEY || event.key === null)
        setSidebarWidth(readStoredPaneWidth(SIDEBAR_WIDTH_KEY, SIDEBAR_MIN_WIDTH, SIDEBAR_MAX_WIDTH));
      if (event.key === PANEL_WIDTH_KEY || event.key === null)
        setPanelWidth(readStoredPaneWidth(PANEL_WIDTH_KEY, PANEL_MIN_WIDTH, PANEL_MAX_WIDTH));
    }
    window.addEventListener("storage", syncSelection);
    return () => window.removeEventListener("storage", syncSelection);
  }, []);
  const refresh = useMemo(() => queueRefresh(async incremental => {
    const before = latest.current;
    let response = await invoke("snapshot", incremental === true ? { since: before.revision } : {});
    if (response.replies) {
      const next = applyReplyUpdates(before, response);
      if (next) {
        latest.current = next;
        setState(next);
        return next;
      }
      response = await invoke("snapshot");
    }
    // Text and non-agent tool updates cannot change task status, prompts,
    // participants or completed handoffs. Keep their indexes until a full read.
    const snapshot: RendererState = { ...empty, ...response, timeline: response.messages, taskTimeline: response.tasks,
      delegation: delegationViews(response) };
    latest.current = snapshot;
    if (!hasLaunched.current) {
      hasLaunched.current = true;
      const lastPage = navigationStorage.getItem("boteam:page");
      if (lastPage && previousPages.has(lastPage)) navigationStorage.setItem("boteam:page", normalizePage(lastPage));
      // A reload can interrupt navigation after the first message has committed.
      const savedIds = new Set(snapshot.chats.map(chat => chat.id));
      const firstMessages = new Map(snapshot.messages.filter(m => m.id === m.chatId && m.author === "user").map(m => [m.chatId, m]));
      // A failed destination write can leave a durable source after the
      // page was already retired. Retry the move on the next launch.
      for (const scope of savedDraftScopes()) {
        const id = scope.slice("draft:".length);
        if (savedIds.has(id)) recoverComposerDraft(scope, firstMessages.get(id) || { chatId: id });
      }
      for (const [key, candidate] of Object.entries(draftPages.current)) {
        if (!savedIds.has(candidate.id)) continue;
        if (candidate.legacyHome)
          recoverComposerDraft(composerScope(null, candidate), firstMessages.get(candidate.id) || { chatId: candidate.id });
        updateDraft(key, null);
        if (currentPage.current === key || (currentPage.current === "home" && key === homeKey)) {
          trail.current = [candidate.id];
          currentPage.current = candidate.id;
          setPage(candidate.id);
          navigationStorage.setItem("boteam:page", candidate.id);
        }
      }
      const opened = snapshot.chats.find(chat => chat.id === chatIdForPage(currentPage.current));
      if (initialChat && opened?.unread) {
        invoke("setChatUnread", { chatId: opened.id, unread: false }).catch((e: unknown) => setError(errorText(e)));
      }
    }
    const savedChatIds = new Set(snapshot.chats.map(c => c.id));
    const draftKeys = new Set(Object.keys(draftPages.current));
    pruneComposerDrafts(savedChatIds, new Set([...draftKeys, ...Object.values(draftPages.current).map(d => "draft:" + d.id)]));
    const channelChatIds = new Set((snapshot.channels || []).flatMap(channel => (channel.chats || []).map(chat => chat.id)));
    const channelPages = snapshot.chats.filter(chat => !chat.archived && channelChatIds.has(chat.id))
      .map(chat => channelChatPrefix + chat.id);
    const schedulePages = (snapshot.schedules || []).map(job => schedulePrefix + job.id);
    const accessible = new Set([...builtInPages, ...draftKeys, ...savedChatIds, ...channelPages, ...schedulePages,
      ...snapshot.bots.filter(bot => !bot.archived).map(bot => botSettingsPrefix + bot.id)]);
    setDialog(current => (current?.type === "project" || current?.type === "projectAction") && current.id &&
      !snapshot.projects?.some(project => project.id === current.id) ? null : current);
    const retired = new Set(before.chats.filter(c => !accessible.has(c.id)).map(c => c.id));
    for (const c of snapshot.chats) if (c.archived) retired.add(c.id);
    if (retired.size) {
      setDialog(current => current && ["chatAction", "directory", "group"].includes(current.type)
        && (!current.id || !accessible.has(current.id)) ? null : current);
    }
    const previous = trail.current;
    const valid = previous.filter(id => accessible.has(id));
    let index = previous.slice(0, historyPosition.current + 1).filter(id => accessible.has(id)).length - 1;
    if (!accessible.has(currentPage.current)) {
      let fallback = valid[index] || "home";
      if (currentPage.current.startsWith(channelChatPrefix)) fallback = "channels";
      if (currentPage.current.startsWith(schedulePrefix)) fallback = "schedules";
      if (valid[index] !== fallback) valid.splice(++index, 0, fallback);
      currentPage.current = fallback;
      setPage(fallback);
      navigationStorage.setItem("boteam:page", fallback);
    }
    if (valid.length !== previous.length || index !== historyPosition.current || valid[index] !== previous[index]) {
      trail.current = valid;
      historyPosition.current = Math.max(0, index);
      setPosition(historyPosition.current);
    }
    setState(snapshot);
    setReady(true);
    setLoadError("");
    return snapshot;
  }), [updateDraft]);
  useEffect(() => {
    if (!window.boteam) {
      setLoadError("请从 BoTeam 桌面应用打开工作台。");
      return;
    }
    refresh().catch((e: unknown) => setLoadError(errorText(e)));
    return window.boteam.subscribe(incremental =>
      refresh(incremental).catch((e: unknown) => setError(errorText(e))),
    );
  }, [refresh]);
  const visit = useCallback((id: string) => {
    botNavigation.current++;
    setPickerProjectId(null);
    currentPage.current = id;
    setPage(id);
    navigationStorage.setItem("boteam:page", id);
    setDialog(null);
    const chatId = chatIdForPage(id);
    if (latest.current.chats.find(chat => chat.id === chatId)?.unread) {
      invoke("setChatUnread", { chatId, unread: false }).catch((e: unknown) => setError(errorText(e)));
    }
  }, []);
  function move(direction: number) {
    const index = historyPosition.current + direction;
    const destination = trail.current[index];
    if (destination == null) return;
    historyPosition.current = index;
    setPosition(index);
    visit(destination);
  }
  const select = useCallback((destination: string) => {
    const id = normalizePage(destination);
    const index = historyPosition.current;
    if (trail.current[index] !== id) {
      trail.current = [...trail.current.slice(0, index + 1), id];
      historyPosition.current = trail.current.length - 1;
      setPosition(historyPosition.current);
    }
    visit(id);
  }, [visit]);
  useEffect(() => window.boteam?.onOpenChat?.(select), [select]);
  useEffect(() => window.boteam?.onImportBot?.(template => setDialog({ type: "bot", template, key: crypto.randomUUID() })), []);
  const openChannelChat = (id: string) => select(channelChatPrefix + id);
  const actions = useChatActions({ state, page: chatIdForPage(page), currentPage, dialog, setDialog, invoke, select, refresh, setError });
  const close = () => setDialog(current => current?.returnTo || null);
  async function finishDialog() {
    await refresh();
    setDialog((current) => current === dialog ? (dialog?.returnTo || null) : current);
  }
  async function finishChat(id: string, taskId?: string) {
    try { await refresh(); } catch (e) {
      setError(errorText(e));
      if (!latest.current.chats.some(c => c.id === id)) return;
    }
    if (!latest.current.chats.some(c => c.id === id)) return;
    setTaskFocus(taskId ? { chatId: id, taskId } : null);
    if (currentPage.current === channelChatPrefix + id) openChannelChat(id);
    else select(id);
  }
  async function finishDraft(chatId: string) {
    try { await refresh(); } catch (e) { setError(errorText(e)); }
    const here = currentPage.current === page && currentDraftId.current === chatId;
    if (draftPages.current[draftKey]?.id === chatId) updateDraft(draftKey, null);
    // Back/forward should open the saved conversation in place of its draft.
    if (page !== "home") trail.current = trail.current.map(id => id === page ? chatId : id);
    if (here) {
      trail.current[historyPosition.current] = chatId;
      visit(chatId);
    }
  }
  const startDraft = useCallback((spec: ChatCreation) => {
    const botId = spec.kind === "direct" && spec.members?.length === 1 ? spec.members[0] : undefined;
    if (botId != null) {
      const existing = Object.entries(draftPages.current).find(([, d]) =>
        d.sideBotId === botId && !latest.current.chats.some(chat => chat.id === d.id));
      if (existing) {
        select(existing[0]);
        return;
      }
      spec = { kind: "direct", members: [botId], sideBotId: botId };
    }
    const id = crypto.randomUUID();
    const key = "draft:" + id;
    updateDraft(key, { ...spec, id });
    setError("");
    select(key);
  }, [select, updateDraft]);
  async function openBotHome(id: string, tab: string = "home", section?: string) {
    const request = ++botNavigation.current;
    const selected = latest.current.chats.find(c => c.id === chatIdForPage(currentPage.current));
    const currentSession = selected || draftPages.current[currentPage.current];
    const editInPlace = tab === "settings" && !selected?.archived && (currentSession?.homeBotId === id || currentSession?.sideBotId === id);
    try {
      const chatId = editInPlace ? currentSession.id : await invoke("botHome", { id });
      if (!editInPlace) await refresh();
      if (request !== botNavigation.current) return;
      if (!editInPlace) select(chatId);
      setPanel({ kind: "bot", key: chatId, botId: id, tab, section });
    } catch (err) {
      if (request !== botNavigation.current) return;
      if (tab === "settings") {
        // A bot with a disabled agent may not have a home chat yet. Its settings are still editable.
        if (workPage) setPanel({ kind: "bot", key: currentDraftId.current || chatIdForPage(currentPage.current), botId: id, tab, section });
        else select(botSettingsPrefix + id);
      } else setError(errorText(err));
    }
  }
  // An unsent ordinary draft can change its agent while keeping its text, files and project.
  const launchProvider = useCallback(async (provider: string, projectId?: string | null, { key, replaceDraft }: AgentLaunch = {}) => {
    const seq = ++launchSequence.current;
    const origin = currentPage.current;
    const current = () => seq === launchSequence.current && origin === currentPage.current;
    function remember() {
      setLastAgent(provider);
      localStorage.setItem(lastAgentKey, provider);
    }
    setPreparing(true);
    setError("");
    try {
      if (openAgentMode(provider, latest.current.agentSettings) === "terminal") {
        const id = await invoke("createLocalAgentTerminal", { provider, projectId });
        await refresh();
        if (current()) { remember(); select(id); }
        return;
      }
      let accountId = latest.current.accounts.find(account =>
        account.provider === provider && account.identity === "native:" + provider && account.status === "ready")?.id;
      if (!accountId) {
        accountId = await invoke("agentLaunchAccount", { provider });
        await refresh();
      }
      if (!current()) return;
      remember();
      const id = replaceDraft?.id || crypto.randomUUID();
      const target = key || "draft:" + id;
      updateDraft(target, { ...replaceDraft, id, kind: "agent", provider, accountId, members: [], projectId });
      if (!(target === homeKey && origin === "home") && target !== origin)
        select(target === homeKey ? "home" : target);
    } catch (err) { if (current()) setError(errorText(err)); }
    finally { if (seq === launchSequence.current) setPreparing(false); }
  }, [refresh, select, updateDraft]);
  const selectAgent = (provider: string) => {
    if (chat?.kind === "agent" && chat.provider === provider) return;
    return launchProvider(provider, draft?.projectId || chat?.projectId || pickerProjectId,
      draft?.kind === "agent" ? { key: draftKey, replaceDraft: draft } : page === "home" ? { key: homeKey } : {});
  };
  const autoPrepared = useRef<string | null>(null);
  useEffect(() => {
    if (page !== "home" || draft) { autoPrepared.current = null; return; }
    if (!defaultProvider || preparing || !ready) return;
    if (openAgentMode(defaultProvider, state.agentSettings) === "terminal" || autoPrepared.current === defaultProvider) return;
    autoPrepared.current = defaultProvider;
    void launchProvider(defaultProvider, pickerProjectId, { key: homeKey });
  }, [page, draft, defaultProvider, preparing, ready, state.agentSettings, pickerProjectId, launchProvider]);
  const newChat = useCallback((projectId?: string | null) => {
    const remembered = draftPages.current[homeKey]?.provider;
    const provider = installed.agents.some(agent => agent.id === remembered) ? remembered : defaultProvider;
    if (!provider) {
      select("home");
      setPickerProjectId(projectId || null);
      return;
    }
    const targetProject = projectId || null;
    const existing = Object.entries(draftPages.current).find(([key, d]) =>
      d.kind === "agent" && d.provider === provider && (d.projectId || null) === targetProject &&
      (key === homeKey || key.startsWith("draft:")));
    if (existing && openAgentMode(provider, latest.current.agentSettings) === "chat") {
      select(existing[0] === homeKey ? "home" : existing[0]);
    } else {
      void launchProvider(provider, projectId);
    }
  }, [defaultProvider, installed.agents, launchProvider, select]);
  useEffect(() => {
    function key(e: KeyboardEvent) {
      if (e.defaultPrevented || e.repeat || !ready || dialog ||
          document.querySelector('[aria-modal="true"], dialog[open]')) return;
      const binding = shortcutFromEvent(e);
      if (!binding) return;
      if (binding === shortcuts.toggleSidebar && page !== "profile") setCollapsed(value => !value);
      else if (binding === shortcuts.newChat) newChat();
      else if (binding === shortcuts.searchChats) setDialog({ type: "search" });
      else if (binding === "Mod+F" && isSettingsPage(page) && (/Mac/i.test(navigator.platform) ? e.metaKey : e.ctrlKey)) {
        setCollapsed(false);
        settingsSearch.current?.focus();
        settingsSearch.current?.select();
      }
      else return;
      e.preventDefault();
    }
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  }, [ready, dialog, newChat, shortcuts, page]);
  const language = t("zh-CN", "en");
  useEffect(() => {
    if (ready && state.desktopNotificationsSupported)
      invoke("syncNotificationLanguage", { language }).catch((e: unknown) => setError(errorText(e)));
  }, [ready, language, state.desktopNotificationsSupported]);
  const chat = state.chats.find((c) => c.id === chatIdForPage(page));
  useEffect(() => {
    if (!ready) return;
    const viewed = () => invoke("setViewedChat", { chatId: chat?.id || null }).catch(() => {});
    viewed();
    window.addEventListener("focus", viewed);
    return () => window.removeEventListener("focus", viewed);
  }, [ready, chat?.id]);
  const panelMembers = useMemo(() => conversationActors(chat || draft, { bots: state.bots, accounts: state.accounts }),
    [chat, draft, state.bots, state.accounts]);
  const agents = useMemo(() => listSubagents(chat?.id, state.taskTimeline,
    conversationSpeakers(chat, panelMembers, state.bots, state.taskTimeline), state.accounts),
    [chat, state.taskTimeline, panelMembers, state.bots, state.accounts]);
  const activeChatId = chat?.id, archived = chat?.archived;
  const nativeAgents = agents.filter(agent => agent.id.startsWith("agy:"));
  const watchNativeAgents = nativeAgents.some(agent => ["pendingInit", "dispatched", "running", "unconfirmed"].includes(agent.status));
  useEffect(() => {
    if (!activeChatId || !nativeAgents.length) return;
    const deadline = performance.now() + 120_000;
    let disposed = false, timer: Timer | undefined;
    const refreshAgents = async () => {
      await invoke("refreshSubagents", { chatId: activeChatId }).catch(() => {});
      if (!disposed && watchNativeAgents && performance.now() < deadline) timer = setTimeout(refreshAgents, 2400);
    }
    void refreshAgents();
    return () => { disposed = true; clearTimeout(timer); };
  }, [activeChatId, nativeAgents.length, watchNativeAgents]);
  const windowTitle = chat ? chat.name + " · BoTeam" : "BoTeam";
  useEffect(() => { document.title = windowTitle; }, [windowTitle]);
  const workPage = ready && Boolean(chat || draft || page === "home");
  const panelKey = chat?.id || draft?.id || "home";
  useEffect(() => setFileError(""), [panelKey]);
  const [linkMenu, closeLinkMenu] = useWebLinkMenu(workPage && !dialog && panelKey);
  const chatBotId = chat?.homeBotId || chat?.sideBotId || draft?.sideBotId;
  const chatBot = state.bots.find(bot => bot.id === chatBotId && !bot.archived && !chat?.archived);
  const inspectorBot = workPage && panel?.kind === "bot" && (panel.key === panelKey || panel.botId === chatBot?.id)
    ? state.bots.find(bot => bot.id === panel.botId && !bot.archived) : null;
  const workspace = panel?.kind === "workspace" ? panel : null;
  const workspaceVisible = Boolean(workPage && workspace?.key === panelKey && workspace.visible);
  const groupItemsAvailable = chat?.kind === "group" && !chat.archived;
  const groupPanelVisible = workPage && groupItemsAvailable && (panel?.key !== panelKey || panel.kind === "groupItems");
  const panelVisible = Boolean(inspectorBot || groupPanelVisible || workspaceVisible);
  const initialProjectId = chat ? chat.projectId : draft?.projectId;
  const project = state.projects.find(p => p.id === initialProjectId);
  const panelCwd = chat ? chat.initialProjectCwd ?? null : draft?.folder || project?.folders[0] || null;
  const annotationScope = composerScope(chat, draft);
  const activePanelMember = panelMembers.some(member => !member.paused);
  const canAnnotate = workPage && annotationScope && !dialog && !chat?.archived && chat?.openMode !== "terminal" &&
    ((chat || draft)?.kind === "group" ? panelMembers.length > 0 : activePanelMember);
  const panelScope = JSON.stringify([panelKey, panelCwd]);
  const invokeDraft = useMemo(() => bindDraft(() => draft), [draft]);
  // Keep the terminal transport stable when a draft's UUID becomes the saved chat ID.
  const invokePanel = useMemo(() => bindDraft(chatId =>
    Object.values(draftPages.current).find(candidate => candidate.id === chatId)
  ), []);
  async function selectInitialProject(projectId: string | null) {
    setError("");
    if (draft) {
      const previous = draftPages.current[draftKey];
      if (previous?.id === draft.id) updateDraft(draftKey, { ...previous, projectId, folder: undefined });
      return;
    }
    if (!chat) return;
    setProjectBusy(true);
    try {
      await invoke("setInitialChatProject", { chatId: chat.id, projectId, expectedProjectId: initialProjectId ?? null,
        expectedProjectCwd: chat.initialProjectCwd });
      await refresh();
    } catch (e) { setError(errorText(e)); }
    finally { setProjectBusy(false); }
  }
  async function createInitialProject() {
    setProjectBusy(true);
    try {
      const folder = await invoke("pickDirectory");
      if (folder && currentPage.current === page && (!draft || currentDraftId.current === draft.id)) {
        setDialog({ type: "project", initialFolder: folder,
          initialChat: chat && { chatId: chat.id, expectedProjectId: initialProjectId ?? null,
            expectedProjectCwd: chat.initialProjectCwd },
          onCreated: draft ? selectInitialProject : undefined });
      }
    } catch (e) { setError(errorText(e)); }
    finally { setProjectBusy(false); }
  }
  const firstProject = !chatBotId && !chat?.botGroup && (chat ? chat.canSelectInitialProject : draft) ? {
    projectId: initialProjectId, onSelect: selectInitialProject, onCreate: createInitialProject, disabled: projectBusy,
  } : undefined;
  const showPanel = useCallback<ShowPanel>((request, key = panelKey) => {
    if (request?.type === "botProfile") {
      // An archived private chat can still link to its active Bot's settings.
      if (!request.botId || request.botId !== chatBotId ||
          !latest.current.bots.some(bot => bot.id === request.botId && !bot.archived)) {
        setError(t("此聊天的 Bot 已不可用。", "This chat’s bot is no longer available."));
        return;
      }
      setPanel({ kind: "bot", key, botId: request.botId, tab: "settings", section: request.section,
        memoryRunId: request.memoryRunId, profileRequest: ++panelSequence.current });
      return;
    }
    if (request?.type === "file") setFileError("");
    setPanel({ kind: "workspace", key, visible: true, expanded: false,
      request: request && { ...request, id: ++panelSequence.current } });
  }, [panelKey, chatBotId, t]);
  function showGroupItems(itemId: string | null = null) {
    setPanel({kind:"groupItems",key:panelKey,itemId});
  }
  function showChatPanel() {
    if (groupItemsAvailable) showGroupItems();
    else if (chatBot) showBotTab("home");
    else showPanel();
  }
  function showBotTab(tab: string, section?: string) {
    const bot = inspectorBot || chatBot;
    if (bot) setPanel({ kind: "bot", key: panelKey, botId: bot.id, tab, section });
  }
  function botSettingsProps(bot: Bot): Omit<BotSettingsProps, "onBack"> {
    return {
      bot, state, invoke, refresh, select,
      onEdit: () => setDialog({ type: "bot", id: bot.id }),
      onRemove: () => setDialog({ type: "removeBot", id: bot.id }),
      onReauthorize: id => setDialog({ type: "login", id }),
      onOpenChat: () => openBotHome(bot.id),
      onOpenProfileFile: filename => openBotHome(bot.id, "files", filename),
    };
  }
  useEffect(() => {
    if (activeChatId && !archived) navigationStorage.setItem("boteam:last-chat", activeChatId);
  }, [activeChatId, archived]);
  const session = chat || draft;
  const { menu, menuChat } = actions;
  const dialogChat = dialog?.id ? state.chats.find(c => c.id === dialog.id) : undefined;
  const settingsBot = page.startsWith(botSettingsPrefix) ? state.bots.find(b => b.id === page.slice(botSettingsPrefix.length)) : undefined;
  const dialogBot = dialog?.id ? state.bots.find((b) => b.id === dialog.id) : undefined;
  const dialogAccount =
    dialog?.id && state.accounts.find((a) => a.id === dialog.id);
  const dialogProject = dialog?.id ? state.projects.find(p => p.id === dialog.id) : undefined;
  const dialogPlatform = dialog?.type === "channelSetup" && platformById(dialog.id);
  const draftTitle = draft && !draft.legacyHome && (draft.name || (draft.kind === "group" ? t("新群聊", "New group chat") : panelMembers[0]?.name));
  const channelPage = page === "channels";
  const schedulePage = page === "schedules" || page.startsWith(schedulePrefix);
  const profilePage = page === "profile";
  const section = profilePage || (isSettingsPage(page) || chat?.archived) ? "settings"
    : (channelPage || page.startsWith(channelChatPrefix)) ? "channels" : schedulePage ? "schedules" : "home";
  const settingsPage = chat?.archived ? "archived" : page;
  useEffect(() => {
    if (isSettingsPage(settingsPage)) lastSettingsPage.current = settingsPage;
  }, [settingsPage]);
  const hasSecondary = !collapsed && !profilePage;
  const history = { back: position > 0, forward: position + 1 < trail.current.length, move };
  const pageTitle = chat?.name || draftTitle || ({
    bots: t("Bot 管理", "Bots"), archived: t("已归档会话", "Archived chats"),
    schedules: t("定时任务", "Schedules"), channels: t("频道", "Channels"),
  }[page]) || t("新对话", "New chat");
  const shellClasses = [
    "shell",
    isSettingsPage(page) ? "settings-shell" : "",
    profilePage ? "profile-shell" : "",
    !hasSecondary ? "sidebar-closed no-secondary-sidebar" : "",
    sidebarWidth != null ? "has-custom-rail" : "",
    panelWidth != null ? "has-custom-panel" : "",
  ]
    .filter(Boolean)
    .join(" ");
  const shellStyle: React.CSSProperties & Record<`--${string}`, string> = {
    ...(sidebarWidth != null ? { "--custom-rail-width": `${sidebarWidth}px` } : {}),
    ...(panelWidth != null ? { "--custom-panel-width": `${panelWidth}px` } : {}),
    "--active-rail-width": hasSecondary ? "calc(var(--nav-width) + var(--rail-width))" : "var(--nav-width)",
  };
  const getLeftResizerBounds = () => {
    const vw = typeof window !== "undefined" ? window.innerWidth : 1260;
    const panelRect =
      workPage && panelVisible && !workspace?.expanded && vw >= 900
        ? shellRef.current?.querySelector(".workspace-panel:not([hidden])")?.getBoundingClientRect()
        : null;
    const reservedRight = panelRect ? Math.min(panelRect.width, Math.floor(vw * 0.48)) : 0;
    const navWidth = shellRef.current?.querySelector<HTMLElement>(".workspace-navigation")?.offsetWidth || 0;
    return {
      min: SIDEBAR_MIN_WIDTH,
      max: Math.max(SIDEBAR_MIN_WIDTH, Math.min(SIDEBAR_MAX_WIDTH, Math.floor(vw * 0.44), vw - navWidth - reservedRight - 300)),
    };
  };
  const getRightResizerBounds = () => {
    const vw = typeof window !== "undefined" ? window.innerWidth : 1260;
    const sidebarRect = !collapsed ? shellRef.current?.querySelector(".sidebar")?.getBoundingClientRect() : null;
    const reservedLeft = (sidebarRect?.width || 0) + (shellRef.current?.querySelector<HTMLElement>(".workspace-navigation")?.offsetWidth || 0);
    return {
      min: PANEL_MIN_WIDTH,
      max: Math.max(PANEL_MIN_WIDTH, Math.min(PANEL_MAX_WIDTH, vw - reservedLeft - 300)),
    };
  };
  return (
    <div ref={shellRef} className={shellClasses} style={shellStyle}
      data-can-select-region={canAnnotate || undefined}>
      <FileMenuError.Provider value={setFileError}>
      <WorkspaceNavigation section={section} select={select} settingsPage={section === "settings" && !profilePage ? settingsPage : lastSettingsPage.current}
        disabled={!ready} accounts={state.accounts} quotas={state.quotas} accountTokenUsage={accountTokenUsage} invoke={invoke}/>
      {hasSecondary && (
        <>
          {section === "home" ? <Sidebar
            state={state}
            prepareConversation={Conversation.preload}
            invoke={invoke}
            refresh={refresh}
            onNewChat={newChat}
            dialogOpen={Boolean(dialog)}
            installed={installed}
            selectedProvider={draft?.provider || chat?.provider || defaultProvider}
            onSelectAgent={selectAgent}
            preparing={preparing || composerBusy}
            openBotHome={openBotHome}
            onOpenTask={finishChat}
            onBotSettings={id => openBotHome(id, "settings")}
            openBotSideChat={id => startDraft({kind:"direct",members:[id]})}
            draftingBotId={draft?.sideBotId}
            legacyDrafts={Object.entries(drafts).filter(([key, d]) => d.kind !== "agent" && !d.sideBotId && hasComposerDraft(key))}
            onChatMenu={actions.showMenu}
            onChatAction={actions.act}
            menuChatId={actions.menu?.variant === "context" ? actions.menu.chatId : null}
            page={page}
            select={select}
            open={setDialog}
            disabled={!ready}
            collapse={() => setCollapsed(true)}
            history={history}
          /> : <aside className={"sidebar " + (section === "settings" ? "context-sidebar" : section === "channels" ? "project-sidebar channel-sidebar" : "project-sidebar schedule-sidebar")} aria-label={t("侧栏", "Sidebar")}>
            <SidebarTitlebar collapse={() => setCollapsed(true)} history={history} disabled={!ready}/>
            {section === "channels" && <ChannelNavigation state={state} activeChatId={chat?.id} onOverview={() => select("channels")}
              onOpenChat={openChannelChat} onChatMenu={actions.showMenu}/>}
            {section === "schedules" && <ScheduleNavigation state={state} page={page} select={select}/>}
            {section === "settings" && <SettingsNavigation bots={state.bots} page={settingsPage} select={select} searchRef={settingsSearch}/>}
          </aside>}
          <PaneResizer
            side="left"
            label={t("调整侧边栏宽度", "Resize sidebar")}
            value={sidebarWidth}
            min={SIDEBAR_MIN_WIDTH}
            max={SIDEBAR_MAX_WIDTH}
            getBounds={getLeftResizerBounds}
            onResize={(next, commit) => {
              setSidebarWidth(next);
              if (commit) writeStoredPaneWidth(SIDEBAR_WIDTH_KEY, next);
            }}
            onReset={() => {
              setSidebarWidth(null);
              writeStoredPaneWidth(SIDEBAR_WIDTH_KEY, null);
            }}
          />
        </>
      )}
      <main className="main" hidden={workspaceVisible && workspace?.expanded}>
        <header className={section === "channels" ? "topbar channel-topbar" : "topbar"}>
          {collapsed && !profilePage && (
            <IconButton
              icon={PanelLeftOpen}
              label={t("展开侧栏", "Expand sidebar")}
              onClick={() => setCollapsed(false)}
            />
          )}
          {!hasSecondary && <div className="window-history"><HistoryButtons history={history} disabled={!ready}/></div>}
          {section !== "schedules" && !profilePage && !isSettingsPage(page) && <div className="window-title">{pageTitle}</div>}
          <div className="header-actions">
            {session?.kind === "group" && (
              <button
                className="header-action"
                onClick={() => setDialog({ type: chat ? "group" : "draftGroup", id: session.id })}
                aria-label={t("群聊设置", "Group chat settings")}
                title={t("群聊设置", "Group chat settings")}
              >
                <UsersRound size={15} />
                {session.members.length} {t("位成员", "members")}
              </button>
            )}
            {workPage && <ChatToolbar key={panelKey} chat={chat} draftChat={draft?.legacyHome ? null : draft} members={panelMembers} state={state} agents={agents}
              invoke={draft ? invokeDraft : invoke} draft={chat?.archived ? null : sourceDraft} pickSource={() => sourceControl.current?.pickFiles()} onChatMenu={actions.showMenu} onChatAction={actions.act}
              menuOpen={actions.menu?.variant === "header"}
              workspaceVisible={panelVisible} toggleWorkspace={showChatPanel} openWorkspace={showPanel} />}
          </div>
        </header>
        {(error || fileError) && (
          <div className="global-error" role="alert">
            <CircleAlert size={16} />
            <span>{error || fileError}</span>
            <IconButton
              label={t("关闭提示", "Dismiss")}
              icon={X}
              onClick={() => error ? setError("") : setFileError("")}
            />
          </div>
        )}
        {!ready ? (
          <div className="startup">
            {loadError ? (
              <>
                <CircleAlert size={25} />
                <p>{loadError}</p>
                {window.boteam && (
                  <Button
                    onClick={() =>
                      refresh().catch((e: unknown) => setLoadError(errorText(e)))
                    }
                  >
                    {t("重试", "Try again")}
                  </Button>
                )}
              </>
            ) : (
              <Spinner size={22} />
            )}
          </div>
        ) : profilePage ? (
          <ProfilePage state={state} invoke={invoke}/>
        ) : channelPage ? (
          <Channels state={state} invoke={invoke} refreshSnapshot={refresh} open={setDialog}/>
        ) : schedulePage ? (
          <SchedulesPage state={state} page={page} invoke={invoke} select={select} refresh={refresh} open={setDialog}/>
        ) : ["general", "appearance", "notifications", "shortcuts"].includes(page) ? (
          <AppSettings key={page} page={page} state={state} invoke={invoke} refresh={refresh}/>
        ) : ["integrations-channels", "extensions", "mcp"].includes(page) ? (
          <IntegrationSettings key={page} page={page} state={state}
            invoke={invoke} refresh={refresh} open={setDialog} select={select}/>
        ) : ["storage", "backup"].includes(page) ? (
          <DataSettings key={page} page={page} invoke={invoke}/>
        ) : ["permissions", "directories", "worktrees"].includes(page) ? (
          <CodingSettings key={page} page={page} state={state} invoke={invoke} refresh={refresh} open={setDialog} select={select}/>
        ) : page === "archived" ? (
          <ArchivedChats state={state} select={select} action={actions.act}/>
        ) : page === "local-accounts" ? (
          <AgentSettings state={state} invoke={invoke} refresh={refresh} onLaunch={launchProvider}/>
        ) : settingsBot ? (
          <BotSettings key={page} {...botSettingsProps(settingsBot)}
            onBack={() => select("bots")}/>
        ) : page === "bots" ? (
          <div className="page-scroll">
            <BotList {...state} open={setDialog} startDirect={openBotHome} openSettings={id => select(botSettingsPrefix + id)} />
          </div>
        ) : chat?.openMode === "terminal" && !chat.archived ? (
          <AgentTerminal key={chat.id} chatId={chat.id} botId={chat.members[0]} invoke={invoke}/>
        ) : chat ? (
          <Conversation
            members={panelMembers}
            agents={agents}
            openBotItem={(botId, itemId) => groupItemsAvailable && chat.members.includes(botId)
              ? showGroupItems(itemId) : setPanel({ kind:"bot", key:panelKey, botId, tab:"home", section:itemId })}
            openBotSettings={id => openBotHome(id, "settings")}
            onError={setError}
            onForkTurn={(messageId, inNewWorktree = false) =>
              actions.act(inNewWorktree ? "forkWorktree" : "fork", chat, { throughMessageId: messageId })}
            restoreChat={() => actions.act("archive", chat)}
            sourceControl={sourceControl}
            onDraftFiles={setSourceDraft}
            onOpenChat={finishChat}
            taskFocus={taskFocus}
            onTaskFocused={clearTaskFocus}
            onNewDraft={startDraft}
            openWorkspace={showPanel}
            key={chat.id}
            chat={chat}
            firstProject={firstProject}
            state={state}
            invoke={invoke}
            open={setDialog}
          />
        ) : (
          <Home
            key={panelKey}
            draft={draft}
            members={panelMembers}
            firstProject={firstProject}
            installed={installed}
            onBusyChange={setComposerBusy}
            preparing={preparing}
            state={state}
            invoke={invokeDraft}
            launchProvider={selectAgent}
            manageAgents={() => select("local-accounts")}
            openBotSettings={id => openBotHome(id, "settings")}
            onSent={finishDraft}
            onNewDraft={startDraft}
            sourceControl={sourceControl}
            onDraftFiles={setSourceDraft}
          />
        )}
      </main>
      {linkMenu && <WebLinkMenu menu={linkMenu} onClose={closeLinkMenu} invoke={invoke} onError={setError}
        onNewTab={url => showPanel({ type: "url", url, newTab: true })} />}
      {canAnnotate && !linkMenu &&
        <SelectionActions key={"selection:" + annotationScope} scope={annotationScope} canAsk={Boolean(chat) && activePanelMember}
          onAsk={showPanel} onError={setError} />}
      {workPage && panelVisible && !workspace?.expanded && (
        <PaneResizer
          side="right"
          label={t("调整右侧面板宽度", "Resize workspace panel")}
          value={panelWidth}
          min={PANEL_MIN_WIDTH}
          max={PANEL_MAX_WIDTH}
          getBounds={getRightResizerBounds}
          onResize={(next, commit) => {
            setPanelWidth(next);
            if (commit) writeStoredPaneWidth(PANEL_WIDTH_KEY, next);
          }}
          onReset={() => {
            setPanelWidth(null);
            writeStoredPaneWidth(PANEL_WIDTH_KEY, null);
          }}
        />
      )}
      {groupPanelVisible && <BotGroupItemsPanel key={chat.id} group={chat} snapshot={state} invoke={invoke}
        selectedId={panel?.kind === "groupItems" && panel.key === panelKey ? panel.itemId : null} onSelectItem={showGroupItems}
        onSettings={() => setDialog({type:"group",id:chat.id})} onOpenChat={select}
        onOpenItemResource={(chatId,request) => { select(chatId); showPanel(request,chatId); }}
        onOpenWorkspace={() => showPanel()} onClose={() => setPanel({kind:"closed",key:panelKey})}/>}
      {inspectorBot && panel?.kind === "bot" && <BotWorkbench key={inspectorBot.id} bot={inspectorBot} tab={panel.tab} section={panel.section}
        onOpenItemResource={(chatId, request) => { select(chatId); showPanel(request, chatId); }}
        settingsProps={{...botSettingsProps(inspectorBot), memoryRunId:panel.memoryRunId}} profileRequest={panel.profileRequest} onTab={showBotTab}
        onClose={() => setPanel(null)} onOpenWorkspace={() => showPanel()}
        onOpenHome={openBotHome} onOpenChat={(id, taskId) => taskId ? finishChat(id, taskId) : select(id)}
        onNewChat={() => startDraft({ kind:"direct", members:[inspectorBot.id] })}
        onOpenAgent={(chatId, botId, agentKey) => {
          select(chatId);
          showPanel({ type:"agents", botId, agentKey }, chatId);
        }}
        onConfigureChannel={id => setDialog({ type:"channelSetup", id, botId:inspectorBot.id })}/>}
      {workPage && <ChatPanel key={panelScope} state={state} draftScope={panelScope} initialProjectCwd={panelCwd}
        chatId={chat?.id || draft?.id} botId={panelMembers[0]?.id} bots={panelMembers} agents={agents}
        visible={workspaceVisible} expanded={workspaceVisible && workspace?.expanded}
        onBotHome={chatBot || groupItemsAvailable ? showChatPanel : undefined}
        request={workspace?.key === panelKey ? workspace.request : null} invoke={invokePanel}
        onClose={() => setPanel(previous => previous?.kind === "workspace" ? { ...previous, visible: false, expanded: false } : previous)}
        onToggleExpanded={() => setPanel(previous => previous?.kind === "workspace" ? { ...previous, expanded: !previous.expanded } : previous)} />}
      {menu && menuChat && !dialog && <ChatActionMenu key={menu.chatId + menu.variant}
        anchor={menu.anchor} variant={menu.variant} chat={menuChat}
        canOpenClaudeTerminal={actions.canOpenClaudeTerminal}
        resumeClaudeTerminal={state.nativeThreads?.some(t=>t.chatId===menuChat.id && t.botId===menuChat.members?.[0])}
        sections={state.chatSections} projects={state.projects} openTargets={actions.openTargets} onAction={actions.act} onClose={actions.closeMenu} />}
      {actions.notice && <div className="chat-action-status" role="status">{actions.notice}</div>}
      {dialog?.type === "directory" && <Modal title={t("选择工作目录", "Select working directory")} onClose={close}>
        <div className="member-list">{dialog.directories.map(({ botId, names, directory }, index) =>
          <button type="button" key={botId} data-autofocus={index === 0 || undefined} className="member-row"
            onClick={() => { close(); actions.act(dialog.action, { id: dialog.id }, { ...dialog.payload, botId }); }}>
            <span className="row-copy"><strong>{names.join("、")}</strong><small title={directory}>{directory}</small></span>
          </button>)}</div>
      </Modal>}
      {dialog?.type === "chatAction" && dialogChat && (
        <ChatActionDialog key={dialog.id + dialog.action} chat={dialogChat}
          action={dialog.action} invoke={invoke} onClose={close} onDone={finishDialog} />
      )}
      {dialog?.type === "search" && (
        <Modal title={t("搜索对话", "Search chats")} onClose={close}>
          <ChatSearch state={state} select={select} prepareConversation={Conversation.preload} />
        </Modal>
      )}
      {dialogPlatform && <ChannelSetupDialog key={dialogPlatform.id} platform={dialogPlatform}
        initialBotId={dialog.botId}
        config={state.channels?.find(channel => channel.id === dialogPlatform.id)} state={state}
        invoke={invoke} refreshSnapshot={refresh} onClose={close} onManageBots={() => select("bots")}
        onBotAccess={id => { close(); openBotHome(id,"settings","access"); }}/>}
      {dialog?.type === "project" && (!dialog.id || dialogProject) && (
        <ProjectDialog key={dialog.id || "import"} project={dialogProject} initialChat={dialog.initialChat}
          initialFolder={dialog.initialFolder} invoke={invoke} onDone={async createdId => {
            if (createdId) await dialog.onCreated?.(createdId);
            try { await refresh(); } catch (e) { setError(errorText(e)); }
            setDialog(current => current === dialog ? (dialog.returnTo || null) : current);
          }} onClose={close} />
      )}
      {dialog?.type === "projectAction" && dialogProject && (
        <ProjectActionDialog key={dialog.id + dialog.action} project={dialogProject} action={dialog.action}
          expectedChatIds={dialog.expectedChatIds} invoke={invoke} onDone={finishDialog} onClose={close} />
      )}
      {dialog?.type === "login" && dialogAccount && (
        <LoginDialog
          account={dialogAccount}
          invoke={invoke}
          onDone={finishDialog}
          onClose={close}
        />
      )}
      {dialog?.type === "bot" && (
          <BotDialog key={dialog.id || dialog.key || "create"}
            importedTemplate={dialog.template}
            agentSettings={state.agentSettings}
            manageAgents={() => select("local-accounts")}
            reauthorize={id => setDialog({ type: "login", id, returnTo: dialog })}
            initial={dialogBot}
            accounts={state.accounts}
            invoke={invoke}
            onDone={async id => {
              await finishDialog();
              if (dialogBot || dialog.returnTo) return;
              if (section === "settings") select(botSettingsPrefix + id);
              else await openBotHome(id);
            }}
            onCancel={close}
            onRemove={
              dialogBot
                ? () => setDialog({ type: "removeBot", id: dialogBot.id })
                : undefined
            }
          />
      )}
      {dialog?.type === "removeBot" && dialogBot && (
        <RemoveBot bot={dialogBot} onClose={close} onDone={async () => {
          await finishDialog();
          if (page === botSettingsPrefix + dialogBot.id) select("bots");
          else if (chatBotId === dialogBot.id) select("home");
        }} />
      )}
      {(dialog?.type === "chat" || dialog?.type === "group" || dialog?.type === "draftGroup") && (
        <ChatDialog
          initialProjectId={dialog.projectId}
          chat={
            dialog.type === "group"
              ? dialogChat
              : dialog.type === "draftGroup" && draft && draft.id === dialog.id ? { ...draft, name: draft.name || t("新群聊", "New group chat") } : undefined
          }
          {...state}
          invoke={invoke}
          onDone={finishChat}
          onEditDraft={dialog.type === "draftGroup" ? changes => {
            if (draft && draftPages.current[draftKey]?.id === dialog.id) updateDraft(draftKey, { ...draft, ...changes });
            close();
          } : undefined}
          onClose={close}
          newBot={draft => setDialog({ type: "bot", returnTo: { ...dialog, ...draft } })}
        />
      )}
      </FileMenuError.Provider>
    </div>
  );
}
function RemoveBot({ bot, onClose, onDone }: {bot: Bot; onClose: () => void; onDone: () => Promise<void>}) {
  const t = useLanguage();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  return (
    <Modal
      title={t(`移除 ${bot.name}？`, `Remove ${bot.name}?`)}
      subtitle={t("Bot 将退出群组并解除频道绑定。聊天记录、工作区文件和记忆会保留。", "The bot will leave its groups and disconnect from its channels. Chat history, workspace files and memory will be kept.")}
      onClose={onClose}
    >
      <Notice>{error}</Notice>
      <div className="form-actions">
        <Button onClick={onClose}>{t("取消", "Cancel")}</Button>
        <Button
          variant="danger"
          busy={busy}
          onClick={async () => {
            setBusy(true);
            try {
              await invoke("removeBot", { id: bot.id });
              await onDone();
            } catch (err) {
              setError(errorText(err));
            } finally {
              setBusy(false);
            }
          }}
        >
          {t("确认移除", "Remove")}
        </Button>
      </div>
    </Modal>
  );
}
