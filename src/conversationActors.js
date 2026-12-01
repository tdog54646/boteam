import { agentsById } from "../desktop/agent-catalog.mjs";

// The composer and activity views use the same participant shape for either session type.
// The ordinary agent is scoped to its chat and never enters the Bot directory.
export function conversationActors(session, { bots, accounts }) {
  if (!session) return [];
  if (session.kind === "agent") {
    const agent = agentsById[session.provider];
    if (!agent) return [];
    const account = accounts.find(item => item.id === session.accountId);
    return [{ id: session.actorId || "agent:" + agent.id, name: agent.label,
      accountId: session.accountId, cwd: session.initialProjectCwd || account?.cwd }];
  }
  return (session.members || []).map(id => bots.find(bot => bot.id === id)).filter(bot => bot && !bot.archived);
}
