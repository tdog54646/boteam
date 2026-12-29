import React, { useId, useRef } from "react";
import { Files, House, MessagesSquare, PanelRightClose, PanelsTopLeft, Plug } from "lucide-react";
import { BotSettings, type BotSettingsProps } from "./BotSettings";
import BotWorkbenchTabs, { type TabNavigation } from "./BotWorkbenchTabs";
import { useLanguage } from "./preferences";
import { IconButton } from "./ui";
import "./bot-workbench.css";


interface WorkbenchProps extends TabNavigation {
  settingsProps: Omit<BotSettingsProps, "onBack">;
  profileRequest?: number;
  onClose: () => void;
  onOpenWorkspace: () => void;
}

const tabs: [string, import("lucide-react").LucideIcon, string, string][] = [
  ["home", House, "主页", "Home"],
  ["connectors", Plug, "连接器", "Connectors"],
  ["chats", MessagesSquare, "聊天", "Chats"],
  ["files", Files, "文件", "Files"],
];

export function BotWorkbench({ bot, tab, section, profileRequest, settingsProps, onTab, onClose, onOpenWorkspace,
  onOpenHome, onOpenChat, onOpenItemResource, onNewChat, onConfigureChannel, onOpenAgent, activityLinks }: WorkbenchProps) {
  const t = useLanguage();
  const id = useId();
  const buttons = useRef<(HTMLButtonElement | null)[]>([]);
  const active = tab === "settings" ? "home" : tab;
  const onSettings = (section?: string) => onTab("settings", section);
  function moveTab(event: React.KeyboardEvent<HTMLButtonElement>, index: number) {
    const shortcuts: Record<string, number> = { Home:0, End:tabs.length - 1, ArrowLeft:(index + tabs.length - 1) % tabs.length,
      ArrowRight:(index + 1) % tabs.length };
    const next = shortcuts[event.key];
    if (next === undefined) return;
    const target = tabs[next];
    if (!target) return;
    event.preventDefault();
    onTab(target[0]);
    buttons.current[next]?.focus();
  }
  return <aside className="workspace-panel bot-workbench" aria-label={bot.name + t(" 的 Bot 面板", " bot panel")}>
    <header className="bot-workbench-bar">
      <div role="tablist" aria-label={t("Bot 工作区", "Bot workspace")}>
        {tabs.map(([key, Icon, zh, en], index) =>
          <button type="button" role="tab" key={key} ref={el => { buttons.current[index] = el; }}
            id={id + key} aria-controls={id + "-content"} aria-selected={active === key}
            tabIndex={active === key ? 0 : -1} onClick={() => onTab(key)} onKeyDown={event => moveTab(event, index)}>
            <Icon size={15} aria-hidden="true"/><span>{t(zh,en)}</span>
          </button>)}
      </div>
      <IconButton icon={PanelsTopLeft} label={t("打开工作区工具", "Open workspace tools")} onClick={onOpenWorkspace}/>
      <IconButton icon={PanelRightClose} label={t("关闭 Bot 面板", "Close bot panel")} onClick={onClose}/>
    </header>
    <div className="bot-workbench-content" id={id + "-content"} aria-labelledby={id + active} role="tabpanel">
      {tab === "settings" ? <BotSettings key={(section || "main") + (profileRequest || "")} {...settingsProps} embedded
        onOpenProfileFile={filename => onTab("files", filename)} initialSection={section}
        onBack={() => onTab("home")}/> :
        <BotWorkbenchTabs activityLinks={activityLinks} tab={tab} section={section} bot={bot} snapshot={settingsProps.state} invoke={settingsProps.invoke}
          onTab={onTab} onSettings={onSettings} onRefresh={settingsProps.refresh}
          onOpenHome={onOpenHome} onOpenChat={onOpenChat} onOpenItemResource={onOpenItemResource} onNewChat={onNewChat} onConfigureChannel={onConfigureChannel}
          onOpenAgent={onOpenAgent} onOpenSchedule={id => settingsProps.select("schedule:" + id)}/>}
    </div>
  </aside>;
}
