import { usePanel, useSearch } from "./workspace/useQuery";
import type { AgentTask } from "../shared/contracts/workspace-views.mts";
import type { BotBinding, Chat, CommandCall, ItemAction, ItemControls, ItemNavigation, Labels, OpenBotHome, PickId, Refresh, RendererState, RunCommand, Translate } from "./model.ts";
import { BotImportedAutomations } from './BotSharedAutomations';
import { BotConnectors } from "./BotConnectors";
import React, { useMemo, useRef, useState } from "react";
import {
  Activity, ArrowLeft, CalendarClock, ChevronRight, ClipboardList,
  GitBranch, House, ListFilter, MessageCircle, Play, Search, Settings, ShieldCheck, SquarePen, Users,
} from "lucide-react";
import { homeRequests, type ActivityLinks } from "./inbox.ts";
import { BotItemsHome, BotItemDetail } from "./BotItemsPanel";
import { BotSuggestions } from "./BotSuggestions";
import { MaintenanceSummary } from "./BotMaintenanceResults";
import { BotAvatar } from "./BotAvatar";
import { delegationStatusLabel, delegationWorkStatus } from "./botDelegationViews";
import { dispatchModeLabel } from "./botDispatchDraft";
import { listSubagents, agentStatusLabel } from "./subagentStatus";
import { useLanguage } from "./preferences";
import { Button, IconButton, Notice, errorText, providerName } from "./ui";
import { BrowserView, DocumentView, FilesView, webAddress } from "./WorkspaceViews";
import "./bot-workbench-tabs.css";
import "./workspace-panel.css";

import { bindPanel, type PanelTarget, type FileDraft } from "./panels.ts";

type WorkbenchAction = ItemAction | "botRunPatrol" | "botRunTidy" | "channelSetBot";
export interface TabNavigation extends ItemNavigation, Pick<BotBinding, "bot"> {
  tab: string;
  activityLinks: ActivityLinks;
  section?: string;
  onTab: (tab: string, section?: string) => void;
  onOpenHome: OpenBotHome;
  onNewChat: PickId;
  onConfigureChannel: PickId;
  onOpenAgent: (chatId: string, botId: string, agentKey: string) => void;
}
interface TabProps extends TabNavigation, BotBinding {
  snapshot: RendererState;
  onSettings: (section?: string) => void;
  onRefresh: Refresh;
  onOpenSchedule: PickId;
}
interface HomeProps extends Omit<TabProps, "tab" | "section" | "onTab" | "onRefresh" | "onConfigureChannel" | "onOpenAgent">, Omit<ItemControls, "act"> {
  act: RunCommand<WorkbenchAction>;
  hidden: boolean;
  reveal: boolean;
}
interface ActionProps {
  icon?: import("lucide-react").LucideIcon;
  image?: React.ReactNode;
  title: React.ReactNode;
  detail?: React.ReactNode;
  value?: React.ReactNode;
  onClick: () => void;
  disabled?: boolean;
}

const taskStates: Labels = {
  queued:["排队中", "Queued"], running:["运行中", "Running"], approval:["等待处理", "Needs attention"],
  done:["已完成", "Completed"], failed:["运行失败", "Failed"], interrupted:["已中断", "Interrupted"],
  skipped:["已跳过", "Skipped"], stopped:["已停止", "Stopped"], cancelled:["已取消", "Cancelled"],
};
function Section({ title, action, children }: {title: string, action?: React.ReactNode, children: React.ReactNode}) {
  return <section className="bwt-section">
    <header><h3>{title}</h3>{action}</header>
    <div className="bwt-rows">{children}</div>
  </section>;
}

function ActionRow({ icon:Icon, image, title, detail, value, onClick, disabled }: ActionProps) {
  return <button type="button" className="bwt-row" onClick={onClick} disabled={disabled}>
    {image || (Icon && <Icon size={16} aria-hidden="true"/>)}
    <span className="bwt-copy"><span>{title}</span>{detail && <small>{detail}</small>}</span>
    {value && <small className="bwt-value">{value}</small>}
    <ChevronRight size={14} aria-hidden="true"/>
  </button>;
}

function formatTime(value: string | number, t: Translate) {
  return new Date(value).toLocaleString(t("zh-CN","en-US"), {
    month:"short", day:"numeric", hour:"2-digit", minute:"2-digit",
  });
}

