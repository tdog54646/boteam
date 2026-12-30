import type { Bot, Chat, ChatAction, ContextTrigger, SelectPage, ShowChatMenu } from "./model.ts";
import { useLanguage } from "./preferences";
import React, { useLayoutEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { Archive, ArchiveRestore, Check, ChevronRight, MessageCircle, MessageSquare } from "lucide-react";
import { IconButton } from "./ui";
import { BotAvatar } from "./BotAvatar";
import { BotWorkingIndicator } from "./BotWorkingIndicator";
import { ChatRowTitle } from "./ChatRowTitle";

export interface ChatRowProps {
  selected: string;
  runningIds: Set<string>;
  select: SelectPage;
  prepareConversation: () => void;
  onChatMenu: ShowChatMenu;
  onChatAction: ChatAction;
  onPin: (chat: Chat, button: HTMLButtonElement) => void;
  menuChatId?: string | null;
}
export interface SidebarAnchor {
  anchor: HTMLElement;
  trigger?: HTMLElement;
  keyboard?: boolean;
}

export function shortDate(when: string | number, language = "zh-CN") {
  const date = new Date(when);
  if (!Number.isFinite(date.getTime())) return "";
  return date.toDateString() === new Date().toDateString()
    ? date.toLocaleTimeString(language, { hour: "2-digit", minute: "2-digit", hour12: false })
    : date.toLocaleDateString(language, { month: "numeric", day: "numeric" });
}

export function RailTaskState({ status, decorative = false }: {status?: string, decorative?: boolean}) {
  const tr = useLanguage();
  if (!["running","approval","queued"].includes(status || "")) return null;
  const label = status === "running" ? tr("正在回复", "Replying")
    : status === "approval" ? tr("等待处理", "Needs attention") : tr("排队中", "Queued");
  if (status === "running") return <BotWorkingIndicator label={decorative ? undefined : label}/>;
  return <i className={`rail-task-dot rail-task-${status}`}
    role={decorative ? undefined : "img"} aria-hidden={decorative || undefined} aria-label={decorative ? undefined : label}/>;
}

export function PinIcon({ size }: {size: number}) {
  return <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor"
    strokeWidth="1" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M2.7 13.3 6 10m-1.9-1.9a.85.85 0 0 1 .35-1.41l2.33-.64c.45-.12.84-.38 1.12-.74l1.66-2.2a1.43 1.43 0 0 1 2.15-.15l1.33 1.33a1.43 1.43 0 0 1-.15 2.15l-2.2 1.66c-.36.28-.62.67-.74 1.12l-.64 2.33a.85.85 0 0 1-1.41.35Z"/>
  </svg>;
}

// Pinning moves the row between sections, so animate the replacement only
// after the workspace has confirmed the new state.
export function useChatPin(chats: Chat[], act: ChatAction) {
  const origin = useRef<{chat: Chat, rail: HTMLElement, top: number, keyboard: boolean} | null>(null);
  useLayoutEffect(() => {
    const start = origin.current;
    if (!start) return;
    origin.current = null;
    const updated = chats.find(c => c.id === start.chat.id);
    if (!updated || updated.pinned === start.chat.pinned) return;
    const row = start.rail.querySelector<HTMLElement>(`[data-chat-id="${CSS.escape(updated.id)}"]`);
    if (!row) return;
    if (start.keyboard) row.querySelector<HTMLButtonElement>(".thread-row")?.focus({ preventScroll: true });
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const dy = start.top - row.getBoundingClientRect().top;
    row.animate([
      { transform: `translateY(${Math.max(-32, Math.min(dy, 32))}px)`, opacity: .25 },
      { transform: "translateY(0)", opacity: 1 },
    ], { duration: 200, easing: "cubic-bezier(.2,.8,.2,1)" });
  }, [chats]);
  return (chat: Chat, button: HTMLButtonElement) => {
    const rail = button.closest<HTMLElement>(".rail-history");
    const row = button.closest(".chat-row-wrap");
    if (rail && row) origin.current = { chat, rail, top: row.getBoundingClientRect().top, keyboard: button.matches(":focus-visible") };
    act("pin", chat);
  };
}

export function ChatRows({ chats, bots, botChatStatus, selected, runningIds, select, prepareConversation, onChatMenu, onChatAction, onPin, menuChatId }: ChatRowProps & {chats: Chat[], bots?: Bot[], botChatStatus?: Map<string, string>}) {
  const tr = useLanguage();
  return chats.map(chat => {
    const status = botChatStatus?.get(chat.id);
    function context(event: ContextTrigger, keyboard: boolean) {
      event.preventDefault();
      const anchor = event.currentTarget.querySelector<HTMLElement>(".thread-row")!;
      const rect = anchor.getBoundingClientRect();
      anchor.focus({ preventScroll: true });
      onChatMenu(chat, { anchor, x: keyboard || !("clientX" in event) ? rect.left + 12 : event.clientX, y: keyboard || !("clientY" in event) ? rect.bottom : event.clientY }, "context");
    }
    return <div key={chat.id} data-chat-id={chat.id}
      className={`chat-row-wrap ${chat.unread ? "chat-unread" : ""} ${chat.id === menuChatId ? "context-active" : ""}`}
      onContextMenu={e => context(e, false)} onKeyDown={e => {
        if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) context(e, true);
      }}>
      <button className="rail-row thread-row" aria-current={selected === chat.id ? "page" : undefined}
        title={chat.name} onPointerEnter={prepareConversation} onFocus={prepareConversation} onClick={() => select(chat.id)}>
        {/* Stop the native title tooltip from covering the rich preview. */}
        <span className="chat-row-content" title="">
          {botChatStatus && <span className="rail-chat-origin">
            {bots && chat.kind === "group" ? <span className="bot-group-faces" aria-hidden="true">{chat.members.slice(0, 2).map(id =>
              <BotAvatar key={id} bot={bots.find(b => b.id === id) || {id}} size={16}/>)}</span>
              : chat.pinned ? <MessageCircle size={16} strokeWidth={1.65} aria-hidden="true"/> : <MessageSquare size={14} aria-hidden="true"/>}
            <RailTaskState status={status}/>
          </span>}
          <ChatRowTitle>{chat.name}</ChatRowTitle>
          {chat.unread && <i className="chat-unread-dot" aria-label={tr("未读", "Unread")} role="img" />}
          {!botChatStatus && runningIds.has(chat.id) && <i className="running-dot" role="img" aria-label={tr("正在运行", "Running")} />}
        </span>
      </button>
      <div className="chat-row-quick">
        {!chat.archived && <IconButton className="chat-pin" icon={PinIcon} aria-pressed={chat.pinned}
          label={chat.pinned ? tr("取消置顶聊天", "Unpin chat") : tr("置顶聊天", "Pin chat")} onClick={e => onPin(chat, e.currentTarget)} />}
        <IconButton icon={chat.archived ? ArchiveRestore : Archive}
          label={chat.archived ? tr("取消归档聊天", "Unarchive chat") : tr("归档聊天", "Archive chat")} onClick={() => onChatAction("archive", chat)} />
      </div>
    </div>;
  });
}

