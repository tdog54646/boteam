import type { Message } from "../model.ts";

// The positions belong to a single, filtered conversation. Page boundaries are
// message IDs so inserting recovered messages earlier cannot offset a bookmark.
export interface HistoryRange {
  first?: string;
  last?: string;
}
interface Group { first: string; last: string; start: number; end: number }
const pageSize = 32;
const windowSize = 7;

export function historyPages(messages: readonly Message[], positions: readonly number[], live?: ReadonlySet<string>,
  window?: {breaks: ReadonlySet<string>; hidden: ReadonlySet<string>}) {
  const groups: Group[] = [], parked: Group[] = [];
  const byId = new Map<string, number>();
  for (const [slot, position] of positions.entries()) {
    const row = messages[position];
    if (!row) continue;
    const offscreen = !!window?.hidden.has(row.id);
    const items = offscreen ? parked : groups;
    const current = items.at(-1);
    // Keep replies with their prompt where possible. Imported and channel
    // conversations can contain long runs with no user-authored messages.
    if (!current || current.end!==slot || window?.breaks.has(row.id) || (slot - current.start >= pageSize &&
        (row.author === "user" || slot - current.start >= 2 * pageSize))) {
      items.push({ first: row.id, last: row.id, start: slot, end: slot + 1 });
    } else {
      current.end = slot + 1;
      current.last = row.id;
    }
    if (!offscreen) byId.set(row.id, groups.length - 1);
  }
  const retained = new Set<number>();
  for (const id of live ?? []) {
    const index = byId.get(id);
    if (index !== undefined) retained.add(index);
  }
  const keep = parked.filter(g=>positions.slice(g.start,g.end).some(i=>live?.has(messages[i]!.id)));
  const count = groups.length;
  function range(bookmark: HistoryRange) {
    const start = bookmark.first == null ? 0 : byId.get(bookmark.first) ?? 0;
    const last = bookmark.last == null ? count - 1 : byId.get(bookmark.last) ?? count - 1;
    return start > last ? { start: 0, end: count } : { start, end: last + 1 };
  }
  function mark(start: number, end: number): HistoryRange {
    return {
      first: start > 0 ? groups[start]?.first : undefined,
      last: end < count ? groups[end - 1]?.last : undefined,
    };
  }
  function around(index: number) {
    const start = Math.max(0, Math.min(index - Math.floor(windowSize / 2), count - windowSize));
    return mark(start, start + windowSize);
  }
  return {
    groups, range, has: (id:string)=>byId.has(id),
    visible(id: string, start:number, end:number) {
      const index = byId.get(id);
      return index!==undefined && index>=start && index<end;
    },
    // Keep in-flight replies and question forms mounted on distant jumps.
    // Hidden groups stay out of the scroll geometry and accessibility tree.
    mounted(start: number, end: number) {
      const active = groups.flatMap((group, i) => {
        const hidden = i < start || i >= end;
        return hidden && !retained.has(i) ? [] : [{ ...group, hidden }];
      });
      return keep.length ? active.concat(keep.map(g=>({...g,hidden:true}))).sort((a,b)=>a.start-b.start) : active;
    },
    recent: count <= windowSize + 1 ? {} : around(count - 1),
    reveal(current: HistoryRange, id: string, pinned = false): HistoryRange {
      const index = byId.get(id);
      if (index == null) return current;
      const { start, end } = range(current);
      if (index >= start && index < end) return current;
      // Preserve a selected range, in-progress edit, or active response.
      if (pinned) return mark(Math.min(start, index), Math.max(end, index + 1));
      return around(index);
    },
    extend(current: HistoryRange, direction: -1 | 1): HistoryRange {
      const { start, end } = range(current);
      if (direction === -1) return start === 0 ? current : mark(start - 1, end);
      return end === count ? current : mark(start, end + 1);
    },
  };
}
export type HistoryPages = ReturnType<typeof historyPages>;