function Home({ hidden, reveal, activityLinks, invoke, onOpenItemResource, bot, snapshot, onOpenChat, onOpenHome, onSettings, onNewChat, onOpenSchedule, onOpenItem, act, busy }: HomeProps) {
  const t = useLanguage();
  const [needsYouOnly, setNeedsYouOnly] = useState(false);
  const requests = homeRequests(activityLinks.entries, {botId:bot.id});
  const [taskLimit, setTaskLimit] = useState(5);
  const account = snapshot.accounts.find(account => account.id === bot.accountId);
  const activity = usePanel(invoke,snapshot.view ? {kind:"runs",botId:bot.id} : null,snapshot.revision,Math.ceil((taskLimit+1)/50)*50);
  const tasks = snapshot.view ? activity.data?.runs ?? [] : snapshot.tasks.filter(task => task.botId === bot.id).reverse();
  const continuationInputs = snapshot.delegation.continuationInputs;
  const messages = new Map(snapshot.view ? [] : snapshot.messages.map(message => [message.id,message]));
  const jobs = (snapshot.schedules || []).filter(job => job.botId === bot.id)
    .sort((a,b) => (a.nextRunAt ?? Infinity) - (b.nextRunAt ?? Infinity));
  return <div className="bwt-scroll" hidden={hidden}>
    <div className="bwt-identity">
      <BotAvatar bot={bot} size={44}/>
      <div><h2>{bot.name}</h2><small>{providerName(account?.provider)} · {bot.paused ? t("已暂停","Paused") : t("已启用","Enabled")}</small>
        {bot.homeError === true && <small className="bwt-home-issue">{t("无法访问 Bot 目录，请检查目录权限。","Can’t access the bot folder. Check its permissions.")}</small>}
      </div>
      {(bot.items?.length > 0 || requests.length > 0 || needsYouOnly) && <IconButton icon={ListFilter} aria-pressed={needsYouOnly}
        label={t("只看需要你的事项","Show only items that need you")} onClick={() => setNeedsYouOnly(value => !value)}/>}
      <IconButton icon={Settings} label={t("Bot 设置","Bot settings")} onClick={() => onSettings()}/>
    </div>
    <BotItemsHome key={bot.id} openRequest={activityLinks.open} {...{bot,requests,needsYouOnly,onOpenItem,act,busy,hidden}}/>
    <div className="bwt-actions">
      <Button icon={House} onClick={() => onOpenHome(bot.id)}>{t("主聊天","Main chat")}</Button>
      <Button icon={SquarePen} disabled={bot.paused} onClick={() => onNewChat(bot.id)}>{t("新建聊天","New chat")}</Button>
    </div>
    <Section title={t("活动","Activity")}>
      {activity.error && <Notice>{activity.error}</Notice>}
      {!activity.loading && !activity.error && !tasks.length && <p className="bwt-empty">{t("暂无运行记录","No runs yet")}</p>}
      {tasks.slice(0,taskLimit).map(task => <ActionRow key={task.id} icon={Activity}
        title={continuationInputs.has(task.messageId) ? t("汇总派工结果", "Summarize delegated work") :
          ("text" in task ? task.text : messages.get(task.messageId)?.text) || snapshot.chats.find(chat => chat.id === task.chatId)?.name || bot.name}
        detail={formatTime(task.createdAt,t)} value={t(...(taskStates[task.status] || [task.status, task.status]))}
        onClick={() => onOpenChat(task.chatId)}/>)}
      {tasks.length > taskLimit && <button className="bwt-more" onClick={() => setTaskLimit(n => n+10)}>{t("更多活动","More activity")}</button>}
    </Section>
    <Section title={t("计划","Schedule")}>
      {([[t("巡视","Look around"), "lookAround", "botRunPatrol", bot.patrolRunning],
        [t("记忆维护","Memory upkeep"), "tidyUp", "botRunTidy", bot.tidyRunning]] as const).filter(([,key]) =>
          key !== "lookAround" || ["codex","claude"].includes(account?.provider || "")).map(([label,key,method,running]) =>
          <div className="bwt-task bwt-schedules" key={key}>
            <ActionRow icon={CalendarClock} title={label} detail={<MaintenanceSummary bot={bot} patrol={key === "lookAround"}/>}
              value={bot[key]?.on ? t("已开启","On") : t("已关闭","Off")} onClick={() => onSettings(key)}/>
            <IconButton icon={Play} label={t("立即运行","Run now") + " · " + label} disabled={bot.paused || busy || running}
              onClick={() => act(method, {id:bot.id})}/>
          </div>)}
      {jobs.map(job => <ActionRow key={job.id} icon={CalendarClock} title={job.name}
        detail={job.enabled && job.nextRunAt != null ? formatTime(job.nextRunAt,t) : t("已停用","Inactive")} onClick={() => onOpenSchedule(job.id)}/>)}
    </Section>
    <BotImportedAutomations bot={bot} snapshot={snapshot} invoke={invoke} onSchedule={onOpenSchedule}/>
    <BotSuggestions {...{bot,hidden,reveal,invoke,onOpenChat,onOpenItemResource}}/>
  </div>;
}

