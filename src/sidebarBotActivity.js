import { delegationWorkStatus } from "./botDelegationViews.js";

const priority = { queued: 1, approval: 2, running: 3 };

function record(index, id, status) {
  if ((priority[index.get(id)] || 0) < priority[status]) index.set(id,status);
}

export function sidebarBotActivity({ chats, tasks, messages }, delegation) {
  const byBot = new Map(), byChat = new Map(), previews = new Map(), limits = new Map();
  const visible = new Map(chats.filter(chat => !chat.archived).map(chat => [chat.id,chat]));
  const owners = new Map(tasks.map(task => [task.id,task.botId]));
  for (const task of tasks) {
    const chat = visible.get(task.chatId);
    if (!chat) continue;
    const work = delegation.byTask.get(task.id);
    const assigned = work?.childTaskId === task.id;
    const status = assigned ? delegationWorkStatus(work) : task.status;
    if (status === "quota" && task.usageLimit?.resetsAt && task.usageLimit.resetsAt +
      (task.usageLimit.automatic ? 600_000 : 0) > Date.now() && (assigned || chat.homeBotId===task.botId || chat.sideBotId===task.botId)) {
      const prior = limits.get(task.botId);
      if (!prior || task.usageLimit.resetsAt < prior.resetsAt)
        limits.set(task.botId,{...task.usageLimit,chatId:chat.id,taskId:task.id});
    }
    if (!Object.hasOwn(priority,status)) continue;
    record(byChat,chat.id,status);
    if (assigned || chat.homeBotId === task.botId || chat.sideBotId === task.botId)
      record(byBot,task.botId,status);
  }
  for (const message of messages) {
    if (message.author !== "bot" || !message.text) continue;
    const chat = visible.get(message.chatId);
    const id = chat?.homeBotId || chat?.sideBotId;
    if (id && owners.get(message.taskId) === id)
      previews.set(id,message.text.slice(0,180).replace(/\s+/gu," ").trim());
  }
  return { byBot, byChat, previews, limits };
}
