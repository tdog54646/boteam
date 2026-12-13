import { useCallback, useEffect, useRef, useState } from "react";
import { errorText } from "./ui";

// Remember reads for this editor visit. Retain the last verified catalog within the same
// workspace/chat scope while a setting change refreshes in the background.
interface CatalogQuery<T> {
  id: string;
  binding: string;
  fallbackKey?: string | null;
  enabled: boolean;
  query: (force: boolean) => Promise<T>;
  refreshOnEntry?: boolean;
}
interface CatalogRead<T> {
  binding: string;
  data: T | null;
  pending: boolean;
  error?: string;
}

const latestByScope = new Map<string, object>();

export function useNativeCatalog<T extends object>({ id, binding, fallbackKey = binding, enabled, query, refreshOnEntry }: CatalogQuery<T>) {
  const [reads, setReads] = useState<Record<string, CatalogRead<T>>>({});
  const requests = useRef(new Map<string, {binding: string, pending: boolean}>());
  const load = useCallback(async (force = false) => {
    if (!enabled) return;
    const last = requests.current.get(id);
    if (last?.binding === binding && (!force || last.pending)) return;
    const request = { binding, pending: true };
    requests.current.set(id, request);
    function publish(data?: T | null, error?: string) {
      if (requests.current.get(id) !== request) return;
      if (data && fallbackKey) {
        if (latestByScope.size >= 64) {
          latestByScope.delete(latestByScope.keys().next().value!);
        }
        latestByScope.set(fallbackKey, data);
      }
      const pending = request.pending;
      setReads(previous => {
        const before = previous[id];
        const current = data ?? (before?.binding === binding ? before.data : null);
        return { ...previous, [id]: { binding, data: current, pending, error } };
      });
    }
    publish();
    try {
      let data = await query(force);
      if (!force && refreshOnEntry && "cached" in data && data.cached && requests.current.get(id) === request) {
        publish(data);
        data = await query(true);
      }
      request.pending = false;
      publish(data);
    } catch (error) {
      request.pending = false;
      publish(null, errorText(error));
    }
  }, [id, binding, fallbackKey, enabled, query, refreshOnEntry]);

  useEffect(() => {
    if (enabled) load();
    else if (requests.current.delete(id)) {
      setReads(previous => {
        const next = { ...previous };
        delete next[id];
        return next;
      });
    }
  }, [load, enabled, id]);
  useEffect(() => () => requests.current.clear(), []);

  const read = enabled && reads[id]?.binding === binding ? reads[id] : null;
  const isPending = enabled && (read?.pending ?? true);
  // Bindings are scoped by the caller to one catalog type.
  const fallbackData =
    isPending && !read?.error && fallbackKey ? latestByScope.get(fallbackKey) as T || null : null;
  return {
    data: read?.data ?? fallbackData,
    pending: isPending,
    error: read?.error,
    retry: enabled ? () => load(true) : undefined,
  };
}
