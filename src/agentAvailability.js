import { agentsById } from "../desktop/agent-catalog.mjs";

export function availableBots({ bots, accounts, agentSettings }, { requireChat = false } = {}) {
  const providers = new Map(accounts.map(account => [account.id, account.provider]));
  return bots.filter(bot => {
    const provider = providers.get(bot.accountId);
    return !bot.archived && !bot.paused && provider && agentSettings?.agents?.[provider]?.enabled !== false &&
      (!requireChat || agentsById[provider]?.chat === true);
  });
}
