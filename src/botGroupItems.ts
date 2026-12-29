import { itemAttention } from "./inbox.ts";
import type { Bot, Chat } from "./model.ts";
// Group home starts in the current chat. The all-sources view follows current members across their chats.
export interface GroupFilter { scope?: "group" | "all", botIds: string[], chatIds: string[], needsYou: boolean }

export function groupItemView(group: Chat, bots: Bot[], chats: Chat[], filter: GroupFilter, now = Date.now()) {
  const members = bots.filter(bot => !bot.archived && group.members.includes(bot.id));
  const selected = members.filter(bot => filter.botIds.includes(bot.id));
  const all = members.flatMap(bot => bot.items || []);
  const sourceIds = new Set(all.map(item => item.chatId).filter(Boolean));
  if (group.id) sourceIds.add(group.id);
  const sources = chats.filter(chat => sourceIds.has(chat.id));
  const selectedChats = filter.scope === "group" ? [group] : sources.filter(chat => filter.chatIds.includes(chat.id));
  const items = all.filter(item =>
    (!selected.length || selected.some(bot => bot.id === item.botId)) &&
    (!selectedChats.length || selectedChats.some(chat => chat.id === item.chatId)) &&
    (!filter.needsYou || itemAttention(item,now)));
  const requestMembers = selectedChats.length && !selectedChats.some(chat => chat.id === group.id)
    ? [] : (selected.length ? selected : members).map(member => member.id);
  return {members,all,sources,items,requestMembers,active:!!(selected.length || filter.scope === "all" || filter.chatIds.length || filter.needsYou)};
}
