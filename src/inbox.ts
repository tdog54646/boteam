import type { ActiveTask, RecentOutcome } from "../shared/contracts/workspace-views.mts";
import { requestPreview } from "../shared/request-preview.mts";
import type { BotItem, Task, WorkspaceSnapshot } from "./model.ts";

type Directory = Pick<WorkspaceSnapshot, "chats" | "bots" | "projects" | "channels">;
type RequestTask = ActiveTask & Partial<Pick<Task, "approval" | "startedAt" | "createdAt">>;
export type InboxTarget =
  | { type: "task"; chatId: string; botId: string; taskId: string; side?: true }
  | { type: "item"; chatId: string; botId: string; itemId: string }
  | { type: "access"; botId: string; channelId: string; requestId: string };

export interface InboxEntry {
  key: string;
  kind: "questions" | "approval" | "dispatchFiles" | "item" | "review" | "access" | "done" | "failed";
  bot: string;
  project: string;
  chat: string;
  home: boolean;
  title: string;
  detail?: string;
  at: number;
  target: InboxTarget;
}

export interface ActivityLinks {
  entries: InboxEntry[];
  open: (target: InboxTarget) => void;
}

export function itemAttention(item: BotItem, now: number) {
  const status = item.storedStatus ?? item.status;
  if ((item.snoozedUntil ?? 0) > now || status === "canceled") return;
  if (status === "needs_you") return "item";
  const delivery = item.delivery;
  // Other owners can still owe sign-off after this item was accepted.
  const review = status === "done" ? delivery?.needsReview :
    delivery?.workComplete && !delivery.complete && item.commitments?.some(c => c.reviewer === "user");
  return review ? "review" : undefined;
}

type HomeScope = { botId: string } | { groupId: string; members: string[] };

// Items keep their own row actions and selection in BotItemsHome. Only add
// live requests here. A group never inherits a member's other conversations.
export function homeRequests(entries: InboxEntry[], scope: HomeScope): InboxEntry[] {
  const priority = (row: InboxEntry) => row.kind === "approval" || row.kind === "dispatchFiles" ? 0 : 1;
  return entries.filter(({ target, kind }) => {
    if (target.type === "item" || kind === "done" || kind === "failed") return false;
    if ("botId" in scope) return scope.botId === target.botId;
    return target.type === "task" && target.chatId === scope.groupId && scope.members.includes(target.botId);
  }).sort((a,b) => priority(a) - priority(b));
}

function context({ chats, bots, projects }: Directory) {
  const chatById = new Map(chats.map(c => [c.id, c]));
  const botNames = new Map(bots.map(b => [b.id, b.name]));
  const projectNames = new Map(projects.map(p => [p.id, p.name]));
  function labels(chatId: string, botId: string) {
    const chat = chatById.get(chatId);
    return {
      bot: botNames.get(botId) || (botId.startsWith("worker:") ? "Worker" : chat?.provider || ""),
      project: projectNames.get(chat?.projectId || "") || "",
      chat: chat?.name || "",
      home: !!chat?.homeBotId && chat.homeBotId === botId,
    };
  }
  return { chatById, labels };
}

// Read/unread and the selected conversation never decide whether work is pending.
export function pendingEntries(directory: Directory, tasks: RequestTask[], now: number): InboxEntry[] {
  const { chatById, labels } = context(directory);
  const entries = new Map<string, InboxEntry>();
  for (const task of tasks) {
    if (task.status !== "approval" || !chatById.has(task.chatId)) continue;
    const { chatId, botId, id, side } = task;
    const request = task.request ?? requestPreview(task.approval, task.startedAt ?? task.createdAt);
    if (!request) continue;
    const key = "request:" + request.id;
    entries.set(key, { key, kind: request.kind, title: request.preview, at: request.at,
      ...labels(chatId, botId), target: { type: "task", chatId, botId, taskId: id, side } });
  }
  for (const bot of directory.bots) {
    if (bot.archived) continue;
    for (const item of bot.items ?? []) {
      const kind = itemAttention(item, now);
      if (!kind) continue;
      const key = "item:" + item.id;
      entries.set(key, { key, kind,
        ...labels(item.chatId, bot.id), title: item.title, detail: item.ask || item.waitNote, at: item.updatedAt,
        target: { type: "item", chatId: item.chatId, botId: bot.id, itemId: item.id } });
    }
  }
  for (const channel of directory.channels) {
    for (const request of channel.pending ?? []) {
      if (!Number.isFinite(request.expiresAt) || request.expiresAt <= now) continue;
      const key = JSON.stringify(["access", channel.id, request.id]);
      entries.set(key, { key, kind: "access", ...labels("", channel.botId), chat: channel.account || channel.id,
        title: request.name || request.sender, at: request.expiresAt,
        target: { type: "access", botId: channel.botId, channelId: channel.id, requestId: request.id } });
    }
  }
  return [...entries.values()].sort((a,b) => a.at - b.at || a.key.localeCompare(b.key));
}

export function recentEntries(directory: Directory, rows: RecentOutcome[]): InboxEntry[] {
  const { chatById, labels } = context(directory);
  return rows.filter(row => chatById.has(row.chatId) && !chatById.get(row.chatId)?.archived)
    .map(({id, chatId, botId, text, at, status}) => ({
      key: id, kind: status, ...labels(chatId, botId), title: text, at: Date.parse(at),
      target: { type: "task", chatId, botId, taskId: id },
    }));
}
