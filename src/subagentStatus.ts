import type { AgentTask } from "../shared/contracts/workspace-views.mts";
import type { Account, Labels, Participant, SubagentInfo, Translate } from "./model.ts";
import { hasKey } from "../shared/guards.mts";

interface ActiveSubagent extends SubagentInfo {
  botId: string;
  key: string;
  recencyAtMs: number;
  botName?: string;
  provider?: string;
}
export type Subagent = ReturnType<typeof listSubagents>[number];

const labels = {
  pendingInit: ["等待启动", "Starting"],
  running: ["运行中", "Running"],
  dispatched: ["已派发", "Dispatched"],
  unconfirmed: ["状态待确认", "Unconfirmed"],
  completed: ["已完成", "Completed"],
  interrupted: ["已中断", "Interrupted"],
  errored: ["失败", "Failed"],
  shutdown: ["已关闭", "Closed"],
  notFound: ["未找到", "Not found"],
} satisfies Labels;

export const activeAgentStates = new Set(["pendingInit", "running"]);
export const isAgentStatus = (status: string) => hasKey(labels, status);
export const subagentKey = (botId: string, agentId: string) => JSON.stringify([botId, agentId]);

export function agentStatusLabel(status: string, tr: Translate) {
  return isAgentStatus(status) ? tr(...labels[status]) : status;
}

export const finishedAgentStates = new Set(["completed", "interrupted", "errored", "shutdown", "notFound"]);
const afterParent: Record<string, string> = { done: "unconfirmed", interrupted: "interrupted", failed: "errored" };

export function listSubagents(chatId: string | undefined | null, tasks: AgentTask[], bots: Participant[], accounts: Account[]) {
  const agents = new Map<string, ActiveSubagent>();
  if (!chatId) return [];
  const botNames = new Map(bots.map((bot) => [bot.id, bot.name]));
  const providers = new Map(accounts.map((account) => [account.id, account.provider]));
  for (const task of tasks) {
    if (task.chatId !== chatId) continue;
    for (const { agent, observedAt } of task.events || []) {
      if (!agent?.id || !isAgentStatus(agent.status)) continue;
      const key = subagentKey(task.botId, agent.id);
      const previous = agents.get(key);
      const status = activeAgentStates.has(agent.status) ? afterParent[task.status] || agent.status : agent.status;
      agents.set(key, {
        ...previous,
        ...agent,
        key,
        status,
        botId: task.botId,
        recencyAtMs: Number.isFinite(observedAt) ? observedAt! : Date.parse(task.createdAt) || 0,
        botName: botNames.get(task.botId),
        provider: providers.get(task.accountId) || previous?.provider,
      });
    }
  }
  return [...agents.values()]
    .map((agent, index) => ({
      ...agent,
      name: agent.name || "子智能体 " + (index + 1),
      avatarSeed: agent.nativeThreadId || agent.id,
    }))
    .sort((a, b) => b.recencyAtMs - a.recencyAtMs);
}