function ChatList({ bot, snapshot, invoke, onOpenChat, onOpenHome, onNewChat, onOpenAgent }: Pick<TabProps, "bot" | "invoke" | "snapshot" | "onOpenChat" | "onOpenHome" | "onNewChat" | "onOpenAgent">) {
  const t = useLanguage();
  const [query,setQuery] = useState("");
  const needle = query.trim().toLocaleLowerCase();
  const channelByChat = useMemo(() => new Map((snapshot.channels || []).flatMap(channel =>
    channel.chats.map(chat => [chat.id,channel.id]))), [snapshot.channels]);
  const owned = useMemo(() => snapshot.chats.filter(chat =>
    !chat.archived && chat.members.includes(bot.id) && chat.kind !== "agent"), [snapshot.chats,bot.id]);
  const { delegation } = snapshot;
  const assigned = useMemo(() => (delegation.byBot.get(bot.id) || [])
    .filter(work => work.targetChat && !work.targetChat.archived)
    .sort((a,b) => Date.parse(b.createdAt || "") - Date.parse(a.createdAt || "")), [bot.id,delegation]);
  const assignmentChats = new Set(assigned.filter(work => work.scope === "direct").map(work => work.childChatId));
  const assignmentRows = assigned.map(work => {
    const title = work.instruction || work.targetChat?.name || t("派工任务", "Assigned task");
    const type = work.scope === "direct" ? t("独立工作对话", "Separate work chat") : work.mode === "review"
      ? t("群内审查", "Group review") : t("群内任务", "Group task");
    const detail = [type, work.scope === "direct" && dispatchModeLabel(work.mode,t), work.sourceName, work.sourceChat?.name].filter(Boolean).join(" · ");
    const status = delegationStatusLabel(delegationWorkStatus(work),t);
    return { work, title, detail, status };
  }).filter(({ work, title, detail, status }) => !needle ||
    [title, detail, status, work.result].some(text => text?.toLocaleLowerCase().includes(needle)));
  const list = usePanel(invoke,snapshot.view ? {kind:"bot",botId:bot.id} : null,snapshot.revision);
  const search = useSearch(invoke,snapshot.view ? {scope:"bot",botId:bot.id,query:needle} : null,snapshot.revision);
  const {hits, previews} = useMemo(() => {
    if (snapshot.view) return {hits:new Set(search.data?.map(hit=>hit.chatId)),previews:new Map(list.data?.previews)};
    const hits = new Set<string>(), previews = new Map<string, string>();
    const ids = new Set(owned.map(chat => chat.id));
    for (const {id,chatId,text} of snapshot.messages) {
      if (!text || !ids.has(chatId) || delegation.continuationInputs.has(id)) continue;
      previews.set(chatId,text);
      if (needle && text.toLocaleLowerCase().includes(needle)) hits.add(chatId);
    }
    return {hits,previews};
  }, [snapshot.messages,owned,needle,delegation,!!snapshot.view,list.data,search.data]);
  const workers = useMemo(() => {
    const byChat = new Map<string, AgentTask[]>();
    for (const task of snapshot.view ? list.data?.agents ?? [] : snapshot.tasks) {
      if (task.botId !== bot.id || !task.events?.some(event => event.agent)) continue;
      if (!byChat.has(task.chatId)) byChat.set(task.chatId,[]);
      byChat.get(task.chatId)!.push(task);
    }
    return owned.flatMap(chat => listSubagents(chat.id,byChat.get(chat.id) || [],[bot],snapshot.accounts)
      .map(worker => ({...worker,chat}))).sort((a,b) => b.recencyAtMs-a.recencyAtMs);
  }, [snapshot.tasks,snapshot.accounts,owned,bot,!!snapshot.view,list.data]);
  const homeName = t("主聊天","Main chat");
  const sideName = t("Bot 聊天","Bot chat");
  const groupChats: [string, Chat[]][] = [
    [t("聊天","Chats"), owned.filter(chat => chat.kind === "direct" && !channelByChat.has(chat.id) && !assignmentChats.has(chat.id))],
    [t("群组","Groups"), owned.filter(chat => chat.kind === "group")],
    [t("频道聊天","Channel chats"), owned.filter(chat => channelByChat.has(chat.id))],
  ];
  const groups = groupChats.map(([heading,chats]) => [heading,chats.map(chat => ({chat, home:chat.homeBotId === bot.id,
    title:chat.homeBotId === bot.id ? homeName : chat.name || sideName}))
    .filter(({chat,title}) => !needle || title.toLocaleLowerCase().includes(needle) || hits.has(chat.id))
    .sort((a,b) => Number(b.home)-Number(a.home))] as const).filter(([,entries]) => entries.length);
  const workerHits = workers.filter(worker => !needle || [worker.name,worker.model,worker.chat.name,agentStatusLabel(worker.status,t)]
    .some(value => value?.toLocaleLowerCase().includes(needle)));
  const showHome = !owned.some(chat => chat.homeBotId === bot.id) && (!needle || homeName.toLocaleLowerCase().includes(needle));
  return <div className="bwt-scroll">
    <div className="bwt-heading"><h2>{t("聊天","Chats")}</h2>
      <IconButton icon={SquarePen} label={t("新建 Bot 聊天","New bot chat")} disabled={bot.paused} onClick={() => onNewChat(bot.id)}/></div>
    <label className="bwt-search"><Search size={16}/><input type="search" value={query} onChange={event => setQuery(event.target.value)}
      aria-label={t("搜索此 Bot 的聊天","Search this bot’s chats")} placeholder={t("搜索聊天、消息或子智能体","Search chats, messages or subagents")}/></label>
    {(list.error || search.error) && <Notice>{list.error || search.error}</Notice>}
    {showHome && <ActionRow icon={House} title={homeName} onClick={() => onOpenHome(bot.id)}/>}
    {assignmentRows.length > 0 && <Section title={t("接到的任务", "Assigned work")}>
      {assignmentRows.map(({work,title,detail,status}) => <ActionRow key={work.childTaskId}
        icon={work.mode === "review" ? ShieldCheck : ClipboardList} title={title} detail={detail} value={status}
        onClick={() => onOpenChat(work.childChatId,work.childTaskId)}/>)}
    </Section>}
    {groups.map(([heading,entries]) => <Section key={heading} title={heading}>
      {entries.map(({chat,home,title}) => <ActionRow key={chat.id} icon={home ? House : chat.kind === "group" ? Users : MessageCircle}
        title={title} detail={previews.get(chat.id)} onClick={() => onOpenChat(chat.id)}/>)}
    </Section>)}
    {workerHits.length > 0 && <Section title={t("子智能体","Subagents")}>
      {workerHits.map(worker => <ActionRow key={worker.chat.id + worker.key} icon={GitBranch}
        title={worker.name} detail={worker.chat.homeBotId === bot.id ? homeName : worker.chat.name}
        value={agentStatusLabel(worker.status,t)} onClick={() => onOpenAgent(worker.chat.id,bot.id,worker.key)}/>)}
    </Section>}
    {!list.loading && !search.loading && !showHome && !groups.length && !workerHits.length && !assignmentRows.length && <p className="bwt-empty">{t("没有匹配的聊天","No matching chats")}</p>}
  </div>;
}

