import type { HistoryAnchor, HistoryPage } from "../../shared/contracts/workspace-views.mts";
import type { Chat, Invoke, Participant, RendererState, WindowView } from "../model.ts";
import type { Subagent } from "../subagentStatus.ts";
import { validPage } from "../workspace/viewState.ts";

export type Move = HistoryAnchor | { kind: "all" };
export interface ReadingRange {
  pages: HistoryPage[];
  detached: boolean;
  all?: boolean;
  boundary?: { epoch: string; page: HistoryPage };
  target?: string;
}
export const recent: ReadingRange = { pages: [], detached: false };
type Tail = NonNullable<WindowView["page"]>;

export class ExpiredHistoryCursor extends Error {
  override name = "ExpiredHistoryCursor";
}

// Detached pages remain separate until they meet the tail. A gap must never
// look like adjacent messages or make "jump to latest" disappear.
export async function loadRange(
  invoke: Invoke,
  tail: Tail,
  current: ReadingRange,
  move: Move,
  signal: AbortSignal,
  retain = false
): Promise<ReadingRange> {
  async function read(anchor: HistoryAnchor) {
    signal.throwIfAborted();
    const result = await invoke("readHistory", { chatId: tail.chatId, anchor });
    signal.throwIfAborted();
    if (result.kind === "expiredCursor" && (anchor.kind === "before" || anchor.kind === "after"))
      throw new ExpiredHistoryCursor("历史记录已更改，请重新定位。");
    if (result.kind !== "page" || !validPage(result.page, tail.chatId)) throw new Error("历史记录已更改，请重新定位。");
    return result.page;
  }
  if (move.kind === "latest") return recent;
  if (move.kind === "all") {
    const pages: HistoryPage[] = [],
      seen = new Set<string>();
    let cursor = tail.before;
    while (cursor) {
      if (seen.has(cursor)) throw new Error("历史记录已更改，请重试。");
      seen.add(cursor);
      const page = await read({ kind: "before", cursor });
      pages.push(page);
      cursor = page.before;
    }
    return { pages: pages.reverse(), detached: false, all: true };
  }
  const page = await read(move);
  const detached = !!page.after && !page.messages.some(m => m.id === tail.firstId);
  if (move.kind === "around" || move.kind === "task") {
    const target =
      move.kind === "around"
        ? move.messageId
        : (page.messages.find(m => m.taskId === move.taskId)?.id ?? page.tasks.find(t => t.id === move.taskId)?.messageId);
    if (!target || !page.messages.some(m => m.id === target)) throw new Error("要查找的消息已不存在。");
    return { pages: [page], detached, target };
  }
  if (move.kind === "before") {
    const pages = [page, ...current.pages];
    if (!retain && pages.length > 3) return { pages: pages.slice(0, 3), detached: true };
    return { pages, detached: current.detached };
  }
  const pages = [...current.pages, page];
  return { pages: retain ? pages : pages.slice(-3), detached };
}

// Rebuild from a freshly issued tail or the still visible message ID.
// Each page must belong to this chain. Publish only a complete result.
export async function rebuildRange(
  invoke: Invoke,
  tail: Tail,
  range: ReadingRange,
  signal: AbortSignal,
  editing?: string
): Promise<ReadingRange> {
  if (range.all) return loadRange(invoke, tail, recent, { kind: "all" }, signal);
  const target = editing ?? (range.detached ? range.target ?? range.pages[0]?.messages[0]?.id : undefined);
  if (target) return loadRange(invoke, tail, recent, { kind: "around", messageId: target }, signal);
  let next = recent;
  let cursor = tail.before;
  for (let i = 0; i < range.pages.length && cursor; i++) {
    next = await loadRange(invoke, tail, next, { kind: "before", cursor }, signal, true);
    cursor = next.pages[0]?.before ?? null;
  }
  return next;
}

type RowSource = Pick<RendererState, "timeline" | "taskTimeline" | "view">;
type Rows = ReturnType<typeof collectRows>;

// A full revalidation can move every SQL page boundary while leaving the
// visible history unchanged. Compare the public records, not just their IDs.
// Compare one at a time to avoid allocating a serialized copy of the chat.
function sameRecords<T>(a: readonly T[], b: readonly T[]) {
  return a.length === b.length && a.every((v, i) => v === b[i] || JSON.stringify(v) === JSON.stringify(b[i]));
}

type ContextSource = Pick<RendererState, "accounts" | "bots" | "channels" | "delegation" | "groupReviews"> & {
  chat: Chat;
  members: Participant[];
  agents: Subagent[];
};

// An executable path, quota or unrelated channel change is not a change
// to the thousands of mounted rows. Only project what the rows display.
// Composer and actions still receive the current, complete workspace.
function projectContext({ chat, members, agents, accounts, bots, channels, delegation, groupReviews }: ContextSource) {
  const channelId = channels?.find(c => c.configured && c.chats?.some(entry => entry.id === chat.id))?.id;
  return {
    chat,
    members,
    agents,
    bots,
    channelId,
    delegation,
    groupReviews,
    accounts: accounts.map(({ id, provider, identity, status, loginState, note }) => ({
      id,
      provider,
      identity,
      status,
      loginState,
      note,
    })),
  };
}

