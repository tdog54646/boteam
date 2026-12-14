import type { HistoryPage } from "../../shared/contracts/workspace-views.mts";
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Invoke, Refresh, RendererState, ShowError } from "../model.ts";
import { ExpiredHistoryCursor, loadRange, rebuildRange, recent, windowRows, type Move, type ReadingRange } from "./window.ts";

export interface RemoteHistory {
  before: string | null;
  after: string | null;
  lastId?: string;
  hasTail: (id: string) => boolean;
  load: (move: Move, retain: boolean, beforePublish: (target?: string) => void) => void;
  cancel: () => void;
  busy: () => boolean;
}

export function useReadingWindow(state: RendererState, invoke: Invoke, refresh: Refresh, onError: ShowError, editing?: string) {
  const { timeline, taskTimeline, view } = state;
  const tail = view?.page;
  const epoch = view?.version.epoch;
  const [loaded, store] = useState<ReadingRange>(recent);
  const captureTail = useCallback(() => {
    if (!tail || !epoch) return;
    const page = { ...tail, messages: timeline.slice(tail.pinned), tasks: taskTimeline };
    return { epoch, page };
  }, [tail, epoch, timeline, taskTimeline]);
  const setRange = useCallback(
    (next: ReadingRange) => {
      // Keep the last complete boundary until the next full read can replace it.
      // Appending one turn pushes the oldest visible pair out of the new tail.
      if (next.pages.length) store({ ...next, boundary: captureTail() });
      else store(next);
    },
    [captureTail]
  );
  // If another window pushes the editor off the tail, keep its original
  // group mounted until the new page around the edited ID has arrived.
  const editorPage = useRef<{ epoch: string; page: HistoryPage } | null>(null);
  const inTail = !!editing && timeline.some(m => m.id === editing);
  useLayoutEffect(() => {
    if (!editing || !tail || !epoch) editorPage.current = null;
    else if (inTail) editorPage.current = captureTail() ?? null;
  }, [editing, inTail, epoch, tail, captureTail]);
  const range = useMemo<ReadingRange>(() => {
    const former = editorPage.current;
    if (
      !editing ||
      inTail ||
      !former ||
      former.epoch !== epoch ||
      loaded.pages.some(page => page.messages.some(m => m.id === editing))
    )
      return loaded;
    return { pages: [former.page], detached: true, target: editing };
  }, [editing, inTail, loaded, epoch]);
  const active = useRef<AbortController | null>(null);
  // Preserve an explicit "show all" across a newer tail, but never across
  // cancellation, a user jump, or a different workspace.
  type Publish = Parameters<RemoteHistory["load"]>[2];
  const expansion = useRef<Publish | null>(null);
  const abort = useCallback(() => {
    active.current?.abort();
    active.current = null;
  }, []);
  const cancel = useCallback(() => {
    abort();
    expansion.current = null;
  }, [abort]);
  const historyVersion = view?.historyVersion;
  const load = useCallback(
    (move?: Move, retain = false, beforePublish?: Publish) => {
      if (!tail) return;
      cancel();
      if (move?.kind === "all" && beforePublish) expansion.current = beforePublish;
      const controller = new AbortController();
      active.current = controller;
      const { signal } = controller;
      const result = move
        ? loadRange(invoke, tail, range, move, signal, retain)
        : rebuildRange(invoke, tail, range, signal, inTail ? undefined : editing);
      void result
        .then(next => {
          if (signal.aborted) return;
          expansion.current = null;
          beforePublish?.(next.target);
          setRange(next);
        })
        .catch(async (error: unknown) => {
          if (signal.aborted) return;
          // A commit can expire a cursor before its notification arrives.
          // Keep the last complete range. Only a new history version can
          // restart the chain, never the stale cursor or the original write.
          if (error instanceof ExpiredHistoryCursor) {
            try {
              const next = await refresh(true);
              if (next.view?.historyVersion !== historyVersion || next.view?.version.epoch !== epoch) return;
            } catch (failure) {
              error = failure;
            }
            if (signal.aborted) return;
          } else if (!move) {
            editorPage.current = null;
            setRange({ ...recent });
          }
          expansion.current = null;
          onError(error instanceof Error ? error.message : String(error));
        })
        .finally(() => {
          if (active.current === controller) active.current = null;
        });
    },
    [cancel, invoke, tail, range, inTail, editing, refresh, historyVersion, epoch, onError, setRange]
  );

  // Restart only when the history changes. A streaming update or a new
  // selection in the DOM must not abort an in-flight multi-page read.
  const prior = useRef(view);
  useLayoutEffect(() => {
    const before = prior.current;
    prior.current = view;
    if (!view || !tail?.before || !before || before.version.epoch !== epoch) {
      expansion.current = null;
      if (range !== recent) setRange(recent);
    } else if (before.historyVersion !== historyVersion) {
      if (expansion.current) load({ kind: "all" }, true, expansion.current);
      else if (range.pages.length) load();
    }
    return abort;
  }, [historyVersion, epoch, abort]);

  const reset = useCallback(() => {
    cancel();
    store(recent);
  }, [cancel]);
  // Retain page boundaries by ID only. The legacy fallback regroups the
  // same messages from the start of the chat and would remount live forms.
  const lastBreaks = useRef<Set<string> | null>(null);
  const expanded = useRef<{ epoch: string; chatId: string; rows: ReturnType<typeof windowRows> } | null>(null);
  const rows = useMemo(() => {
    const previous = expanded.current;
    const next = windowRows(
      { timeline, taskTimeline, view },
      tail?.before ? range : recent,
      previous && previous.epoch === epoch && previous.chatId === tail?.chatId ? previous.rows : undefined
    );
    if (!tail && lastBreaks.current) next.breaks = lastBreaks.current;
    return next;
  }, [timeline, taskTimeline, tail, range, epoch]);
  useLayoutEffect(() => {
    if (tail) lastBreaks.current = rows.breaks;
    expanded.current = range.all && tail && epoch ? { epoch, chatId: tail.chatId, rows } : null;
  }, [tail, epoch, rows, range.all]);
  const messages = useMemo(() => {
    if (!rows.indices) return state.messages;
    if (state.messages === timeline) return rows.timeline;
    const active = rows.timeline.slice();
    for (const [i, index] of rows.indices) active[i] = state.messages[index]!;
    return active;
  }, [rows, state.messages, timeline]);
  const remote = useMemo<RemoteHistory | undefined>(
    () =>
      tail
        ? {
            before: rows.before,
            after: rows.after,
            lastId: tail.lastId,
            load,
            cancel,
            busy: () => !!active.current,
            hasTail: id => timeline.some((m, index) => index >= tail.pinned && m.id === id),
          }
        : undefined,
    [rows, tail, load, cancel, timeline]
  );
  return { rows, messages, remote, reset, showingAll: !!range.all && !!tail };
}