// Preserve in-progress edits when switching sidebar tabs or visiting another bot.
const fileDrafts = new Map<string, Map<string, PanelTarget>>();

function BotFiles({bot, invoke, profileFile}: BotBinding & {profileFile: string | null}) {
  const t = useLanguage();
  const [view, setView] = useState<PanelTarget>(() => {
    const drafts = fileDrafts.get(bot.id);
    if (profileFile) return drafts?.get(profileFile) || {type:"file", path:profileFile};
    return (drafts && [...drafts.values()].at(-1)) || {type:"files", path:""};
  });
  function remember(view: PanelTarget, dirty: FileDraft | false | null) {
    const drafts = fileDrafts.get(bot.id) || new Map<string, PanelTarget>();
    const key = view.path || "";
    drafts.delete(key);
    if (dirty) drafts.set(key, view);
    if (drafts.size) fileDrafts.set(bot.id, drafts);
    else fileDrafts.delete(bot.id);
  }
  const [discard,setDiscard] = useState(false);
  const call = useMemo(() => bindPanel(invoke,{botId:bot.id,botWorkspace:true}),[invoke,bot.id]);
  const directory = view.directory || "";
  const open = (next: PanelTarget) => {
    if (next.type === "url" && !webAddress(next.url)) return;
    const parent = view.type === "files" && next.type === "file" ? next.path.split("/").slice(0,-1).join("/") : directory;
    setView((next.type === "file" && fileDrafts.get(bot.id)?.get(next.path)) || {...next, directory:next.directory ?? parent});
  };
  const back = () => {
    remember(view, false);
    setDiscard(false);
    setView({type:"files",path:directory});
  };
  function draft(next: FileDraft | null) {
    const updated = {...view, draft:next};
    remember(updated, next);
    setView(updated);
  }
  return <div className="bwt-files">
    {view.type === "files" ? <FilesView initialPath={view.path} rootLabel={bot.name}
      call={call} open={open}/> : <>
      <div className="bwt-file-nav">
        <button type="button" onClick={() => view.draft ? setDiscard(true) : back()}>
          <ArrowLeft size={15}/>{t("返回文件","Back to files")}</button>
      </div>
      {discard && <div className="bwt-confirm" role="alert">
        <p>{t("放弃本次修改？","Discard these edits?")}</p>
        <Button onClick={() => setDiscard(false)}>{t("继续编辑","Keep editing")}</Button>
        <Button onClick={back}>{t("放弃修改","Discard")}</Button>
      </div>}
      {view.type === "url" ? <BrowserView url={view.url} onNavigate={url => setView(current => ({...current,url}))} setTitle={() => {}}/> :
        <DocumentView key={view.path || "new"} tab={view} call={call} open={open} onDraft={draft}
          onSaved={path => open({type:"file",path})}/>}
    </>}
  </div>;
}

