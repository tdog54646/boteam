import type { Bot, Chat } from "./model.ts";
// A group's list follows its current members across their chats, including each member's Home.
export interface GroupFilter { botIds: string[], chatIds: string[], needsYou: boolean }

export function groupItemView(group: Chat, bots: Bot[], chats: Chat[], filter: GroupFilter) {
  const members = bots.filter(bot => !bot.archived && group.members.includes(bot.id));
  const selected = members.filter(bot => filter.botIds.includes(bot.id));
  const all = members.flatMap(bot => bot.items || []);
  const sourceIds = new Set(all.map(item => item.chatId).filter(Boolean));
  const sources = chats.filter(chat => sourceIds.has(chat.id));
  const selectedChats = sources.filter(chat => filter.chatIds.includes(chat.id));
  const items = all.filter(item =>
    (!selected.length || selected.some(bot => bot.id === item.botId)) &&
    (!selectedChats.length || selectedChats.some(chat => chat.id === item.chatId)) &&
    (!filter.needsYou || (item.storedStatus || item.status) === "needs_you"));
  return {members,all,sources,items,active:!!(selected.length || selectedChats.length || filter.needsYou)};
}
