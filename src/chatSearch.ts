import type { Chat, Message, Project } from "./model.ts";
const lower = (value: string) => (value || "").toLocaleLowerCase();

// Match both stored text and common inline formatting, without parsing every
// Markdown document in the workspace or mounting the corresponding rows.
export function messageMatches() {
  const cache = new WeakMap<Message, { raw: string; plain?: string }>();
  return (row: Message, term: string) => {
    let text = cache.get(row);
    if (!text) {
      text = { raw: lower(row.text) };
      cache.set(row, text);
    }
    if (text.raw.includes(term)) return true;
    if (row.author !== "bot") return false;
    text.plain ??= text.raw.replace(/\[([^\]\n]{1,512})\]\([^()\n]{1,2048}\)/gu, "$1")
      .replace(/\*\*|__|~~|\x60+/gu, "").replace(/\s+/gu, " ");
    return text.plain.includes(term);
  };
}

// This cache lives only while the search dialog is open. Body updates replace
// a row, so the preceding text can be collected without invalidating other chats.
export function chatSearch(chats: Chat[], projects: Project[], hidden: Set<string>) {
  const active = chats.filter(chat => !chat.archived);
  const matchesMessage = messageMatches();
  const titles = active.map(chat => ({chat, title: lower(chat.name)}));
  const folders: [string, string[]][] = projects.map(project => [project.id, [project.name, ...project.folders].map(lower)]);
  return (query: string, messages: Message[], hits?: Map<string, string>) => {
    hits?.clear();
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
      if (matchesMessage(row, term)) {
        waiting.delete(row.chatId);
        hits?.set(row.chatId, row.id);
      }
    }
    return active.filter(chat => !waiting.has(chat.id));
  };
}
