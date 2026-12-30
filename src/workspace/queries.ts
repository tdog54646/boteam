import type { PanelRequest, PanelResult, SearchHit, SearchRequest } from "../../shared/contracts/workspace-views.mts";
import type { Invoke } from "../model.ts";
import { validMessages, validTasks } from "./viewState.ts";

function cursorSet() {
  const seen = new Set<string>();
  return (cursor: string | null) => {
    if (cursor === null) return null;
    if (!cursor || typeof cursor !== "string" || seen.has(cursor)) throw new Error("读取位置已过期，请重试。");
    seen.add(cursor);
    return cursor;
  };
}

// One bounded read per IPC turn. Rapid typing or navigation stops the old
// query between batches, even if every batch before the last one was empty.
export async function searchMessages(invoke: Invoke, request: SearchRequest, signal: AbortSignal) {
  return (await searchBatch(invoke,request,signal,Infinity)).hits;
}

export async function searchBatch(invoke:Invoke, request:SearchRequest, signal:AbortSignal, limit:number) {
  const hits: SearchHit[] = [],
    advance = cursorSet();
  let cursor = request.cursor;
  if (cursor) advance(cursor);
  do {
    signal.throwIfAborted();
    const page = await invoke("findMessages", { ...request, cursor });
    signal.throwIfAborted();
    if (!Array.isArray(page.hits)) throw new Error("搜索结果不完整，请重试。");
    for (const hit of page.hits) {
      if (
        !hit ||
        typeof hit.chatId !== "string" ||
        !hit.chatId ||
        typeof hit.messageId !== "string" ||
        !hit.messageId ||
        (request.scope === "chat" && hit.chatId !== request.chatId)
      )
        throw new Error("聊天已切换。");
      if (request.scope === "messages") {
        const detail = hit.detail;
        if (!detail || typeof detail.name !== "string" || typeof detail.author !== "string" ||
            typeof detail.createdAt !== "string" || !detail.snippet ||
            typeof detail.snippet.before !== "string" || typeof detail.snippet.match !== "string" ||
            typeof detail.snippet.after !== "string") throw new Error("消息片段不完整。");
      }
      hits.push(hit);
    }
    cursor = advance(page.next) ?? undefined;
  } while (cursor && hits.length < limit);
  return {hits,next:cursor};
}

function validPanel(request: PanelRequest, result: PanelResult) {
  if (!result || request.kind !== result.kind) return false;
  switch (result.kind) {
    case "side": {
      const t = result.thread;
      return (
        request.kind === "side" &&
        t?.parentId === request.parentId &&
        t.botId === request.botId &&
        t.accountId === request.accountId &&
        t.chatId === request.chatId &&
        validMessages(t.messages, t.chatId) &&
        validTasks(t.tasks, t.chatId)
      );
    }
    case "turns":
      return Array.isArray(result.turns) && result.turns.every(id => typeof id === "string" && id);
    case "prompts":
      return (
        Array.isArray(result.prompts) && result.prompts.every(p => typeof p?.id === "string" && typeof p.text === "string")
      );
    case "preview":
    case "chatPreview":
      return typeof result.text === "string";
    case "bot":
      return Array.isArray(result.agents) && Array.isArray(result.previews);
    case "files":
      return Array.isArray(result.files) && result.files.every(f => typeof f?.id === "string" && typeof f.name === "string");
    case "sources":
      return (
        Array.isArray(result.sources) && result.sources.every(s => typeof s?.id === "string" && typeof s.title === "string")
      );
    case "runs":
      return Array.isArray(result.runs) && result.runs.every(r => typeof r?.id === "string" && typeof r.text === "string");
    default:
      return false;
  }
}

export async function loadPanel(invoke: Invoke, request: PanelRequest, signal: AbortSignal, count = Infinity) {
  const advance = cursorSet();
  async function read(input: PanelRequest) {
    signal.throwIfAborted();
    const response: PanelResult = await invoke("readPanel", input);
    signal.throwIfAborted();
    if (!validPanel(request, response)) throw new Error("面板数据不完整，请重试。");
    return response;
  }
  const result = await read(request);
  if (!("next" in result)) return result;
  const sourceRows = result.kind === "sources" ? [result.sources] : [];
  const threads = result.kind === "side" ? [result.thread] : [];
  let size = result.kind === "runs" ? result.runs.length : result.kind === "side" ? result.thread.messages.length : 0;
  let next = advance(result.next);
  while (next && size < count) {
    const page = await read({ ...request, cursor: next } as PanelRequest);
    if (!("next" in page)) throw new Error("面板数据不完整，请重试。");
    if (result.kind === "side" && page.kind === "side") {
      threads.push(page.thread);
      size += page.thread.messages.length;
    } else if (result.kind === "turns" && page.kind === "turns") result.turns.push(...page.turns);
    else if (result.kind === "files" && page.kind === "files") result.files.push(...page.files);
    else if (result.kind === "sources" && page.kind === "sources") sourceRows.push(page.sources);
    else if (result.kind === "runs" && page.kind === "runs") {
      result.runs.push(...page.runs);
      size += page.runs.length;
    }
    next = advance(page.next);
  }
  result.next = next;
  if (result.kind === "side" && threads.length > 1) {
    threads.reverse();
    const tasks = new Map(threads.flatMap(c => c.tasks).map(t => [t.id, t]));
    result.thread = { ...result.thread, messages: threads.flatMap(c => c.messages), tasks: [...tasks.values()] };
  }
  if (result.kind === "sources") {
    // Within each batch the public order is newest first. Rebuild insertion
    // order across batches before applying the last reference to each URL.
    if (sourceRows.length > 1) {
      const sources = new Map(sourceRows.flatMap(rows => rows.reverse()).map(s => [s.id, s]));
      result.sources = [...sources.values()].reverse();
    }
  }
  return result;
}
