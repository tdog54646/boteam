import { sidebarLimitUntil } from "../shared/workspace-deadlines.mts";
import type { ActiveTask } from "../shared/contracts/workspace-views.mts";
import type { Message, RendererState, UsageLimit, WorkspaceSnapshot } from "./model.ts";
import { hasKey } from "../shared/guards.mts";
import { delegationWorkStatus } from "./botDelegationViews.ts";

export type BotLimit = UsageLimit & {chatId: string, taskId: string, resetsAt: number};

const priority = { queued: 1, approval: 2, running: 3 };

type LiveStatus = keyof typeof priority;

function record(index: Map<string, LiveStatus>, id: string, status: LiveStatus) {
  const previous = index.get(id);
  if (!previous || priority[previous] < priority[status]) index.set(id, status);
}

export function sidebarBotActivity({ chats, tasks, messages }: Pick<WorkspaceSnapshot, "chats" | "messages"> & {tasks:ActiveTask[]}, delegation: RendererState["delegation"]) {
  const byBot = new Map<string, LiveStatus>(), byChat = new Map<string, LiveStatus>(), runningIds = new Set<string>();
  const latest = new Map<string, number>(), limits = new Map<string, BotLimit>();
  const visible = new Map(chats.filter(chat => !chat.archived).map(chat => [chat.id,chat]));
  const owners = new Map<string, string>();
  for (const task of tasks) {
    const chat = visible.get(task.chatId);
    if (!chat) continue;
    if (chat.homeBotId || chat.sideBotId) owners.set(task.id, task.botId);
    if (hasKey(priority, task.status)) runningIds.add(chat.id);
    const work = delegation.byTask.get(task.id);
    const assigned = work?.childTaskId === task.id;
    const status = assigned ? delegationWorkStatus(work) : task.status;
    if (status === "quota" && task.usageLimit?.resetsAt &&
      sidebarLimitUntil(task.usageLimit.resetsAt, task.usageLimit.automatic) > Date.now() && (assigned || chat.homeBotId===task.botId || chat.sideBotId===task.botId)) {
      const prior = limits.get(task.botId);
      if (!prior || task.usageLimit.resetsAt < prior.resetsAt)
        limits.set(task.botId,{...task.usageLimit,resetsAt:task.usageLimit.resetsAt,chatId:chat.id,taskId:task.id});
    }
    if (!hasKey(priority, status)) continue;
    record(byChat,chat.id,status);
    if (assigned || chat.homeBotId === task.botId || chat.sideBotId === task.botId)
      record(byBot,task.botId,status);
  }
  for (let i = messages.length - 1; owners.size && i >= 0; i--) {
    const message = messages[i];
    if (message?.author !== "bot") continue;
    const chat = visible.get(message.chatId);
    const id = chat?.homeBotId || chat?.sideBotId;
    if (id && !latest.has(id) && owners.get(message.taskId || "") === id && message.text?.trim()) latest.set(id, i);
  }
  // Body patches never change row positions. The first visible text and all
  // structural changes request a fresh snapshot and rebuild these positions.
  function readPreviews(rows: Message[]) {
    const previews = new Map<string, string>();
    for (const [id, i] of latest) {
      const row = rows[i];
      if (row) previews.set(id, row.text.slice(0, 180).replace(/\s+/gu, " ").trim());
    }
    return previews;
  }
  return { byBot, byChat, runningIds, limits, previews: readPreviews(messages), readPreviews };
}
