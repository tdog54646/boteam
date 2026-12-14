import type { Bot, Participant, Session, Task, WorkspaceSnapshot } from "./model.ts";
import { agentsById } from "../shared/agent-catalog.mts";
import { availableBots } from "./agentAvailability.ts";

// The composer and activity views use the same participant shape for either session type.
// The ordinary agent is scoped to its chat and never enters the Bot directory.
export function conversationActors(session: Session | null | undefined, { bots, accounts }: Pick<WorkspaceSnapshot, "bots" | "accounts">): Participant[] {
  if (!session) return [];
  if (session.kind === "agent") {
    const agent = agentsById[session.provider || ""];
    if (!agent) return [];
    const account = accounts.find(item => item.id === session.accountId);
    return [{ id: session.actorId || "agent:" + agent.id, name: agent.label,
      accountId: session.accountId, cwd: session.initialProjectCwd || account?.cwd }];
  }
  return (session.members || []).map(id => bots.find(bot => bot.id === id)).filter((bot): bot is Bot => !!bot && !bot.archived);
}

export function mentionAudience(session: Session, state: WorkspaceSnapshot) {
  const ownerId = session.channelBotId || session.homeBotId || session.sideBotId ||
    (session.kind === "direct" ? session.members?.[0] : null);
  const owner = state.bots.find(bot => bot.id === ownerId);
  const candidates = availableBots(state, { requireChat:true }).filter(bot => bot.id !== session.channelBotId);
  if (session.kind !== "group" || ownerId) return { owner, candidates, groupMembers:[] };
  const byId = new Map(candidates.map(bot => [bot.id,bot]));
  const groupMembers = [...session.members.map(id => byId.get(id)).filter(bot => bot != null),...(session.peerMembers || [])];
  const roster = new Set(session.members);
  return { owner, candidates:[...groupMembers, ...candidates.filter(bot => !roster.has(bot.id))], groupMembers };
}

// Turn authors can include invited Bots even though the original roster is unchanged.
export function conversationSpeakers(session: Session | null | undefined, actors: Participant[], bots: Bot[], tasks: Pick<Task,'chatId'|'botId'>[]) {
  if (!session) return actors;
  const guests = new Set(tasks.filter(task => task.chatId === session.id).map(task => task.botId));
  for (const actor of actors) guests.delete(actor.id);
  return [...actors, ...bots.filter(bot => guests.has(bot.id))];
}
