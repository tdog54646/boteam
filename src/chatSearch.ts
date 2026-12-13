import type { Chat, Message, Project } from "./model.ts";
// This cache lives only while the search dialog is open. Body updates replace
// a row, so the preceding text can be collected without invalidating other chats.
export function chatSearch(chats: Chat[], projects: Project[], hidden: Set<string>) {
  const active = chats.filter(chat => !chat.archived);
  const text = new WeakMap<Message, string>();
  const lower = (value: string) => (value || "").toLocaleLowerCase();
  const titles = active.map(chat => ({chat, title: lower(chat.name)}));
  const folders: [string, string[]][] = projects.map(project => [project.id, [project.name, ...project.folders].map(lower)]);
  return (query: string, messages: Message[]) => {
    const term = lower(query.trim());
    if (!term) return active;
    const matches = (value: string) => value.includes(term);
    const projects = new Set(folders.filter(([, names]) => names.some(matches)).map(([id]) => id));
    const waiting = new Set<string>();
    for (const {chat, title} of titles) {
      if (!matches(title) && !projects.has(chat.projectId || "")) waiting.add(chat.id);
    }
    for (let i = messages.length - 1; waiting.size && i >= 0; i--) {
      const row = messages[i];
      if (!row || !waiting.has(row.chatId) || hidden.has(row.id)) continue;
      let body = text.get(row);
      if (body === undefined) {
        body = lower(row.text);
        text.set(row, body);
      }
      if (matches(body)) waiting.delete(row.chatId);
    }
    return active.filter(chat => !waiting.has(chat.id));
  };
}