export function SidebarSection({ title, expanded, toggle, actions, children }: React.PropsWithChildren<{title: string, expanded: boolean, toggle: () => void, actions?: React.ReactNode}>) {
  return <section className="rail-section" aria-label={title}>
    <div className="rail-section-heading">
      <button aria-expanded={expanded} onClick={toggle}><span>{title}</span><ChevronRight size={12} className={expanded ? "turned" : ""}/></button>
      <div className="section-tools">{actions}</div>
    </div>
    {expanded && children}
  </section>;
}

export function MenuItem({ icon, children, checked, radio = false, label, detail, onClick }: React.PropsWithChildren<{icon?: React.ReactNode, checked?: boolean, radio?: boolean, label?: string, detail?: string, onClick: () => void}>) {
  return <button type="button" role={radio ? "menuitemradio" : checked === undefined ? "menuitem" : "menuitemcheckbox"}
    aria-label={label} aria-description={detail} title={detail} aria-checked={checked} onClick={onClick}>
    {icon}<span className="sidebar-menu-label">{children}{detail && <small className="sidebar-bot-detail">{detail}</small>}</span>
    {checked && <Check size={14}/>}</button>;
}

export function SidebarPopup({ popup, close, title, card = false, onEnter, onLeave, children }: React.PropsWithChildren<{popup: SidebarAnchor, close: () => void, title: string, card?: boolean, onEnter?: () => void, onLeave?: () => void}>) {
  const ref = useRef<HTMLDivElement>(null);
  const closeRef = useRef(close);
  closeRef.current = close;
  useLayoutEffect(() => {
    const node = ref.current!;
    const { anchor } = popup;
    function position() {
      if (!anchor.isConnected) { closeRef.current(); return; }
      const rect = anchor.getBoundingClientRect();
      const width = node.offsetWidth, height = node.offsetHeight;
      const x = card && rect.right + width + 9 <= window.innerWidth ? rect.right + 6 : rect.left;
      const y = card ? rect.top : rect.bottom + 4 + height < window.innerHeight ? rect.bottom + 4 : rect.top - height - 4;
      node.style.left = Math.max(5, Math.min(x, window.innerWidth - width - 5)) + "px";
      node.style.top = Math.max(5, Math.min(y, window.innerHeight - height - 5)) + "px";
    }
    position();
    const observer = new ResizeObserver(position);
    observer.observe(node);
    const outside = (e: PointerEvent) => {
      if (e.target instanceof Node && !node.contains(e.target) && !anchor.contains(e.target)) closeRef.current();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault(); e.stopPropagation(); closeRef.current();
        if (popup.keyboard || node.contains(document.activeElement)) (popup.trigger || anchor).focus({ preventScroll: true });
      }
    };
    window.addEventListener("resize", position);
    window.addEventListener("scroll", position, true);
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("keydown", key, true);
    if (popup.keyboard) (node.querySelector<HTMLElement>('[role="menuitemradio"][aria-checked="true"]') || node.querySelector<HTMLElement>("button:enabled"))?.focus();
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", position);
      window.removeEventListener("scroll", position, true);
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("keydown", key, true);
    };
  }, [popup, card]);
  return createPortal(<div ref={ref} className={card ? "project-detail-card" : "sidebar-options-menu"} role={card ? "dialog" : "menu"}
    aria-label={title} onPointerEnter={onEnter} onPointerLeave={onLeave} onKeyDown={e => {
      if (e.key === "Tab" && !card) {
        (popup.trigger || popup.anchor).focus({ preventScroll: true });
        close(); return;
      }
      if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
      const buttons = [...ref.current!.querySelectorAll<HTMLButtonElement>("button:enabled")];
      if (!buttons.length) return;
      e.preventDefault();
      const index = buttons.findIndex(button => button === document.activeElement);
      const next = e.key === "Home" ? 0 : e.key === "End" ? buttons.length - 1
        : (index + (e.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length;
      buttons[next]?.focus();
    }}>{children}</div>, document.body);
}
