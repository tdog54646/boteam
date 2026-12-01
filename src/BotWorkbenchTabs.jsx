import React, { useCallback, useMemo, useRef, useState } from "react";
import {
  Activity, ArrowLeft, CalendarClock, ChevronRight,
  GitBranch, House, ListTodo, MessageCircle, Play, Search, Settings, SquarePen, Users,
} from "lucide-react";
import { platforms } from "../desktop/channels/catalog.mjs";
import { BotAvatar } from "./BotAvatar";
import { listSubagents, agentStatusLabel } from "./Subagents";
import { PlatformIcon, statusLabel } from "./ChannelPlatform";
import { useLanguage } from "./preferences";
import { Button, IconButton, Notice, errorText, providerName } from "./ui";
import { BrowserView, DocumentView, FilesView, webAddress } from "./WorkspaceViews";
import "./bot-workbench-tabs.css";
import "./workspace-panel.css";

const taskStates = {
  queued:["排队中", "Queued"], running:["运行中", "Running"], approval:["等待批准", "Needs approval"],
  done:["已完成", "Completed"], failed:["运行失败", "Failed"], interrupted:["已中断", "Interrupted"],
  skipped:["已跳过", "Skipped"], stopped:["已停止", "Stopped"], cancelled:["已取消", "Cancelled"],
};
const itemStates = {
  open:["待处理", "Open"], planned:["已计划", "Planned"], done:["已完成", "Done"], stale:["长期无活动", "Inactive"],
};

function Section({ title, action, children }) {
  return <section className="bwt-section">
    <header><h3>{title}</h3>{action}</header>
    <div className="bwt-rows">{children}</div>
  </section>;
}

function ActionRow({ icon:Icon, image, title, detail, value, onClick, disabled }) {
  return <button type="button" className="bwt-row" onClick={onClick} disabled={disabled}>
    {image || (Icon && <Icon size={16} aria-hidden="true"/>)}
    <span className="bwt-copy"><span>{title}</span>{detail && <small>{detail}</small>}</span>
    {value && <small className="bwt-value">{value}</small>}
    <ChevronRight size={14} aria-hidden="true"/>
  </button>;
}

function formatTime(value, t) {
  return new Date(value).toLocaleString(t("zh-CN","en-US"), {
    month:"short", day:"numeric", hour:"2-digit", minute:"2-digit",
  });
}

