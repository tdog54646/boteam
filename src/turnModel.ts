import type { Chat, Message, Segment, SubagentEntry, Task, TaskEvent } from "./model.ts";
import { isMetaTaskEvent, turnTailSegment } from "../shared/turn-final-answer.mts";
import { classifyPreviewFile, fileBasename, parseFileReference } from "../shared/file-preview-rules.mts";
import { subagentKey, type Subagent } from "./subagentStatus.ts";


export interface ToolEvent extends TaskEvent {
  kind: string;
  category: string;
  title: string;
  status: string;
}
export interface TurnFile { path: string, action: string | null }
export type SubagentBatch = [Subagent, ...Subagent[]];
type ActivityBlock = {type: "tools", events: ToolEvent[]} | {type: "agents", agents: SubagentBatch};
export type TimelineBlock = (ActivityBlock | {type: "commentary", text: string}) & {key: string};
export interface PromptLocation { id: string, text: string, reply: number | null, slot: number }

const richKinds = new Set([
  "markdown", "html", "svg", "image", "pdf", "spreadsheet", "docx", "pptx", "ipynb", "tex", "mermaid", "audio", "video",
]);
const categories = new Map(Object.entries({
  command: "command", webSearch: "web", fileChange: "edit", read: "read", list: "read",
  image: "read", search: "search", loadedTool: "loaded",
}));

// Archived CLI events can predate structured kinds, paths and titles.
export function normalizeToolEvent(ev: TaskEvent | string = {}): ToolEvent {
  if (typeof ev === "string") ev = { text: ev };
  const { files, filePath: originalPath, ...details } = ev;
  const text = String(ev.text || "").trim();
  const url = ev.url || ev.source?.url;
  const query = ev.query || ev.source?.title;
  const result: TaskEvent & {status: string} = { ...details, status: ev.status || "completed" };
  if (Array.isArray(files)) result.files = files.filter(f => typeof f?.path === "string" && f.path).map(f => ({
    ...f, kind: f.kind || (f.mode === "delete" ? "deleted" : f.mode === "add" ? "created" : "modified"),
  }));
  // A batch can include its first path as a summary. Keep every file reachable.
  const single = result.files?.length === 1 ? result.files[0] : undefined;
  const filePath = result.files?.length
    ? single?.kind !== "deleted" && single?.path
    : originalPath || ev.path;
  if (typeof filePath === "string" && filePath) result.filePath = filePath;
  if (ev.kind && ev.kind !== "meta") {
    const title = ev.kind === "webSearch"
      ? query || url ? "已搜索网页：" + (query || url) : ev.title || ev.text || "搜索网页"
      : ev.title || ev.text || ev.label || "工具调用";
    return { ...result, kind: ev.kind, category: ev.category || categories.get(ev.kind) || "mcp", title,
      ...(url && { url }), ...(query && { query }) };
  }
  if (/^(?:执行命令 · |运行命令$|运行了命令|等待权限确认 · 运行命令)/.test(text)) {
    const command = text.startsWith("执行命令 · ") && text.replace(/^执行命令\s*·\s*/, "").trim();
    return { ...result, kind: "command", category: "command", title: command || text,
      ...(command && { command }), status: text.startsWith("等待权限确认") ? "failed" : result.status };
  }
  if (/^(?:搜索网页$|网页搜索|已搜索网页|读取网页)/.test(text)) {
    const target = text.replace(/^(?:网页搜索\s*·\s*|已搜索网页：?\s*|读取网页：?\s*|搜索网页)/, "").trim();
    const link = url || (/^https?:\/\//i.test(target) && target);
    const term = query || (!link && target);
    return { ...result, kind: "webSearch", category: "web",
      title: term ? "已搜索网页：" + term : link ? "读取网页：" + link : text,
      ...(link && { url: link }), ...(term && { query: term }) };
  }
  if (/^(?:文件变更|写入文件$|编辑文件$|创建文件|修改文件)/.test(text))
    return { ...result, kind: "fileChange", category: "edit", title: text };
  if (/^(?:读取|查看|列出|搜索|查找)/.test(text)) {
    const kind = /^(?:搜索|查找)/.test(text) ? "search" : "read";
    return { ...result, kind, category: kind, title: text };
  }
  return { ...result, kind: "toolCall", category: ev.category || "mcp", title: text || "工具调用" };
}

function turnFiles(events: ToolEvent[], answer?: string) {
  const knownFiles = new Set<string>(), changed = new Map<string, TurnFile>();
  for (const event of events) {
    if (event.filePath) knownFiles.add(event.filePath);
    if (!Array.isArray(event.files)) continue;
    for (const { path, kind } of event.files) {
      if (!path) continue;
      knownFiles.add(path);
      if (event.kind !== "fileChange") continue;
      if (kind === "deleted") changed.delete(path);
      else changed.set(path, { path, action: kind || "modified" });
    }
  }
  const outputFiles = [...changed.values()].slice(0, 6);
  if (answer && outputFiles.length < 6) {
    const names = new Set(outputFiles.map(file => fileBasename(file.path)));
    for (const [, href] of answer.matchAll(/(?<!!)\[[^[\]]*\]\(([^)\s]+)\)/g)) {
      if (!href) continue;
      const file = parseFileReference(href);
      if (!file || file.line != null || !richKinds.has(classifyPreviewFile(file.path).previewKind)) continue;
      const name = fileBasename(file.path);
      if (names.has(name)) continue;
      names.add(name);
      outputFiles.push({ path: file.path, action: null });
      if (outputFiles.length === 6) break;
    }
  }
  return { knownFiles: knownFiles.size ? knownFiles : undefined, outputFiles, totalChangedFiles: changed.size };
}

