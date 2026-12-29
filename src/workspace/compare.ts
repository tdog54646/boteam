import { requestPreview, sideRequests } from "../../shared/request-preview.mts";
import { accountTokenUsage } from "../../shared/token-usage.mts";
import { delegationViews } from "../botDelegationViews.ts";
import type { RendererState, WorkspaceSnapshot } from "../model.ts";
import { sidebarBotActivity } from "../sidebarBotActivity.ts";

function equals(left: unknown, right: unknown) {
  return JSON.stringify(left) === JSON.stringify(right);
}

function found<T extends { id: string }>(rows: T[], all: T[]) {
  const byId = new Map(all.map(row => [row.id, row]));
  return rows.every(row => equals(row, byId.get(row.id)));
}

// Only used in explicit compare mode. Derive expectations from the original
// snapshot and selectors, without calling the projected queries a second time.
export function matchesSnapshot(state: RendererState, full: WorkspaceSnapshot, draftIds: string[] = []) {
  const { view } = state;
  if (!view || full.revision !== state.revision) return true;
  const { messages, tasks, sideChats, ...directory } = full;
  if (
    Object.keys(directory).some(
      key => !equals(directory[key as keyof typeof directory], state[key as keyof typeof directory])
    )
  )
    return false;

  const chatId = view.version.chatId;
  const delegation = delegationViews(full);
  const rows = messages
    .filter(row => row.chatId === chatId)
    .map(row => (delegation.continuationInputs.has(row.id) ? { ...row, text: "", segments: null, attachments: [] } : row));
  const visible = state.messages.slice(view.page?.pinned ?? 0);
  const tail = rows.slice(view.page?.before ? rows.length - visible.length : 0);
  if (
    !equals(visible, tail) ||
    !found(state.messages, rows) ||
    !found(view.page?.related ?? [], rows) ||
    !found(state.tasks, tasks)
  )
    return false;
  const required = new Set(visible.map(m => m.id));
  const replies = new Set(visible.map(m => m.taskId));
  const rendered = new Set(state.messages.map(m => m.id));
  const jobs = new Set(state.tasks.map(t => t.id));
  const live = new Set<string>();
  const agents = [];
  for (const { id, chatId: owner, botId, accountId, status, createdAt, events, messageId } of tasks) {
    if (owner !== chatId) continue;
    if (["running", "approval", "queued"].includes(status)) {
      if (!rendered.has(messageId)) return false;
      live.add(id);
    }
    if ((required.has(messageId) || replies.has(id) || live.has(id)) && !jobs.has(id)) return false;
    const observed = events.flatMap(({ agent, observedAt }) => (agent ? [{ agent, observedAt }] : []));
    if (observed.length) agents.push({ id, chatId, botId, accountId, status, createdAt, events: observed });
  }
  if (rows.some(m => m.taskId && live.has(m.taskId) && !rendered.has(m.id))) return false;
  const active = tasks
    .filter(t => ["queued", "running", "approval", "quota"].includes(t.status))
    .map(({ id, chatId, botId, status, usageLimit, approval, startedAt, createdAt }) => ({
      id, chatId, botId, status, request: status === "approval" ? requestPreview(approval, startedAt ?? createdAt) : undefined, usageLimit,
    }));
  if (
    !equals(view.activity.tasks, active) ||
    !equals(view.activity.sideRequests ?? [], sideRequests(full)) ||
    !equals(view.activity.agents, agents) ||
    !equals(view.activity.usage, [...accountTokenUsage(tasks)])
  )
    return false;
  const { previews } = sidebarBotActivity(full, delegation);
  if (
    previews.size !== view.activity.previews.length ||
    view.activity.previews.some(p => previews.get(p.botId) !== p.text) ||
    !equals([...state.delegation.byTask], [...delegation.byTask]) ||
    !equals([...state.delegation.continuationInputs], [...delegation.continuationInputs])
  )
    return false;
  const scopes = new Set(draftIds);
  const receipts = messages
    .filter(m => scopes.has(m.id) && m.id === m.chatId && m.author === "user")
    .map(({ chatId, draftDigest, text, recipients, attachments }) =>
      draftDigest ? { chatId, draftDigest } : { chatId, text, recipients, hasAttachments: attachments.length > 0 }
    );
  if (!equals(view.receipts, receipts)) return false;
  const parent = full.chats.find(chat => chat.id === chatId);
  const allowed = sideChats.filter(
    s =>
      parent &&
      s.parentId === parent.id &&
      (parent.actorId === s.botId
        ? parent.accountId === s.accountId
        : parent.members.includes(s.botId) && full.bots.some(b => b.id === s.botId && b.accountId === s.accountId))
  );
  return equals(
    state.sideChats,
    allowed.map(side => ({ ...side, messages: [], tasks: [] }))
  );
}