export default function BotWorkbenchTabs({tab, section, onTab, bot, activityLinks, snapshot, invoke, onOpenChat, onOpenItemResource, onSettings, onRefresh, onNewChat, onOpenHome, onConfigureChannel, onOpenAgent, onOpenSchedule}: TabProps) {
  const [error,setError] = useState("");
  const [busy,setBusy] = useState(false);
  const pending = useRef(false);
  const itemWalk = useRef<{botId: string, id: string, ids?: string[]} | null>(null);
  function openItem(id: string, ids?: string[]) {
    itemWalk.current = {botId:bot.id,id,ids};
    onTab("home",id);
  }
  function backFromItem() {
    itemWalk.current = null;
    onTab("home");
  }
  async function act(...call: CommandCall<WorkbenchAction>) {
    if (pending.current) return false;
    pending.current = true;
    setBusy(true); setError("");
    try { await invoke(...call); await onRefresh?.(); return true; }
    catch (e) { setError(errorText(e)); return false; }
    finally { pending.current = false; setBusy(false); }
  }
  return <div className="bot-workbench-page" data-bot-tab={tab}>
    <Notice>{error}</Notice>
    {tab === "home" && <Home hidden={Boolean(section && section !== "suggestions")} reveal={section === "suggestions"} onOpenItem={openItem}
      {...{bot,activityLinks,snapshot,onOpenChat,onOpenHome,onNewChat,onSettings,onOpenSchedule,invoke,onOpenItemResource,act,busy}}/>}
    {tab === "home" && section && section !== "suggestions" && <BotItemDetail key={section} itemId={section} onBack={backFromItem}
      walkIds={itemWalk.current?.id === section && itemWalk.current.botId === bot.id ? itemWalk.current.ids : undefined}
      onOpenItem={openItem} {...{bot,snapshot,invoke,onOpenChat,onOpenItemResource,act,busy}}/>}
    {tab === "chats" && <ChatList {...{bot,snapshot,invoke,onOpenChat,onOpenHome,onNewChat,onOpenAgent}}/>}
    {tab === "connectors" && <BotConnectors key={bot.id} {...{bot,invoke,snapshot,onConfigureChannel,onOpenChat,act,busy}}/>}
    {tab === "files" && <BotFiles key={bot.id} {...{bot,invoke}} profileFile={section && ["SOUL.md","MEMORY.md"].includes(section) ? section : null}/>}
  </div>;
}