function Home({ bot, snapshot, onOpenChat, onOpenHome, onSettings, onNewChat, onOpenSchedule, act, busy }) {
  const t = useLanguage();
  const [filter, setFilter] = useState("pending");
  const [showMore, setShowMore] = useState(false);
  const [taskLimit, setTaskLimit] = useState(5);
  const account = snapshot.accounts.find(account => account.id === bot.accountId);
  const tasks = snapshot.tasks.filter(task => task.botId === bot.id).reverse();
  const messages = new Map(snapshot.messages.map(message => [message.id,message]));
  const items = (bot.items || []).filter(item => filter === "all" ||
    (filter === "done" ? item.status === "done" : item.status !== "done"));
  const jobs = (snapshot.schedules || []).filter(job => job.botId === bot.id && job.enabled && job.nextRunAt)
    .sort((a,b) => a.nextRunAt - b.nextRunAt);
  return <div className="bwt-scroll">
    <div className="bwt-identity">
      <BotAvatar bot={bot} size={44}/>
      <div><h2>{bot.name}</h2><small>{providerName(account?.provider)} · {bot.paused ? t("已暂停","Paused") : t("已启用","Enabled")}</small></div>
      <IconButton icon={Settings} label={t("Bot 设置","Bot settings")} onClick={() => onSettings()}/>
    </div>
    <div className="bwt-actions">
      <Button icon={House} onClick={() => onOpenHome(bot.id)}>{t("主聊天","Main chat")}</Button>
      <Button icon={SquarePen} disabled={bot.paused} onClick={() => onNewChat(bot.id)}>{t("新建聊天","New chat")}</Button>
    </div>
    <Section title={t("事项","Items")} action={<select aria-label={t("筛选事项","Filter items")} value={filter}
      onChange={event => { setFilter(event.target.value); setShowMore(false); }}>
      <option value="pending">{t("未完成","Unfinished")}</option>
      <option value="done">{t("已完成","Completed")}</option>
      <option value="all">{t("全部","All")}</option>
    </select>}>
      {!items.length && <p className="bwt-empty">{t("没有符合条件的事项","No matching items")}</p>}
      {(showMore ? items : items.slice(0,5)).map(item =>
        <div className="bwt-item" key={item.id}>
          <ActionRow icon={ListTodo} title={item.title} detail={item.detail} onClick={() => onOpenChat(item.chatId)}/>
          <select aria-label={item.title + " · " + t("事项状态","Item status")} disabled={busy} value={item.status}
            onChange={event => act("botSetItem", {id:bot.id, itemId:item.id, status:event.target.value})}>
            {Object.entries(itemStates).filter(([key]) => key !== "stale" || item.status === key)
              .map(([key, label]) => <option key={key} value={key} disabled={key === "stale"}>{t(...label)}</option>)}
          </select>
        </div>)}
      {!showMore && items.length > 5 && <button className="bwt-more" onClick={() => setShowMore(true)}>{t("查看全部事项","Show all items")}</button>}
    </Section>
    <Section title={t("活动","Activity")}>
      {!tasks.length && <p className="bwt-empty">{t("暂无运行记录","No runs yet")}</p>}
      {tasks.slice(0,taskLimit).map(task => <ActionRow key={task.id} icon={Activity}
        title={messages.get(task.messageId)?.text || snapshot.chats.find(chat => chat.id === task.chatId)?.name || bot.name}
        detail={formatTime(task.createdAt,t)} value={t(...(taskStates[task.status] || [task.status, task.status]))}
        onClick={() => onOpenChat(task.chatId)}/>)}
      {tasks.length > taskLimit && <button className="bwt-more" onClick={() => setTaskLimit(n => n+10)}>{t("更多活动","More activity")}</button>}
    </Section>
    <Section title={t("计划","Schedule")}>
      {[[t("巡视","Look around"), "lookAround", "botRunPatrol", bot.lastPatrol],
        [t("记忆维护","Memory upkeep"), "tidyUp", "botRunTidy", bot.lastTidy]].filter(([,key]) =>
          key !== "lookAround" || ["codex","claude"].includes(account?.provider)).map(([label,key,method,last]) =>
          <div className="bwt-task" key={key}>
            <ActionRow icon={CalendarClock} title={label} detail={last ? t("上次运行","Last run") + " · " + formatTime(last,t) : undefined}
              value={bot[key]?.on ? t("已开启","On") : t("已关闭","Off")} onClick={() => onSettings(key)}/>
            <IconButton icon={Play} label={t("立即运行","Run now") + " · " + label} disabled={bot.paused || busy}
              onClick={() => act(method, {id:bot.id})}/>
          </div>)}
      {jobs.map(job => <ActionRow key={job.id} icon={CalendarClock} title={job.name}
        detail={formatTime(job.nextRunAt,t)} onClick={() => onOpenSchedule(job.id)}/>)}
    </Section>
    <Notice>{bot.maintenanceError}</Notice>
  </div>;
}

