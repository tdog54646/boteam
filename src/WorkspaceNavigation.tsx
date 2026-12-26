import type { AccountRailProps, ChatAction, NavigationHistory, RendererState, SelectPage } from "./model.ts";
import type { PluginNavigation } from "../shared/contracts/plugins.mts";
import { PluginIcon } from "./plugins/NavigationIcon.tsx";
import React, { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { Blocks, CalendarCheck, ChevronLeft, ChevronRight, House, MessageSquare, MessagesSquare, PanelLeftClose, Search, Settings, UsersRound } from "lucide-react";
import { Button, IconButton } from "./ui";
import { NavigationHint } from "./NavigationHint.tsx";
import { UserMenu } from "./UserMenu";
import { useLanguage, usePreferences } from "./preferences";
import "./workspace-navigation.css";

const selectedShapes: Record<string, React.ReactElement> = {
  home: <path d="M2.5 10.4c0-.9.4-1.7 1.1-2.3l6.5-5.4a3 3 0 0 1 3.8 0l6.5 5.4c.7.6 1.1 1.4 1.1 2.3v8.5a2.6 2.6 0 0 1-2.6 2.6h-3.5a.9.9 0 0 1-.9-.9v-3.5a2.5 2.5 0 0 0-5 0v3.5a.9.9 0 0 1-.9.9H5.1a2.6 2.6 0 0 1-2.6-2.6z"/>,
  // Lucide's Blocks joins three tiles in one path. Keep the gaps when filled.
  plugins: <>
    <rect x="1.2" y="4.8" width="8.4" height="8.4" rx="1.8"/>
    <rect x="14.4" y="1.2" width="8.4" height="8.4" rx="1.8"/>
    <rect x="1.2" y="14.4" width="8.4" height="8.4" rx="1.8"/>
    <rect x="10.8" y="14.4" width="8.4" height="8.4" rx="1.8"/>
  </>,
};

export function WorkspaceNavigation({ section, select, disabled, settingsPage, providerAccounts, accounts, quotas, accountTokenUsage, invoke, plugins, openPlugin, panelKey }: AccountRailProps & {
  section:string; select:SelectPage; disabled:boolean; settingsPage:string;
  panelKey?:string; plugins:PluginNavigation[]; openPlugin:(item:PluginNavigation)=>void;
}) {
  const t = useLanguage();
  const [hintAnchor, setHintAnchor] = useState<HTMLButtonElement | null>(null);
  useEffect(() => {
    if (!hintAnchor) return;
    const dismiss = () => setHintAnchor(null);
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") dismiss(); };
    document.addEventListener("keydown", escape);
    window.addEventListener("blur", dismiss);
    window.addEventListener("resize", dismiss);
    return () => {
      document.removeEventListener("keydown", escape);
      window.removeEventListener("blur", dismiss);
      window.removeEventListener("resize", dismiss);
    };
  }, [hintAnchor]);
  useEffect(() => {
    // A different window can unpin the hovered button without a pointerout.
    if (hintAnchor && (!hintAnchor.isConnected || hintAnchor.disabled)) setHintAnchor(null);
  }, [hintAnchor, plugins, disabled]);
  function showHint(event: React.PointerEvent | React.FocusEvent) {
    if (!(event.target instanceof Element)) return;
    const button = event.target.closest<HTMLButtonElement>(".workspace-destination");
    if (!button || !event.currentTarget.contains(button) || button.disabled ||
        button.getAttribute("aria-expanded") === "true" ||
        (event.relatedTarget instanceof Node && button.contains(event.relatedTarget))) return;
    if (("pointerType" in event && event.pointerType === "touch") || (event.type === "focus" && !button.matches(":focus-visible"))) return;
    setHintAnchor(button);
  }
  function leaveHint(event: React.PointerEvent | React.FocusEvent) {
    if (!(event.target instanceof Element)) return;
    const button = event.target.closest<HTMLButtonElement>(".workspace-destination");
    if (button && !(event.relatedTarget instanceof Node && button.contains(event.relatedTarget)))
      setHintAnchor(current => current === button ? null : current);
  }
  function link(id: string, label: string, Icon: typeof House, destination = id) {
    const active = section === id;
    const shape = active && selectedShapes[id];
    return <button type="button" className="workspace-destination" aria-label={label}
      disabled={disabled} aria-current={active ? "page" : undefined} onClick={() => select(destination)}>
      {shape ? <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
        {shape}
      </svg> : <Icon size={20} strokeWidth={1.8} aria-hidden="true" />}
    </button>;
  }
  return <nav className="workspace-navigation" aria-label={t("主导航", "Main navigation")}
    onPointerOver={showHint} onPointerOut={leaveHint} onFocus={showHint} onBlur={leaveHint}
    onClickCapture={() => setHintAnchor(null)}>
    {link("home", t("首页", "Home"), House)}
    {link("plugins", t("插件", "Plugins"), Blocks)}
    {link("schedules", t("定时任务", "Schedules"), CalendarCheck)}
    {link("channels", t("频道", "Channels"), MessagesSquare)}
    {!!plugins.length && <div className="workspace-pinned" onScroll={()=>setHintAnchor(null)}>
      {plugins.map(item=>{
        const name=typeof item.name==="string"?item.name:t(item.name.zh,item.name.en);
        const active=section==="plugin:"+item.launch.id;
        return <button type="button" key={item.launch.id} className="workspace-destination"
          data-plugin-id={item.launch.id} aria-label={name} disabled={disabled}
          aria-current={active?"page":undefined} onClick={()=>openPlugin(item)}>
          <PluginIcon icon={item.icon} active={active}/>
        </button>;
      })}
    </div>}
    <UserMenu providerAccounts={providerAccounts} manageAccounts={disabled ? undefined : () => select("provider-accounts")}
      accounts={disabled ? [] : accounts} quotas={quotas} accountTokenUsage={accountTokenUsage} invoke={invoke}
      settingsButton={link("settings", t("设置", "Settings"), Settings, settingsPage)}/>
    {hintAnchor && !hintAnchor.disabled && createPortal(
      <NavigationHint anchor={hintAnchor} panelKey={panelKey} invoke={invoke}/>, hintAnchor)}
  </nav>;
}

export function HistoryButtons({ history, disabled }: {history: NavigationHistory, disabled: boolean}) {
  const t = useLanguage();
  return <>
    <IconButton label={t("后退", "Back")} icon={ChevronLeft} disabled={!history.back || disabled} onClick={() => history.move(-1)}/>
    <IconButton label={t("前进", "Forward")} icon={ChevronRight} disabled={!history.forward || disabled} onClick={() => history.move(1)}/>
  </>;
}

export function SidebarTitlebar({ collapse, history, disabled }: {collapse: () => void, history: NavigationHistory, disabled: boolean}) {
  const t = useLanguage();
  return <div className="sidebar-titlebar">
    <IconButton label={t("收起侧栏", "Collapse sidebar")} icon={PanelLeftClose} onClick={collapse}/>
    <HistoryButtons history={history} disabled={disabled}/>
  </div>;
}

export function ArchivedChats({ state, select, action }: {state: RendererState, select: SelectPage, action: ChatAction}) {
  const { t, language } = usePreferences();
  const [query, setQuery] = useState("");
  const archived = state.chats.filter(chat => chat.archived);
  const summaries = new Map(state.projects.map(project => [project.id, project.name]));
  const bots = new Map(state.bots.map(bot => [bot.id, bot.name]));
  const dateFormat = new Intl.DateTimeFormat(language, { dateStyle: "medium", timeStyle: "short" });
  const term = query.trim().toLocaleLowerCase();
  const rows = archived.map(chat => {
    const detail = [summaries.get(chat.projectId || ""), ...chat.members.map(id => bots.get(id))].filter(Boolean).join(" · ");
    return { chat, detail };
  }).filter(({chat, detail}) => (chat.name + " " + detail).toLocaleLowerCase().includes(term));
  return <div className="page-scroll"><article className="settings-page archive-page">
    <header className="settings-heading">
      <h1>{t("已归档会话", "Archived chats")}</h1>
      <p>{t("在这里查看已归档的聊天，或将它们恢复到首页。", "View archived chats or restore them to Home.")}</p>
    </header>
    {archived.length > 0 && <label className="account-search">
      <Search size={15}/><input type="search" aria-label={t("搜索已归档会话", "Search archived chats")}
        placeholder={t("搜索会话、项目或 Bot", "Search chats, projects, or bots")} value={query} onChange={e => setQuery(e.target.value)}/>
    </label>}
    <div className="settings-group">
      {rows.map(({chat, detail}) => {
        const Icon = chat.kind === "group" ? UsersRound : MessageSquare;
        const updated = chat.updatedAt ? new Date(chat.updatedAt) : null;
        const timestamp = updated && Number.isFinite(updated.getTime()) ? dateFormat.format(updated) : "";
        return <div className="settings-row archived-chat-row" key={chat.id} data-chat-id={chat.id}>
          <Icon size={17} aria-hidden="true"/>
          <div className="row-copy">
            <button type="button" className="archived-chat-title" title={chat.name} onClick={() => select(chat.id)}>{chat.name}</button>
            <small className="archived-chat-detail" title={[timestamp, detail].filter(Boolean).join(" · ")}>
              {timestamp && <time dateTime={chat.updatedAt}>{timestamp}</time>}{timestamp && detail && " · "}{detail}
            </small>
          </div>
          <div className="archived-chat-actions">
            <Button aria-label={t("取消归档聊天", "Restore chat")} onClick={() => action("archive", chat)}>{t("取消归档", "Unarchive")}</Button>
            <Button className="archived-delete" aria-label={t("永久删除聊天", "Delete chat permanently")}
              onClick={() => action("delete", chat)}>{t("删除", "Delete")}</Button>
          </div>
        </div>;
      })}
      {!rows.length && <p className="settings-empty">{archived.length ? t("没有匹配的会话", "No matching chats") : t("暂无已归档会话", "No archived chats")}</p>}
    </div>
  </article></div>;
}