export function historyContext(source: ContextSource, previous?: ReturnType<typeof projectContext> | null) {
  const data = projectContext(source);
  if (
    previous &&
    data.channelId === previous.channelId &&
    (data.delegation === previous.delegation || (!data.delegation.byTask.size && !previous.delegation.byTask.size)) &&
    sameRecords([data.chat], [previous.chat]) &&
    sameRecords(data.members, previous.members) &&
    sameRecords(data.agents, previous.agents) &&
    sameRecords(data.accounts, previous.accounts) &&
    sameRecords(data.bots, previous.bots) &&
    sameRecords(data.groupReviews, previous.groupReviews)
  )
    return previous;
  return data;
}

function sameSet(a: ReadonlySet<string>, b: ReadonlySet<string>) {
  return a.size === b.size && [...a].every(id => b.has(id));
}
function sameMap<K, V>(a: ReadonlyMap<K, V> | null, b: ReadonlyMap<K, V> | null) {
  if (!a || !b) return a === b;
  return a.size === b.size && [...a].every(([key, value]) => b.get(key) === value);
}

export function windowRows(state: RowSource, range: ReadingRange, previous?: Rows): Rows {
  const rows = collectRows(state, range);
  if (
    range.all &&
    previous &&
    rows.before === previous.before &&
    rows.after === previous.after &&
    sameSet(rows.answered, previous.answered) &&
    sameSet(rows.hidden, previous.hidden) &&
    sameSet(rows.breaks, previous.breaks) &&
    sameMap(rows.indices, previous.indices) &&
    sameMap(rows.requests, previous.requests) &&
    sameRecords(rows.related, previous.related) &&
    sameRecords(rows.timeline, previous.timeline) &&
    sameRecords(rows.taskTimeline, previous.taskTimeline)
  )
    return previous;
  return rows;
}

function collectRows({ timeline, taskTimeline, view }: RowSource, range: ReadingRange) {
  const tail = view?.page;
  const { boundary } = range;
  if (!tail || (boundary && (boundary.epoch !== view?.version.epoch || boundary.page.chatId !== tail.chatId))) range = recent;
  const { detached } = range;
  let pages = range.pages;
  // Stitch only the overlapping prefix. A rewind or workspace replacement
  // must never restore the superseded end of a conversation.
  if (range.boundary && !detached && tail?.firstId) {
    const { page } = range.boundary;
    const end = page.messages.findIndex(m => m.id === tail.firstId);
    if (end > 0) {
      const messages = page.messages.slice(0, end);
      const ids = new Set(messages.map(m => m.id));
      const replies = new Set(messages.map(m => m.taskId));
      const tasks = page.tasks.filter(t => ids.has(t.messageId) || replies.has(t.id));
      const jobs = new Set(tasks.map(t => t.id));
      const links = new Set([...messages.map(m => m.replyToMessageId), ...tasks.map(t => t.messageId)]);
      const answered = page.answered.filter(id => jobs.has(id));
      const related = page.related.filter(m => links.has(m.id));
      pages = [...pages, { ...page, messages, tasks, answered, related }];
    }
  }
  const breaks = new Set<string>(),
    hidden = new Set<string>();
  const answered = new Set(tail?.answered),
    related = [...(tail?.related ?? [])];
  const pinned = tail?.pinned ?? 0;
  const before = pages.length ? pages[0]!.before : (tail?.before ?? null);
  const after = detached ? pages.at(-1)!.after : null;
  for (const m of timeline.slice(0, pinned)) hidden.add(m.id);
  if (detached) for (const m of timeline) hidden.add(m.id);
  // SQLite pages are counted from the tail. Once the whole chat is
  // expanded, group from the start so an append cannot shift every key.
  if (!range.all && tail?.firstId) breaks.add(tail.firstId);
  // Locate each request independently of the current reading range.
  const requests = new Map(
    taskTimeline.filter(task => task.status === "approval" && task.approval).map(task => [task.id, task.messageId])
  );
  if (requests.size) {
    for (const row of timeline) if (row.taskId && requests.has(row.taskId)) requests.set(row.taskId, row.id);
  }
  const info = { before, after, breaks, hidden, answered, related, requests };
  if (!pages.length) return { ...info, timeline, taskTimeline, indices: null };

  // Active interactions may occur on a requested page. Keep the same live
  // row once, and an index back to its body in the stream's mutable projection.
  const indices = new Map<number, number>(),
    seen = new Set<string>();
  const local = new Map(timeline.map((m, index) => [m.id, index]));
  const jobs = new Map(taskTimeline.map(t => [t.id, t]));
  const older = [];
  for (const page of pages) {
    let first = true;
    for (const m of page.messages) {
      if (seen.has(m.id)) continue;
      const index = local.get(m.id);
      if (index !== undefined && index >= pinned) continue;
      if (!range.all && first) breaks.add(m.id);
      first = false;
      if (index !== undefined) {
        indices.set(older.length, index);
        hidden.delete(m.id);
      }
      seen.add(m.id);
      older.push(index === undefined ? m : timeline[index]!);
    }
    for (const t of page.tasks) if (!jobs.has(t.id)) jobs.set(t.id, t);
    for (const id of page.answered) answered.add(id);
    related.push(...page.related);
  }
  for (const [i, m] of timeline.entries())
    if (!seen.has(m.id)) {
      indices.set(older.length, i);
      older.push(m);
    }
  return { ...info, timeline: older, taskTimeline: [...jobs.values()], indices };
}