function ChatList({ bot, snapshot, onOpenChat, onOpenHome, onNewChat, onOpenAgent }) {
  const t = useLanguage();
  const [query,setQuery] = useState("");
  const needle = query.trim().toLocaleLowerCase();
  const channelByChat = useMemo(() => new Map((snapshot.channels || []).flatMap(channel =>
    channel.chats.map(chat => [chat.id,channel.id]))), [snapshot.channels]);
  const owned = useMemo(() => snapshot.chats.filter(chat =>
    !chat.archived && chat.members.includes(bot.id) && chat.kind !== "agent"), [snapshot.chats,bot.id]);
  const {hits, previews} = useMemo(() => {
    const hits = new Set(), previews = new Map();
    const ids = new Set(owned.map(chat => chat.id));
    for (const {chatId,text} of snapshot.messages) {
      if (!text || !ids.has(chatId)) continue;
      previews.set(chatId,text);
      if (needle && text.toLocaleLowerCase().includes(needle)) hits.add(chatId);
    }
    return {hits,previews};
  }, [snapshot.messages,owned,needle]);
  const workers = useMemo(() => {
    const byChat = new Map();
    for (const task of snapshot.tasks) {
      if (task.botId !== bot.id || !task.events?.some(event => event.agent)) continue;
      if (!byChat.has(task.chatId)) byChat.set(task.chatId,[]);
      byChat.get(task.chatId).push(task);
    }
    return owned.flatMap(chat => listSubagents(chat.id,byChat.get(chat.id) || [],[bot],snapshot.accounts)
      .map(worker => ({...worker,chat}))).sort((a,b) => b.recencyAtMs-a.recencyAtMs);
  }, [snapshot.tasks,snapshot.accounts,owned,bot]);
  const homeName = t("主聊天","Main chat");
  const sideName = t("Bot 聊天","Bot chat");
  const groups = [
    [t("聊天","Chats"), owned.filter(chat => chat.kind === "direct" && !channelByChat.has(chat.id))],
    [t("群组","Groups"), owned.filter(chat => chat.kind === "group")],
    [t("频道聊天","Channel chats"), owned.filter(chat => channelByChat.has(chat.id))],
  ].map(([heading,chats]) => [heading,chats.map(chat => ({chat, home:chat.homeBotId === bot.id,
    title:chat.homeBotId === bot.id ? homeName : chat.name || sideName}))
    .filter(({chat,title}) => !needle || title.toLocaleLowerCase().includes(needle) || hits.has(chat.id))
    .sort((a,b) => Number(b.home)-Number(a.home))]).filter(([,entries]) => entries.length);
  const workerHits = workers.filter(worker => !needle || [worker.name,worker.model,worker.chat.name,agentStatusLabel(worker.status,t)]
    .some(value => value?.toLocaleLowerCase().includes(needle)));
  const showHome = !owned.some(chat => chat.homeBotId === bot.id) && (!needle || homeName.toLocaleLowerCase().includes(needle));
  return <div className="bwt-scroll">
    <div className="bwt-heading"><h2>{t("聊天","Chats")}</h2>
      <IconButton icon={SquarePen} label={t("新建 Bot 聊天","New bot chat")} disabled={bot.paused} onClick={() => onNewChat(bot.id)}/></div>
    <label className="bwt-search"><Search size={16}/><input type="search" value={query} onChange={event => setQuery(event.target.value)}
      aria-label={t("搜索此 Bot 的聊天","Search this bot’s chats")} placeholder={t("搜索聊天、消息或子智能体","Search chats, messages or subagents")}/></label>
    {showHome && <ActionRow icon={House} title={homeName} onClick={() => onOpenHome(bot.id)}/>}
    {groups.map(([heading,entries]) => <Section key={heading} title={heading}>
      {entries.map(({chat,home,title}) => <ActionRow key={chat.id} icon={home ? House : chat.kind === "group" ? Users : MessageCircle}
        title={title} detail={previews.get(chat.id)} onClick={() => onOpenChat(chat.id)}/>)}
    </Section>)}
    {workerHits.length > 0 && <Section title={t("子智能体","Subagents")}>
      {workerHits.map(worker => <ActionRow key={worker.chat.id + worker.key} icon={GitBranch}
        title={worker.name} detail={worker.chat.homeBotId === bot.id ? homeName : worker.chat.name}
        value={agentStatusLabel(worker.status,t)} onClick={() => onOpenAgent(worker.chat.id,bot.id,worker.key)}/>)}
    </Section>}
    {!showHome && !groups.length && !workerHits.length && <p className="bwt-empty">{t("没有匹配的聊天","No matching chats")}</p>}
  </div>;
}

