import React, { useRef, useState } from "react";
import { Bell, BellMinus, BellOff, BellRing, ChevronDown, Copy, Pause, Pencil, Play, Settings, Trash2 } from "lucide-react";
import { BotAvatar } from "./BotAvatar";
import { ActionMenu } from "./ActionMenu";
import { useLanguage } from "./preferences";
import { IconButton, errorText } from "./ui";

export function SidebarBotHeading({ bot, current, tree, unread, menuAnchor, showMenu, dismiss, openHome, openSettings, remove, invoke, refresh, report }) {
  const t = useLanguage();
  const [name, setName] = useState(null);
  const saving = useRef(false);
  const row = useRef(null);
  const muted = bot.notifications?.muted;
  function context(event, keyboard = false) {
    if (name !== null) return;
    event.preventDefault();
    const anchor = row.current;
    const rect = anchor.getBoundingClientRect();
    showMenu({ anchor, x: keyboard ? rect.left + 8 : event.clientX, y: keyboard ? rect.bottom : event.clientY });
  }
  async function act({ id }) {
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
  async function rename(event) {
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
  return <div className="sidebar-bot-heading" onContextMenu={context} onKeyDown={e => {
    if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) context(e, true);
  }}>
    {name === null ? <button ref={row} type="button" className="rail-row" aria-current={current ? "page" : undefined}
      title={t("打开主聊天", "Open home chat")} onClick={() => openHome(bot.id)}>
      <BotAvatar bot={bot} size={22}/><span>{bot.name}</span>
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
    <IconButton icon={ChevronDown} aria-expanded={tree.expanded} label={t("展开或收起", "Toggle") + " " + bot.name} onClick={tree.toggle}/>
    {menuAnchor && <ActionMenu variant="bot" label={bot.name + t(" 的操作", " actions")} groups={actions}
      anchor={menuAnchor} onClose={dismiss} onAction={act}/>}
  </div>;
}