export function buildTurnModel(message: Message | null | undefined, task: Task | null | undefined, agentsByKey: Map<string, Subagent>) {
  const isRunning = ["queued", "running", "approval"].includes(task?.status || "");
  // Segment indices count blank entries too. Hide them only after locating tool boundaries.
  const segments = Array.isArray(message?.segments) && message.segments.length
    ? message.segments : message?.text?.trim() ? [{ id: "seg-0", text: message.text }] : [];
  const agents = new Map<string, Subagent>(), buckets = new Map<number, ActivityBlock[]>(), allToolEvents: ToolEvent[] = [];
  let lastToolBoundary = -1;
  for (const event of task?.events || []) {
    if (!event || isMetaTaskEvent(event)) continue;
    const agent = event.agent && agentsByKey.get(subagentKey(task!.botId, event.agent.id));
    if (event.agent && (!agent || agents.has(agent.id))) continue;
    const slot = Number.isInteger(event.segment) ? Math.min(segments.length, Math.max(0, event.segment!)) : 0;
    lastToolBoundary = Math.max(lastToolBoundary, slot);
    if (!buckets.has(slot)) buckets.set(slot, []);
    const blocks = buckets.get(slot)!;
    const last = blocks.at(-1);
    if (agent) {
      agents.set(agent.id, agent);
      if (last?.type === "agents" && last.agents[0].status === agent.status) last.agents.push(agent);
      else blocks.push({ type: "agents", agents: [agent] });
    } else {
      const tool = normalizeToolEvent(event);
      allToolEvents.push(tool);
      if (last?.type === "tools") last.events.push(tool);
      else blocks.push({ type: "tools", events: [tool] });
    }
  }
  const finalSegment: Segment | null = turnTailSegment(segments, lastToolBoundary);
  const timelineBlocks: TimelineBlock[] = [];
  for (let slot = 0; slot <= segments.length; slot++) {
    for (const block of buckets.get(slot) || []) {
      timelineBlocks.push({ ...block, key: `b-${slot}-${timelineBlocks.length}` });
    }
    const part = segments[slot];
    if (part !== finalSegment && typeof part?.text === "string" && part.text.trim())
      timelineBlocks.push({ type: "commentary", key: "seg-" + slot, text: part.text });
  }
  return { isRunning, timelineBlocks, finalSegment, resolvedAgents: [...agents.values()], allToolEvents,
    ...turnFiles(allToolEvents, finalSegment?.text) };
}

function isReportSignoff(text: string, reportText: string) {
  const trimmed = String(text || "").trim();
  if (!trimmed || trimmed.length > 220) return false;
  if (reportText && reportText.length < trimmed.length * 2) return false;
  return /send_message|(?:已|已经).*(?:通过|将|把|完成).*(?:发送|回报|返回|提交|汇报|转交)/i.test(trimmed);
}

