import type { WorkspaceSnapshot } from "./model.ts";
import { agentsById } from "../shared/agent-catalog.mts";

export function availableBots({ bots, accounts, agentSettings }: Pick<WorkspaceSnapshot, "accounts" | "bots" | "agentSettings">, { requireChat = false } = {}) {
  const providers = new Map(accounts.map(account => [account.id, account.provider]));
  return bots.filter(bot => {
    const provider = providers.get(bot.accountId);
    return !bot.archived && !bot.paused && provider && agentSettings?.agents?.[provider]?.enabled !== false &&
      (!requireChat || agentsById[provider]?.chat === true);
  });
}
