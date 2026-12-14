import { useCallback, useLayoutEffect, useRef, useState } from "react";
import type { RefObject } from "react";
import type { RemoteHistory } from "./useReadingWindow.ts";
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
  return (
    !!selection &&
    !selection.isCollapsed &&
    (scroller.contains(selection.anchorNode) || scroller.contains(selection.focusNode))
  );
}

// Conversation is keyed by chat ID. Never keep range state across conversations.
export function useMessageHistory(
  book: HistoryPages,
  scroll: RefObject<HTMLDivElement | null>,
  pinned: boolean,
  remote?: RemoteHistory
) {
  const [saved, setBookmark] = useState<HistoryRange>(() => book.recent);
  // An open-ended range describes the loaded pages. Preserve its concrete
  // boundaries on a V1 handoff so it cannot expand to the entire archive.
  const previousWindow = useRef<HistoryRange | null>(null);
  const handoff = remote ? null : previousWindow.current;
  const bookmark =
    handoff && ((handoff.first && !book.has(handoff.first)) || (handoff.last && !book.has(handoff.last)))
      ? book.recent
      : (handoff ?? saved);
  const { start, end } = book.range(bookmark);
  useLayoutEffect(() => {
    if (remote) {
      previousWindow.current = {
        first: start || remote.before ? book.groups[start]?.first : undefined,
        last: end < book.groups.length || remote.after ? book.groups[end - 1]?.last : undefined,
      };
    } else if (previousWindow.current) {
      previousWindow.current = null;
      setBookmark(bookmark);
    }
  }, [remote, book, start, end, bookmark]);
  const earlier = start > 0 || !!remote?.before,
    later = end < book.groups.length || !!remote?.after;
  const pending = useRef<{ id: string; ready: (node: HTMLElement) => void } | null>(null);
  const anchor = useRef<ReturnType<typeof visibleAnchor>>(undefined);

  const jump = useCallback(
    (target: { messageId: string } | { taskId: string }, ready: (node: HTMLElement) => void) => {
      const log = scroll.current;
      if (!log || !remote) return false;
      const id = "messageId" in target ? target.messageId : undefined;
      const keep = pinned || ownsSelection(log);
      const move =
        "taskId" in target
          ? { kind: "task" as const, taskId: target.taskId }
          : keep
            ? { kind: "all" as const }
            : remote.hasTail(target.messageId)
              ? { kind: "latest" as const }
              : { kind: "around" as const, messageId: target.messageId };
      remote.load(move, keep, resolved => {
        const row = resolved ?? id;
        if (!row) return;
        anchor.current = undefined;
        pending.current = { id: row, ready };
        setBookmark({});
      });
      return true;
    },
    [remote, pinned, scroll]
  );
  const reveal = useCallback<RevealMessage>(
    (id, ready) => {
      const log = scroll.current;
      if (!log) return;
      if (!book.has(id) && jump({ messageId: id }, ready)) return;
      remote?.cancel();
      const message = document.getElementById("message-" + id);
      if (message && log.contains(message) && !message.closest("[hidden]")) {
        ready(message);
        return;
      }
      const next = book.reveal(bookmark, id, pinned || ownsSelection(log));
      if (next === bookmark) return;
      anchor.current = undefined;
      pending.current = { id, ready };
      setBookmark(next);
    },
    [book, bookmark, pinned, scroll, jump, remote]
  );

  const extend = useCallback(
    (direction: -1 | 0 | 1) => {
      const log = scroll.current;
      if (!log || pending.current) return;
      const cursor = direction < 0 ? remote?.before : remote?.after;
      if (
        remote &&
        ((direction === 0 && (remote.before || remote.after)) ||
          (cursor && (direction < 0 ? start === 0 : end === book.groups.length)))
      ) {
        if (direction !== 0 && remote.busy()) return;
        const move =
          direction === 0
            ? { kind: "all" as const }
            : { kind: direction < 0 ? ("before" as const) : ("after" as const), cursor: cursor! };
        remote.load(move, pinned || ownsSelection(log), () => {
          if (direction <= 0) anchor.current = visibleAnchor(log);
          setBookmark(direction === 0 ? {} : direction < 0 ? { last: bookmark.last } : { first: bookmark.first });
        });
        return;
      }
      const next = direction === 0 ? {} : book.extend(bookmark, direction);
      if (next === bookmark) return;
      // Measure before React changes the list. Account for any compensation the
      // browser already performed, including the disappearing top control.
      if (direction <= 0) anchor.current = visibleAnchor(log);
      setBookmark(next);
    },
    [book, bookmark, scroll, remote, start, end, pinned]
  );

  useLayoutEffect(() => {
    const log = scroll.current;
    const previous = anchor.current,
      target = pending.current;
    anchor.current = undefined;
    pending.current = null;
    if (!log) return;
    if (previous) {
      const node = log.contains(previous.node) ? previous.node : document.getElementById(previous.node.id);
      if (node && log.contains(node)) log.scrollTop += node.getBoundingClientRect().top - previous.y;
    }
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

  function reset() {
    anchor.current = undefined;
    pending.current = null;
    setBookmark(book.recent);
  }

  return { start, end, earlier, later, reveal, jump, onScroll, reset, showAll: () => extend(0) };
}
