export const groupOrder = ["needs_you","open","working","waiting","planned","snoozed","stale","closed"];
export const defaultFolds = {planned:true,snoozed:true,stale:true,closed:true};
export const pickerStatuses = ["planned","working","waiting","needs_you","done","canceled"];
export const isClosed = item => item.status === "done" || item.status === "canceled";

export function groupOf(item, now) {
  if (isClosed(item)) return "closed";
  if (item.snoozedUntil > now) return "snoozed";
  return item.stale ? "stale" : item.status;
}

export function itemGroups(items, now, seenAt = Infinity) {
  const groups = new Map();
  for (const item of items) {
    const group = groupOf(item, now);
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group).push(item);
  }
  for (const [group, rows] of groups) {
    const activityAt = item => Math.max(item.updatedAt, item.snoozedUntil <= now ? item.snoozedUntil ?? 0 : 0);
    const unseen = item => item.activity?.some(event => event.actor !== "user" && event.createdAt > seenAt);
    rows.sort((a,b) => group === "snoozed"
      ? a.snoozedUntil - b.snoozedUntil || b.number - a.number
      : Number(Boolean(unseen(b))) - Number(Boolean(unseen(a))) || activityAt(b) - activityAt(a) || b.number - a.number);
  }
  return groups;
}

export function visibleGroupRows(items, showAll) {
  return showAll || items.length <= 6 ? items : items.slice(0,5);
}

export function changeItemSelection(current, ordered, targetId, anchorId, range, checked) {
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