function Connectors({bot, snapshot, onConfigureChannel, onSettings, act, busy}) {
  const t = useLanguage();
  const [pending,setPending] = useState("");
  const configs = new Map((snapshot.channels || []).filter(channel => channel.configured).map(channel => [channel.id, channel]));
  const assigned = platforms.filter(platform => configs.get(platform.id)?.botId === bot.id);
  const available = platforms.filter(platform => configs.get(platform.id)?.botId !== bot.id);
  function bind(channel, botId) {
    return act("channelSetBot", {id:channel.id, botId, grantConnector:!!botId,
      expectedBotId:channel.botId, expectedRevision:channel.permissionRevision}).then(ok => { if (ok) setPending(""); });
  }
  return <div className="bwt-scroll">
    <div className="bwt-heading"><h2>{t("连接器","Connectors")}</h2>
      <IconButton icon={Settings} label={t("连接器权限","Connector access")} onClick={() => onSettings("connectors")}/>
    </div>
    <Section title={t("已绑定","Assigned")}>
      {!assigned.length && <p className="bwt-empty">{t("尚未绑定连接器","No connectors assigned")}</p>}
      {assigned.map(p => {
        const channel = configs.get(p.id);
        return <div className="bwt-task" key={p.id}>
          <ActionRow image={<PlatformIcon id={p.id}/>} title={p.name} detail={channel.account}
            value={bot.connectors?.includes(p.id) ? statusLabel(channel.status,t) : t("访问已关闭","Access off")}
            onClick={() => onConfigureChannel(p.id)}/>
          <button className="bwt-text" disabled={busy} onClick={() => bind(channel,"")}>{t("解绑","Unassign")}</button>
        </div>;
      })}
    </Section>
    <Section title={t("可添加的连接器","Available connectors")}>
      {available.map(p => {
        const channel = configs.get(p.id);
        const owner = snapshot.bots.find(other => other.id === channel?.botId);
        return <React.Fragment key={p.id}>
          <ActionRow image={<PlatformIcon id={p.id}/>} title={p.name} disabled={busy || bot.paused}
            detail={owner ? t("当前绑定", "Assigned to") + " · " + owner.name : undefined}
            value={channel ? t("绑定","Assign") : t("连接","Connect")}
            onClick={() => channel ? setPending(pending === p.id ? "" : p.id) : onConfigureChannel(p.id)}/>
          {pending === p.id && channel && <div className="bwt-confirm">
            <p>{t(`将 ${p.name} 的新消息交给 ${bot.name}？`,`Route new ${p.name} messages to ${bot.name}?`)}</p>
            <Button disabled={busy} onClick={() => setPending("")}>{t("取消","Cancel")}</Button>
            <Button variant="primary" disabled={busy || bot.paused} onClick={() => bind(channel,bot.id)}>{t("确认绑定","Assign connector")}</Button>
          </div>}
        </React.Fragment>;
      })}
      {!available.length && <p className="bwt-empty">{t("所有连接器均已绑定","All connectors are assigned")}</p>}
    </Section>
  </div>;
}

// Preserve in-progress edits when switching sidebar tabs or visiting another bot.
const fileDrafts = new Map();

function BotFiles({bot, invoke}) {
  const t = useLanguage();
  const [view, setView] = useState(() => fileDrafts.get(bot.id) || {type:"files", path:""});
  const [discard,setDiscard] = useState(false);
  const call = useCallback((method, payload) => invoke(method, {...payload, botId:bot.id, botWorkspace:true}),[invoke,bot.id]);
  const directory = view.directory || "";
  const open = next => {
    if (next.type === "url" && !webAddress(next.url)) return;
    const parent = next.type === "file" ? next.path.split("/").slice(0,-1).join("/") : directory;
    setView({...next, directory:next.directory ?? parent});
  };
  const back = () => {
    fileDrafts.delete(bot.id);
    setDiscard(false);
    setView({type:"files",path:directory});
  };
  function draft(next) {
    const updated = {...view, draft:next};
    if (next) fileDrafts.set(bot.id,updated);
    else fileDrafts.delete(bot.id);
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
          onSaved={path => { fileDrafts.delete(bot.id); open({type:"file",path}); }}/>}
    </>}
  </div>;
}

export default function BotWorkbenchTabs({tab, bot, snapshot, invoke, onOpenChat, onSettings, onRefresh, onNewChat, onOpenHome, onConfigureChannel, onOpenAgent, onOpenSchedule}) {
  const [error,setError] = useState("");
  const [busy,setBusy] = useState(false);
  const pending = useRef(false);
  async function act(method, payload) {
    if (pending.current) return false;
    pending.current = true;
    setBusy(true); setError("");
    try { await invoke(method,payload); await onRefresh?.(); return true; }
    catch (e) { setError(errorText(e)); return false; }
    finally { pending.current = false; setBusy(false); }
  }
  return <div className="bot-workbench-page" data-bot-tab={tab}>
    <Notice>{error}</Notice>
    {tab === "home" && <Home {...{bot,snapshot,onOpenChat,onOpenHome,onNewChat,onSettings,onOpenSchedule,act,busy}}/>}
    {tab === "chats" && <ChatList {...{bot,snapshot,onOpenChat,onOpenHome,onNewChat,onOpenAgent}}/>}
    {tab === "connectors" && <Connectors {...{bot,snapshot,onConfigureChannel,onSettings,act,busy}}/>}
    {tab === "files" && <BotFiles key={bot.id} {...{bot,invoke}}/>}
  </div>;
}
