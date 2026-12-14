import type { WorkspaceSnapshot } from "../model.ts";

export const schedulePrefix = "schedule:";
// Validate saved navigation without importing the scheduler UI and templates.
export const schedulePresetIds = ["reading", "prices", "concerts", "weekend", "meals", "spending"] as const;
export const scheduleCreatePages = ["schedule:new", ...schedulePresetIds.map(id => "schedule:new:" + id)];
export const channelChatPrefix = "channel-chat:";
export const botSettingsPrefix = "bot-settings:";
export const homeKey = "home:agent";
const previousPages = new Map([["channel-chats", "channels"], ["accounts", "local-accounts"], ["usage", "local-accounts"]]);
export const normalizePage = (id: string) => previousPages.get(id) || id;
export const chatIdForPage = (page: string) => page.startsWith(channelChatPrefix) ? page.slice(channelChatPrefix.length) : page;

export function accessiblePages(snapshot: WorkspaceSnapshot, builtIn: Set<string>, drafts: Set<string>, saved: Set<string>) {
  const channels = new Set(snapshot.channels.flatMap(channel => (channel.chats || []).map(chat => chat.id)));
  return new Set([...builtIn, ...drafts, ...saved,
    ...snapshot.chats.filter(chat => !chat.archived && channels.has(chat.id)).map(chat => channelChatPrefix + chat.id),
    ...snapshot.schedules.map(job => schedulePrefix + job.id),
    ...snapshot.bots.filter(bot => !bot.archived).map(bot => botSettingsPrefix + bot.id),
  ]);
}

// Remove retired destinations while preserving the cursor and forward history.
export function reconcileTrail(previous: string[], position: number, accessible: Set<string>) {
  const current = previous[position] || "home";
  const pages = previous.filter(id => accessible.has(id));
  if (pages.length === previous.length) return { pages: previous, index: position };
  let index = previous.slice(0, position + 1).filter(id => accessible.has(id)).length - 1;
  if (!accessible.has(current)) {
    let fallback = pages[index] || "home";
    if (current.startsWith(channelChatPrefix)) fallback = "channels";
    if (current.startsWith(schedulePrefix)) fallback = "schedules";
    if (pages[index] !== fallback) pages.splice(++index, 0, fallback);
  }
  return { pages, index: Math.max(0, index) };
}
