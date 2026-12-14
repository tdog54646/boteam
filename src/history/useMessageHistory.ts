import { useCallback, useLayoutEffect, useRef, useState } from "react";
import type { RefObject } from "react";
import type { HistoryPages, HistoryRange } from "./pages.ts";

export type ChatFocus = { chatId: string } & ({ taskId: string } | { messageId: string } | { find: true });
export type RevealMessage = (id: string, ready: (message: HTMLElement) => void) => void;

function visibleAnchor(log: HTMLElement) {
  const top = log.getBoundingClientRect().top;
  for (const group of log.querySelectorAll<HTMLElement>(".message-group:not([hidden])")) {
    if (group.getBoundingClientRect().bottom <= top) continue;
    for (const node of group.querySelectorAll<HTMLElement>(":scope > article")) {
      const rect = node.getBoundingClientRect();
      if (rect.bottom > top) return { node, y: rect.top };
    }
  }
  return undefined;
}

function ownsSelection(scroller: HTMLElement) {
  const selection = document.getSelection();
  return !!selection && !selection.isCollapsed &&
    (scroller.contains(selection.anchorNode) || scroller.contains(selection.focusNode));
}

// Conversation is keyed by chat ID. Never keep range state across conversations.
export function useMessageHistory(book: HistoryPages, scroll: RefObject<HTMLDivElement | null>, pinned: boolean) {
  const [bookmark, setBookmark] = useState<HistoryRange>(() => book.recent);
  const { start, end } = book.range(bookmark);
  const earlier = start > 0, later = end < book.groups.length;
  const pending = useRef<{ id: string; ready: (node: HTMLElement) => void } | null>(null);
  const anchor = useRef<ReturnType<typeof visibleAnchor>>(undefined);

  const reveal = useCallback<RevealMessage>((id, ready) => {
    const log = scroll.current;
    if (!log) return;
    const message = document.getElementById("message-" + id);
    if (message && log.contains(message) && !message.closest('[hidden]')) {
      ready(message);
      return;
    }
    const next = book.reveal(bookmark, id, pinned || ownsSelection(log));
    if (next === bookmark) return;
    anchor.current = undefined;
    pending.current = { id, ready };
    setBookmark(next);
  }, [book, bookmark, pinned, scroll]);

  const extend = useCallback((direction: -1 | 0 | 1) => {
    const log = scroll.current;
    if (!log || pending.current) return;
    const next = direction === 0 ? {} : book.extend(bookmark, direction);
    if (next === bookmark) return;
    // Measure before React changes the list. Account for any compensation the
    // browser already performed, including the disappearing top control.
    if (direction <= 0) anchor.current = visibleAnchor(log);
    setBookmark(next);
  }, [book, bookmark, scroll]);

  useLayoutEffect(() => {
    const log = scroll.current;
    const previous = anchor.current, target = pending.current;
    anchor.current = undefined;
    pending.current = null;
    if (!log) return;
    if (previous && log.contains(previous.node))
      log.scrollTop += previous.node.getBoundingClientRect().top - previous.y;
    if (target) {
      const node = document.getElementById("message-" + target.id);
      if (node && log.contains(node)) target.ready(node);
    }
  }, [bookmark, scroll]);

  // One direction at a time. Only extend in response to actual scrolling.
  function onScroll(log: HTMLDivElement) {
    const margin = Math.max(log.clientHeight, 480);
    if (earlier && log.scrollTop < margin) extend(-1);
    else if (later && log.scrollHeight - log.clientHeight - log.scrollTop < margin) extend(1);
  }

  return { start, end, earlier, later, reveal, onScroll, showAll: () => extend(0) };
}
