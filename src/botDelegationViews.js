import { delegatedAnswer } from "../shared/turn-final-answer.mjs";

const statusLabels = {
  queued: ["排队中", "Queued"], running: ["执行中", "Running"], approval: ["等待批准", "Needs approval"],
  quota:["等待额度重置","Waiting for usage reset"], waiting_parent:["等待派工者继续","Waiting for sender"],
  done: ["已完成", "Completed"], failed: ["失败", "Failed"], interrupted: ["已中断", "Interrupted"],
  stopped: ["已停止", "Stopped"], cancelled: ["已取消", "Cancelled"], skipped: ["已跳过", "Skipped"],
};

export const delegationFinished = status => ["done", "failed", "interrupted", "stopped", "cancelled", "skipped"].includes(status);
export const delegationStatusLabel = (status, tr) => tr(...(statusLabels[status] || ["状态未知", "Status unknown"]));
export const delegationWorkStatus = work => work.stopped && !delegationFinished(work.status) ? "stopped" : work.status;

function append(index, key, value) {
  if (!key) return;
  if (!index.has(key)) index.set(key, []);
  index.get(key).push(value);
}

export function delegationViews({ bots = [], chats = [], tasks = [], messages = [], botDelegations = [], groupReviews = [] }) {
  const outgoing = new Map(), incoming = new Map(), byBot = new Map(), byTask = new Map();
  const continuationInputs = new Set();
  const views = { outgoing, incoming, byBot, byTask, continuationInputs };
  if (!botDelegations.length && !groupReviews.length) return views;
  const people = new Map(bots.map(bot => [bot.id, bot.name]));
  const threads = new Map(chats.map(chat => [chat.id, chat]));
  const jobs = new Map(tasks.map(task => [task.id, task]));
  const prompts = new Map(messages.map(message => [message.id, message]));
  const replies = new Map(messages.filter(message => message.taskId).map(message => [message.taskId, message]));
  const rows = [
    ...botDelegations.map(row => ({ ...row, scope: "direct", mode: row.mode || "task" })),
    ...groupReviews.map(row => ({ ...row, scope: "group", sourceChatId: row.chatId, childChatId: row.chatId,
      childTaskId: row.reviewTaskId, childBotId: row.reviewerId })),
  ];
  for (const row of rows) {
    const child = jobs.get(row.childTaskId);
    const parent = jobs.get(row.parentTaskId);
    const resume = jobs.get(row.resumeTaskId);
    const prompt = prompts.get(child?.messageId);
    const continuation = prompts.get(resume?.messageId);
    const reply = replies.get(row.childTaskId);
    const status = row.childStatus || child?.status;
    const sourceBotId = parent?.botId || row.writerId;
    const sourceChat = threads.get(row.sourceChatId);
    const work = {
      ...row,
      stopped: Boolean(row.stopped),
      targetChat: threads.get(row.childChatId),
      sourceChat, sourceBotId,
      sourceProvider: sourceBotId?.startsWith("agent:") ? sourceBotId.slice(6) : undefined,
      sourceName: people.get(sourceBotId) || prompt?.name,
      targetName: people.get(row.childBotId) || reply?.name,
      instruction: prompt?.text || "",
      status,
      result: status === "done" ? delegatedAnswer(reply, child?.events) : "",
      failureReason: ["failed", "interrupted"].includes(status) ? (child?.error || "") : "",
      deliveryError: parent?.events?.findLast(event => /^无法(?:交付派工结果|续办委派)[：:]/.test(event?.text))?.text || "",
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