export function buildSubagentTurns(entries: SubagentEntry[], agentRunning: boolean) {
  const turns: {id: string, userEntry: SubagentEntry | null, items: SubagentEntry[]}[] = [];
  for (const entry of entries || []) {
    if (!entry) continue;
    if (entry.role === "user") turns.push({ id: entry.id, userEntry: entry, items: [] });
    else {
      if (!turns.length) turns.push({ id: "turn-0", userEntry: null, items: [] });
      turns.at(-1)!.items.push(entry);
    }
  }
  return turns.map((turn, index) => {
    const isLastTurn = index === turns.length - 1;
    const turnRunning = isLastTurn && agentRunning;
    const items = turn.items.filter((item, i, all) => {
      const next = all[i + 1];
      return !(item.role === "activity" && item.text === "发送消息"
        && next?.role === "assistant" && String(next.id).includes(":report:"));
    });
    const lastActivity = items.findLastIndex(item => item.role === "activity");
    const timelineBlocks: TimelineBlock[] = [], allToolEvents: ToolEvent[] = [], finals: SubagentEntry[] = [];
    for (const [i, item] of items.entries()) {
      if (item.role === "activity") {
        const event = normalizeToolEvent({ callId: item.id, text: item.text, ...item.meta,
          status: turnRunning && i === items.length - 1 ? "running" : item.meta?.status || "completed" });
        allToolEvents.push(event);
        const last = timelineBlocks.at(-1);
        if (last?.type === "tools") last.events.push(event);
        else timelineBlocks.push({ type: "tools", key: `${turn.id}-tools-${timelineBlocks.length}`, events: [event] });
      } else if (item.role === "assistant") {
        if (i < lastActivity) timelineBlocks.push({ type: "commentary", key: item.id, text: item.text });
        else finals.push(item);
      }
    }
    const report = finals.find(entry => String(entry.id).includes(":report:"));
    const finalText = finals.filter(entry => !report || entry === report || !isReportSignoff(entry.text, report.text))
      .map(entry => String(entry.text || "").trim()).filter(Boolean).join("\n\n");
    return { id: turn.id, userEntry: turn.userEntry, isLastTurn, turnRunning, timelineBlocks, allToolEvents,
      finalText, ...turnFiles(allToolEvents, finalText) };
  });
}

// Stream patches replace message bodies in place in the logical order. Keep
// positions instead of storing stale copies of the reply in the navigator.
export function chatTimeline(messages: Message[], chat: Chat, jobs: Task[], hidden?: Set<string>,
  loaded?: {answered: ReadonlySet<string>; related: Message[]}) {
  const byTask = new Map(jobs.map(task => [task.id, task]));
  const group = chat.kind === "group";
  const replied = new Set<string>(loaded?.answered), parentIds = new Set<string>(), publicMessages = new Map<string, Message>();
  if (group) for (const m of loaded?.related ?? []) if (m.publishSeq && m.publishSeq>0) publicMessages.set(m.id,m);
  const positions: number[] = [], turns = new Map<string, PromptLocation>();
  const liveMessages = new Set<string>();
  const interactive = (task?: Task) => task?.status === "running" || task?.status === "approval";
  let latest: Message | null = null, prompt: PromptLocation | undefined;
  for (const [index, message] of messages.entries()) {
    if (message.chatId !== chat.id || hidden?.has(message.id)) continue;
    positions.push(index);
    parentIds.add(message.id);
    if (message.taskId) {
      replied.add(message.taskId);
      if (interactive(byTask.get(message.taskId))) liveMessages.add(message.id);
    }
    if (!group) latest = message;
    else if (message.publishSeq != null && message.publishSeq > 0) {
      publicMessages.set(message.id, message);
      if (!latest || message.publishSeq > (latest.publishSeq ?? 0)) latest = message;
    }
    if (message.author === "user") {
      prompt = { id: message.id, text: message.text, reply: null, slot: positions.length - 1 };
      turns.set(prompt.id, prompt);
    } else if (message.author === "bot" && message.text?.trim()) {
      const parent = byTask.get(message.taskId || "")?.messageId;
      const turn = parent ? turns.get(parent) : prompt;
      if (turn) turn.reply = index;
    }
  }
  // A hidden continuation can still have a pending task. Keep it at the end.
  const pending = Map.groupBy(jobs.filter(task => !replied.has(task.id)),
    ({ messageId }) => parentIds.has(messageId) ? messageId : null);
  for (const [id, tasks] of pending) if (id && tasks.some(interactive)) liveMessages.add(id);
  return { byTask, parentIds, pending, publicMessages, latest, positions, liveMessages, turns: [...turns.values()] };
}
