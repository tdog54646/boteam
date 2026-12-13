// A renderer can write before it receives another window's storage event.
// Never serialize unrelated chats from the renderer's in-memory snapshot.
import { isRecord, isSafeInteger } from "../shared/guards.mts";

export function draftStorage(name: string, { sessionFallback = false } = {}) {
  const prefix = name + ":";
  let last = 0;
  function legacy(): Record<string, unknown> {
    const raw = localStorage.getItem(name) ?? (sessionFallback ? sessionStorage.getItem(name) : null);
    try {
      const value: unknown = JSON.parse(raw || "null");
      if (isRecord(value)) return value;
    } catch { /* Ignore malformed legacy data. */ }
    return {};
  }
  function read(scope: string): {at: number, value: unknown} | null | undefined {
    const raw = localStorage.getItem(prefix + scope);
    if (raw == null) return;
    try {
      const row: unknown = JSON.parse(raw);
      if (!isRecord(row)) return null;
      return { at: isSafeInteger(row.at) ? row.at : 0, value: row.value };
    } catch { return null; }
  }
  function write(scope: string, value: unknown) {
    if (value == null && localStorage.getItem(name) == null) {
      localStorage.removeItem(prefix + scope);
      return;
    }
    // Preserve LRU order across reloads, including edits in the same millisecond.
    last = Math.max(last + 1, Date.now() * 1000);
    localStorage.setItem(prefix + scope, JSON.stringify({ at: last, value }));
  }
  function all(): [string, unknown][] {
    const old = legacy();
    const rows = new Map(Object.entries(old).map(([scope, value]) => [scope, { at: 0, value }]));
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key?.startsWith(prefix)) continue;
      const scope = key.slice(prefix.length);
      const row = read(scope);
      if (row) last = Math.max(last, row.at);
      if (row?.value != null) rows.set(scope, row);
      else rows.delete(scope);
    }
    // A partial migration is retryable. Keep the original until every entry
    // has its own key, and prefer any edits already written by another window.
    if (Object.keys(old).length) {
      try {
        for (const [scope, value] of Object.entries(old)) {
          if (read(scope) === undefined) write(scope, value);
        }
        localStorage.removeItem(name);
        if (sessionFallback) sessionStorage.removeItem(name);
      } catch { /* Storage can be full or read-only. */ }
    }
    return [...rows].sort((a, b) => a[1].at - b[1].at).map(([scope, row]) => [scope, row.value]);
  }
  return {
    all, write,
    get(scope: string) {
      const row = read(scope);
      if (row !== undefined) return row?.value;
      const old = legacy();
      return Object.hasOwn(old, scope) ? old[scope] : undefined;
    },
    matches: (key: string | null) => key === null || key === name || key.startsWith(prefix),
    scopeFor: (key: string | null) => key?.startsWith(prefix) ? key.slice(prefix.length) : null,
  };
}
