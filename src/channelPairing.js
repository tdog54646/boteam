// A channel pairing and a bot's sender permission are separate authorizations.
// Only offer a combined approval when its effect is limited to this sender.
export function pairingGrant(config, bot, sender) {
  const binding = { expectedBotId:config.botId, expectedRevision:config.permissionRevision };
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
