import type { Chat, DispatchFileReceipt, Labels, WorkspaceSnapshot } from "../shared/renderer-models.mts";
import type { Translate } from "./preferenceChoices.ts";
import type { DelegationFacts } from "../shared/contracts/workspace-views.mts";
import { delegatedAnswer, deliveryError } from "../shared/turn-final-answer.mts";

export interface DelegationView {
  scope: "direct" | "group";
  mode: string;
  selectionReason?: string | null;
  handoffAccepted?: number | null;
  parentTaskId: string;
  childTaskId: string;
  childChatId: string;
  childBotId: string;
  sourceChatId: string;
  sourceBotId?: string;
  sourceChat?: Chat;
  targetChat?: Chat;
  sourceProvider?: string;
  sourceName?: string;
  targetName?: string;
  instruction: string;
  result: string;
  stopped: boolean;
  unread?: number;
  deliveryTree?: number;
  files?: DispatchFileReceipt[];
  status: string;
  resumeTaskId: string | null;
  resumeStatus?: string;
  resumeError?: string;
  deliveryError: string;
  failureReason: string;
  createdAt?: string;
}

const statusLabels: Labels = {
  queued: ["排队中", "Queued"], running: ["执行中", "Running"], approval: ["等待批准", "Needs approval"],
  quota:["等待额度重置","Waiting for usage reset"], waiting_parent:["等待派工者继续","Waiting for sender"],
  done: ["已完成", "Completed"], failed: ["失败", "Failed"], interrupted: ["已中断", "Interrupted"],
  stopped: ["已停止", "Stopped"], cancelled: ["已取消", "Cancelled"], skipped: ["已跳过", "Skipped"],
};

export const delegationFinished = (status: string) => ["done", "failed", "interrupted", "stopped", "cancelled", "skipped"].includes(status);
export const delegationStatusLabel = (status: string, tr: Translate) => tr(...(statusLabels[status] || ["状态未知", "Status unknown"]));
export const delegationWorkStatus = (work: DelegationView) => work.stopped && !delegationFinished(work.status) ? "stopped" : work.status;

function append(index: Map<string, DelegationView[]>, key: string, value: DelegationView) {
  if (!key) return;
  if (!index.has(key)) index.set(key, []);
  index.get(key)!.push(value);
}

export function delegationViews({ bots = [], chats = [], tasks = [], messages = [], botDelegations = [], groupReviews = [] }: Partial<WorkspaceSnapshot>, facts?: DelegationFacts) {
  const outgoing = new Map<string, DelegationView[]>(), incoming = new Map<string, DelegationView>();
  const byBot = new Map<string, DelegationView[]>(), byTask = new Map<string, DelegationView>();
  const continuationInputs = new Set<string>();
  const views = { outgoing, incoming, byBot, byTask, continuationInputs };
  if (!botDelegations.length && !groupReviews.length) return views;
  const people = new Map(bots.map(bot => [bot.id, bot.name]));
  const threads = new Map(chats.map(chat => [chat.id, chat]));
  const rowsForTasks = facts?.tasks ?? tasks;
  const rowsForMessages = facts?.messages ?? messages;
  const jobs = new Map(rowsForTasks.map(task => [task.id, task]));
  const prompts = new Map(rowsForMessages.map(message => [message.id, message]));
  const replies = new Map(rowsForMessages.filter(message => message.taskId).map(message => [message.taskId, message]));
  const rows = [
    ...botDelegations.map(row => ({ ...row, scope: "direct" as const, mode: row.mode || "task" })),
    ...groupReviews.map(row => ({ ...row, scope: "group" as const, sourceChatId: row.chatId, childChatId: row.chatId,
      childTaskId: row.reviewTaskId, childBotId: row.reviewerId })),
  ];
  const transfers = new Map(rows.filter(row => row.mode === "handoff").map(row => [row.parentTaskId,row]));
  for (const row of rows) {
    const child = jobs.get(row.childTaskId);
    const parent = jobs.get(row.parentTaskId);
    const resume = jobs.get(row.resumeTaskId || "");
    const prompt = prompts.get(child?.messageId || "");
    const continuation = prompts.get(resume?.messageId || "");
    const forwarded = row.mode === "handoff" && row.childStatus === "done" ? transfers.get(row.childTaskId) : undefined;
    const report = forwarded ? jobs.get(forwarded.resumeTaskId || "") : child;
    const reply = replies.get(forwarded ? forwarded.resumeTaskId || "" : row.childTaskId);
    const status = forwarded ? (forwarded.stopped ? "stopped" : report?.status || "running")
      : row.childStatus || child?.status || "";
    const sourceBotId = parent?.botId || (row.scope === "group" ? row.writerId : undefined);
    const sourceChat = threads.get(row.sourceChatId);
    const work = {
      ...row,
      stopped: Boolean(row.stopped),
      targetChat: threads.get(row.childChatId),
      sourceChat, sourceBotId,
      sourceProvider: sourceBotId?.startsWith("agent:") ? sourceBotId.slice(6) : undefined,
      sourceName: people.get(sourceBotId || "") || prompt?.name,
      targetName: people.get(row.childBotId) || reply?.name,
      instruction: prompt?.text || "",
      status,
      result: status === "done" ? delegatedAnswer(reply, report && "events" in report ? report.events : undefined) : "",
      failureReason: ["failed", "interrupted"].includes(status) ? (report?.error || "") : "",
      deliveryError: parent && "deliveryError" in parent ? parent.deliveryError : deliveryError(parent?.events),
      resumeStatus: resume?.status,
      resumeError: resume?.error,
      createdAt: child?.createdAt || prompt?.createdAt,
    };
    append(outgoing, row.parentTaskId, work);
    if (child?.messageId) incoming.set(child.messageId, work);
    byTask.set(row.childTaskId, work);
    if (row.resumeTaskId) byTask.set(row.resumeTaskId, work);
    if (row.scope === "direct" && continuation?.author === "system") continuationInputs.add(continuation.id);
    append(byBot, row.childBotId, work);
  }
  return views;
}
