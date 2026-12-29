import { useEffect, useEffectEvent, useRef, useState } from "react";
import type { PanelRequest, PanelReply, SearchRequest } from "../../shared/contracts/workspace-views.mts";
import { queueRefresh } from "../../shared/workspace-updates.mts";
import type { Invoke } from "../model.ts";
import { loadPanel, searchBatch, searchMessages } from "./queries.ts";

interface Query<T> {
  key: string;
  data?: T;
  error?: string;
}

// Invalidate immediately on a changed scope. During a stream retain the last
// complete result while one refresh and at most one follow-up are in flight.
function useQuery<T>(key: string | null, version: number | string, read: (signal: AbortSignal) => Promise<T>) {
  const [value, setValue] = useState<Query<T>>();
  const refresh = useRef<(() => Promise<void>) | null>(null);
  const load = useEffectEvent(read);
  useEffect(() => {
    if (!key) {
      setValue(undefined);
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    refresh.current = queueRefresh(async () => {
      if (signal.aborted) return;
      try {
        const data = await load(signal);
        if (!signal.aborted) setValue({ key, data });
      } catch (e) {
        if (!signal.aborted) setValue({ key, error: e instanceof Error ? e.message : String(e) });
      }
    });
    return () => {
      controller.abort();
      refresh.current = null;
    };
  }, [key]);
  useEffect(() => {
    void refresh.current?.();
  }, [key, version]);
  const result = value?.key === key ? value : undefined;
  return { data: result?.data, error: result?.error, loading: !!key && !result };
}

export function usePanel<P extends PanelRequest>(invoke: Invoke, request: P | null, version: number, count?: number) {
  const key = request ? JSON.stringify(request) : null;
  return useQuery(key, JSON.stringify([version, count]), async signal => {
    const result = await loadPanel(invoke, request!, signal, count);
    return result as PanelReply<P["kind"]>;
  });
}
export function useSearch(invoke: Invoke, request: SearchRequest | null, version: number) {
  const key = request?.query.trim() ? JSON.stringify(request) : null;
  return useQuery(key, version, signal => searchMessages(invoke, request!, signal));
}

export function useMessageResults(invoke:Invoke, request:Extract<SearchRequest,{scope:"messages"}>, version:number, count:number) {
  const key = request.query.trim() ? JSON.stringify(request) : null;
  const cache = useRef<(Awaited<ReturnType<typeof searchBatch>> & {key:string|null;version:number}) | null>(null);
  return useQuery(key, JSON.stringify([version,count]), async signal => {
    const prior = cache.current;
    if (prior && prior.key === key && prior.version === version && (!prior.next || prior.hits.length >= count)) return prior;
    const more = prior && prior.key === key && prior.version === version && prior.next && prior.hits.length < count;
    const page = await searchBatch(invoke, more ? {...request,cursor:prior.next} : request, signal,
      more ? count-prior.hits.length : count);
    signal.throwIfAborted();
    const result = {key, version, next:page.next, hits:more ? prior.hits.concat(page.hits) : page.hits};
    cache.current = result;
    return result;
  });
}
