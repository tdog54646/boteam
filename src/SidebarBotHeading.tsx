import type { Bot, ContextTrigger, Invoke, MenuAnchor, OpenBotHome, OpenChat, PickId, Refresh, ShowError } from "./model.ts";
import { usageLimitWords } from "./usageLimitWords";
import React, { useRef, useState } from "react";
import { Bell, BellMinus, BellOff, BellRing, Copy, Lightbulb, Pause, Pencil, Play, Settings, SquarePen, Trash2 } from "lucide-react";
import { BotAvatar } from "./BotAvatar";
import { RailTaskState } from "./SidebarParts";
import { ActionMenu } from "./ActionMenu";
import { useLanguage } from "./preferences";
import { IconButton, errorText } from "./ui";

import type { BotLimit } from "./sidebarBotActivity.ts";

interface HeadingProps {
  bot: Bot;
  current: boolean;
  expanded: boolean;
  atHome: boolean;
  onActivate: () => void;
  onNewChat: () => void;
  unread: boolean;
  status?: string;
  preview?: string;
  limit?: BotLimit;
  openLimit: OpenChat;
  menuAnchor: MenuAnchor | null;
  showMenu: (anchor: MenuAnchor) => void;
  dismiss: () => void;
  openHome: OpenBotHome;
  openSettings: PickId;
  remove: PickId;
  invoke: Invoke;
  refresh: Refresh;
  report: ShowError;
}

export function SidebarBotHeading({ bot, current, expanded, atHome, onActivate, onNewChat, unread, status, preview, limit, openLimit, menuAnchor, showMenu, dismiss, openHome, openSettings, remove, invoke, refresh, report }: HeadingProps) {
  const t = useLanguage();
  const [name, setName] = useState<string | null>(null);
  const saving = useRef(false);
  const row = useRef<HTMLButtonElement>(null);
  const muted = bot.notifications?.muted;
  const unseen = bot.suggestions?.filter(item => !item.seen).length || 0;
  const detail = status === "running" ? t("正在回复", "Replying")
    : status === "approval" ? t("等待批准", "Awaiting approval")
    : status === "queued" ? t("排队中", "Queued") : "";
  function context(event: ContextTrigger, keyboard = false) {
    if (name !== null) return;
    event.preventDefault();
    const anchor = row.current!;
    const rect = anchor.getBoundingClientRect();
    showMenu({ anchor, x: keyboard || !("clientX" in event) ? rect.left + 8 : event.clientX, y: keyboard || !("clientY" in event) ? rect.bottom : event.clientY });
  }
  async function act({ id }: {id: string}) {
    try {
      if (id === "rename") { setName(bot.name); return; }
      if (id === "settings") { openSettings(bot.id); return; }
      if (id === "remove") { remove(bot.id); return; }
      if (id === "copy") { await invoke("copyBotPath", { id: bot.id }); return; }
      if (id === "unread") await invoke("botSetUnread", { id: bot.id, unread: !unread });
      else await invoke("botConfigure", { id: bot.id, ...(id === "pause" ? { paused: !bot.paused } : { notifications: { muted: !muted } }) });
      await refresh();
    } catch (error) { report(errorText(error)); }
  }
  async function rename(event: React.FormEvent) {
    event.preventDefault();
    if (saving.current || !name?.trim()) return;
    saving.current = true;
    try {
      if (name.trim() !== bot.name) {
        await invoke("editBot", { id: bot.id, name: name.trim() });
        await refresh();
      }
      setName(null);
      requestAnimationFrame(() => row.current?.focus());
    } catch (error) { report(errorText(error)); }
    finally { saving.current = false; }
  }
  const actions = [
    [{ id: "rename", text: t("重命名", "Rename"), icon: Pencil },
      { id: "settings", text: t("Bot 设置…", "Bot settings…"), icon: Settings },
      { id: "pause", text: bot.paused ? t("恢复 Bot", "Resume bot") : t("暂停 Bot", "Pause bot"), icon: bot.paused ? Play : Pause }],
    [{ id: "copy", text: t("复制路径", "Copy path"), icon: Copy },
      { id: "unread", text: unread ? t("标记为已读", "Mark as read") : t("标记为未读", "Mark as unread"), icon: unread ? BellOff : Bell },
      { id: "mute", text: muted ? t("取消静音", "Unmute notifications") : t("静音通知", "Mute notifications"), icon: muted ? BellRing : BellMinus }],
    [{ id: "remove", text: t("删除 Bot", "Delete bot"), icon: Trash2, danger: true }],
  ];
  const headingAction = atHome && expanded ? t("收起聊天", "Collapse chats") : t("打开主聊天并展开列表", "Open home chat and show chats");
  return <div className="sidebar-bot-heading" data-current={current || undefined} onContextMenu={context} onKeyDown={e => {
    if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) context(e, true);
  }}>
    {name === null ? <button ref={row} type="button" className="rail-row" aria-current={current ? "page" : undefined}
      aria-expanded={expanded} aria-controls={expanded ? "bot-chats-" + bot.id : undefined}
      title={[headingAction, detail || preview].filter(Boolean).join(" · ")} onClick={onActivate}>
      <BotAvatar bot={bot} size={22}/>
      <span className="rail-bot-name">{bot.name}</span>
      {detail && <small>{detail}</small>}
      <RailTaskState status={status} decorative/>
      {bot.paused && <small>{t("已暂停", "Paused")}</small>}
      {muted && <BellMinus className="bot-muted-icon" aria-label={t("通知已静音", "Notifications muted")} size={13}/>}
      {unread && <i className="chat-unread-dot" role="img" aria-label={t("未读", "Unread")}/>}
    </button> : <form className="rail-row sidebar-bot-rename" onSubmit={rename}>
      <BotAvatar bot={bot} size={22}/>
      <input autoFocus required maxLength={120} aria-label={t("Bot 名称", "Bot name")} value={name}
        onFocus={e => e.target.select()} onChange={e => setName(e.target.value)}
        onBlur={() => { if (!saving.current) setName(null); }}
        onKeyDown={e => { if (e.key === "Escape") { e.preventDefault(); setName(null); requestAnimationFrame(() => row.current?.focus()); } }}/>
    </form>}
    {limit && !status && !bot.paused && name===null && <button type="button" className="rail-limit-action"
      title={usageLimitWords(limit,t)} onClick={() => openLimit(limit.chatId,limit.taskId)}>
      {usageLimitWords(limit,t)}</button>}
    {unseen > 0 && name === null && <button type="button" className="sidebar-bot-suggestions"
      title={t(`${unseen} 条新建议`,`${unseen} new suggestions`)} aria-label={t(`查看 ${unseen} 条新建议`,`Show ${unseen} new suggestions`)}
      onClick={() => openHome(bot.id,"home","suggestions")}><Lightbulb size={13}/>{unseen}</button>}
    {name === null && <IconButton icon={SquarePen} className="sidebar-bot-new-chat"
      label={t(`在 ${bot.name} 中新建聊天`, `New chat with ${bot.name}`)} disabled={bot.paused} onClick={onNewChat}/>}
    {menuAnchor && <ActionMenu variant="bot" label={bot.name + t(" 的操作", " actions")} groups={actions}
      anchor={menuAnchor} onClose={dismiss} onAction={act}/>}
  </div>;
}
