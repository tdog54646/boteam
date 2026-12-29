import type { SearchHit } from "../shared/contracts/workspace-views.mts";
import type { Chat, Message, Project } from "./model.ts";
import { lower, messageMatches } from "../shared/message-search.mts";
export { messageMatches } from "../shared/message-search.mts";

// This cache lives only while the search dialog is open. Body updates replace
// a row, so the preceding text can be collected without invalidating other chats.
export function chatSearch(chats: Chat[], projects: Project[], hidden: Set<string>, includeArchived = false) {
  const active = chats.filter(chat => includeArchived || !chat.archived);
  const matchesMessage = messageMatches();
  const titles = active.map(chat => ({chat, title: lower(chat.name)}));
  const folders: [string, string[]][] = projects.map(project => [project.id, [project.name, ...project.folders].map(lower)]);
  return (query: string, messages: Message[], hits?: Map<string, string>, remote?: SearchHit[]) => {
    hits?.clear();
    const term = lower(query.trim());
    if (!term) return active;
    const matches = (value: string) => value.includes(term);
    const projects = new Set(folders.filter(([, names]) => names.some(matches)).map(([id]) => id));
    const waiting = new Set<string>();
    for (const {chat, title} of titles) {
      if (!matches(title) && !projects.has(chat.projectId || "")) waiting.add(chat.id);
    }
    if (remote) {
      for (const hit of remote) if (!hidden.has(hit.messageId) && waiting.delete(hit.chatId))
        hits?.set(hit.chatId,hit.messageId);
    } else for (let i = messages.length - 1; waiting.size && i >= 0; i--) {
      const row = messages[i];
      if (!row || !waiting.has(row.chatId) || hidden.has(row.id)) continue;
      if (matchesMessage(row, term)) {
        waiting.delete(row.chatId);
        hits?.set(row.chatId, row.id);
      }
    }
    return active.filter(chat => !waiting.has(chat.id));
  };
}
