import type { Bot, Channel, ChannelCall, CommandArgs, CommandName, CommandResult } from "./model.ts";
type ChannelMethod = Extract<CommandName, `channel${string}`>;
type ChannelScope = {id: string; expectedSlackRevision?: string; initialBotId?: string};
type Send = <K extends ChannelMethod>(method: K, input: CommandArgs<K>) => Promise<CommandResult<K>>;

export function invokeChannel<C extends ChannelCall<ChannelMethod>>(send: Send, call: C, scope: ChannelScope): Promise<CommandResult<C[0]>>;
export function invokeChannel(send: Send, call: ChannelCall<ChannelMethod>, scope: ChannelScope) {
  return send(call[0], {...call[1], ...scope});
}

// A channel pairing and a bot's sender permission are separate authorizations.
// Only offer a combined approval when its effect is limited to this sender.
export function pairingGrant(config: Channel, bot: Bot | undefined, sender: string) {
  const binding: {expectedBotId: string, expectedRevision?: string, grantBotId?: never, grantConnector?: never} = { expectedBotId:config.botId, expectedRevision:config.permissionRevision };
  if (!config.botId) return binding;
  if (!bot || bot.id !== config.botId || bot.paused || bot.archived || !bot.access) return null;
  const { mode, members } = bot.access;
  const connectorEnabled = bot.connectors.includes(config.id);
  const allowThisSender = mode === "allowlist" && members.some(member =>
    member.channel === config.id && member.sender === sender);
  if (connectorEnabled && (mode === "channel" || allowThisSender)) return binding;
  const firstSender = mode === "owner" && members.length === 0;
  if (!firstSender && !(mode === "allowlist" && connectorEnabled)) return null;
  return { grantBotId:bot.id, expectedRevision:config.permissionRevision, expectedAccessMode:mode,
    ...(!connectorEnabled && {grantConnector:true}) };
}
