import { itemAttention } from "./inbox.ts";
import type { BotItem } from "./model.ts";
import { isItemClosed, itemStatuses, type ItemStatus } from "../shared/bot-item-status.mts";
export const groupOrder = ["needs_you","followup","open","working","waiting","planned","snoozed","stale","closed"];
export const defaultFolds: Record<string, boolean> = {planned:true,snoozed:true,stale:true,closed:true};
export const pickerStatuses: readonly ItemStatus[] = itemStatuses.filter(status => status !== "open");
export const isClosed = (item: BotItem) => isItemClosed(item.status);

export function groupOf(item: BotItem, now: number) {
  if (item.status === "done" && (item.delivery?.needsReview || item.delivery?.reportDue)) return "followup";
  if (isClosed(item)) return "closed";
  if ((item.snoozedUntil ?? 0) > now) return "snoozed";
  return item.stale ? "stale" : item.status;
}

export function homeItemGroups(items: BotItem[], now: number, seenAt: number, only: boolean) {
  const groups = itemGroups(items, now, seenAt, (item, at) => itemAttention(item, at) ? "needs_you" : groupOf(item, at));
  if (only) for (const key of groups.keys()) if (key !== "needs_you") groups.delete(key);
  return groups;
}

export function itemGroups(items: BotItem[], now: number, seenAt = Infinity, bucket = groupOf) {
  const groups = new Map<string, BotItem[]>();
  for (const item of items) {
    const group = bucket(item, now);
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group)!.push(item);
  }
  for (const [group, rows] of groups) {
    const activityAt = (item: BotItem) => Math.max(item.updatedAt, (item.snoozedUntil ?? 0) <= now ? item.snoozedUntil ?? 0 : 0);
    const unseen = (item: BotItem) => item.activity?.some(event => event.actor !== "user" && event.createdAt > seenAt);
    rows.sort((a,b) => group === "snoozed"
      ? (a.snoozedUntil ?? 0) - (b.snoozedUntil ?? 0) || b.number - a.number
      : Number(Boolean(unseen(b))) - Number(Boolean(unseen(a))) || activityAt(b) - activityAt(a) || b.number - a.number);
  }
  return groups;
}

export function visibleGroupRows(items: BotItem[], showAll: boolean) {
  return showAll || items.length <= 6 ? items : items.slice(0,5);
}

export function changeItemSelection(current: Set<string>, ordered: BotItem[], targetId: string, anchorId: string | null, range: boolean, checked: boolean) {
  const start = range ? ordered.findIndex(item => item.id === anchorId) : -1;
  const end = ordered.findIndex(item => item.id === targetId);
  const ids = start >= 0 && end >= 0
    ? ordered.slice(Math.min(start,end),Math.max(start,end)+1).map(item => item.id)
    : [targetId];
  const next = new Set(current);
  for (const id of ids) {
    if (checked) next.add(id);
    else next.delete(id);
  }
  return next;
}
