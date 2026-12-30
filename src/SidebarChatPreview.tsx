import { Folder, Laptop } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { FocusEvent, PointerEvent } from "react";
import { createPortal } from "react-dom";
import { plainText } from "../shared/message-search.mts";
import type { Chat, Invoke, Timer, Translate } from "./model.ts";
import { useLanguage } from "./preferences.tsx";
import { usePanel } from "./workspace/useQuery.ts";

type RowEvent = PointerEvent | FocusEvent;

function previewRow(event: RowEvent) {
  const row = event.target instanceof Element && event.target.closest<HTMLElement>("[data-chat-id], [data-preview-bot], [data-preview-home]");
  if (!row || !event.currentTarget.contains(row)) return null;
  if (event.type !== "focus" && event.relatedTarget instanceof Node && row.contains(event.relatedTarget)) return null;
  return row;
}

// One timer for the whole rail. Moving between the title and either quick
// action stays in the same row, even when the title is scrolling.
export function useChatPreview(page: string, blocked: boolean) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const timer = useRef<Timer | undefined>(undefined);
  function dismiss() {
    clearTimeout(timer.current);
    setAnchor(null);
  }
  function enter(event: RowEvent) {
    if (blocked || !(event.target instanceof Element)) return;
    if ("pointerType" in event ? event.pointerType === "touch" || event.buttons : !event.target.matches(":focus-visible")) return;
    const row = previewRow(event);
    if (!row || row === anchor) return;
    dismiss();
    timer.current = setTimeout(() => {
      if (row.isConnected) setAnchor(row);
    }, 350);
  }
  function leave(event: RowEvent) {
    if (previewRow(event)) dismiss();
  }
  useEffect(() => {
    dismiss();
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") dismiss(); };
    window.addEventListener("blur", dismiss);
    window.addEventListener("resize", dismiss);
    document.addEventListener("pointerdown", dismiss, true);
    document.addEventListener("keydown", escape, true);
    return () => {
      clearTimeout(timer.current);
      window.removeEventListener("blur", dismiss);
      window.removeEventListener("resize", dismiss);
      document.removeEventListener("pointerdown", dismiss, true);
      document.removeEventListener("keydown", escape, true);
    };
  }, [blocked, page]);
  useLayoutEffect(() => {
    if (anchor && !anchor.isConnected) dismiss();
  });
  return {
    anchor: blocked ? null : anchor,
    events: { onPointerOver: enter, onPointerOut: leave, onFocus: enter, onBlur: leave, onScroll: dismiss, onClickCapture: dismiss },
  };
}

function relativeTime(when: string, t: Translate) {
  const minutes = Math.floor((Date.now() - Date.parse(when)) / 60_000);
  if (!Number.isFinite(minutes)) return "";
  const units = [[525600, "年", "year"], [43200, "个月", "month"], [10080, "周", "week"],
    [1440, "天", "day"], [60, "小时", "hour"], [1, "分钟", "minute"]] as const;
  for (const [size, zh, en] of units) {
    if (minutes < size) continue;
    const n = Math.floor(minutes / size);
    return t(`${n} ${zh}前`, `${n} ${en}${n === 1 ? "" : "s"} ago`);
  }
  return t("刚刚", "Just now");
}

interface PreviewProps {
  anchor: HTMLElement;
  chat?: Chat;
  title: string;
  summary?: string;
  project?: string;
  invoke: Invoke;
  revision: number;
}

export function SidebarChatPreview({ anchor, chat, title, summary, project, invoke, revision }: PreviewProps) {
  const t = useLanguage();
  const id = useId();
  const card = useRef<HTMLDivElement>(null);
  const result = usePanel(invoke, chat && summary === undefined ? { kind: "chatPreview", chatId: chat.id } : null, revision);
  const text = plainText(summary ?? result.data?.text ?? "").trim();
  const time = chat && relativeTime(chat.updatedAt, t);

  useLayoutEffect(() => {
    const node = card.current;
    if (!node) return;
    const button = anchor.matches("button") ? anchor : anchor.querySelector("button");
    button?.setAttribute("aria-describedby", id);
    const heading = node.querySelector("strong")!;
    const place = () => {
      const row = anchor.getBoundingClientRect();
      const y = row.top + row.height / 2 - heading.offsetTop - heading.offsetHeight / 2;
      node.style.left = Math.max(6, Math.min(row.right + 3, innerWidth - node.offsetWidth - 6)) + "px";
      node.style.top = Math.max(6, Math.min(y, innerHeight - node.offsetHeight - 6)) + "px";
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(node);
    observer.observe(anchor);
    return () => {
      observer.disconnect();
      button?.removeAttribute("aria-describedby");
    };
  }, [anchor, id, result.loading]);

  if (result.loading) return null;
  return createPortal(<div ref={card} id={id} role="tooltip" className="chat-preview-card">
    <header><strong>{title}</strong>{time && <time dateTime={chat?.updatedAt}>{time}</time>}</header>
    <p>{text || (result.error ? t("暂时无法预览", "Preview unavailable") : t("暂无消息", "No messages yet"))}</p>
    <footer>
      {project && <div><Folder aria-hidden="true"/><span>{project}</span></div>}
      <div><Laptop aria-hidden="true"/>{t("本地", "Local")}</div>
    </footer>
  </div>, document.body);
}
