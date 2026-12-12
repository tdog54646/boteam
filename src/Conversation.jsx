import { useFileMenu } from "./fileMenu";
import { isMetaTaskEvent, turnTailSegment } from "../shared/turn-final-answer.mjs";
import { usageLimitWords } from "./usageLimitWords";
import { useLanguage } from "./preferences";
import React, { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDown,
  Brain,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  FileDiff,
  FileText,
  KeyRound,
  Notebook,
  Paperclip,
  Pencil,
  Plug,
  Search,
  ShieldCheck,
  Square,
  SquareTerminal,
  Wrench,
} from "lucide-react";
import { shouldOfferAccountReauth } from "../desktop/auth-errors.mjs";
import { antigravityLocationMessage, isAntigravityLocationWarning } from "../desktop/adapters/antigravity-errors.mjs";
import { isBotImportLink, isWorkspaceLink, workspaceLinkPattern } from "../desktop/chat-transfer.mjs";
import { classifyPreviewFile, fileBasename, parseFileReference } from "../desktop/file-preview-rules.mjs";
import { AttachmentPreview } from "./AttachmentPreview";
import { conversationActors, conversationSpeakers } from "./conversationActors";
import { BotAvatar } from "./BotAvatar";
import { BotServiceCard } from "./BotServiceCard";
import { BotItemReceipts, ItemCommentLabel, chatItemReceipts } from "./BotItemReceipts";
import { BotDelegationAssignment, BotDelegationCards } from "./BotDelegationCards";
import { delegationFinished, delegationViews } from "./botDelegationViews";
import { Composer } from "./Composer";
import { EndResourceCard } from "./FilePreviewView";
import { MarkdownContent } from "./MarkdownContent";
import { MessageNavigator } from "./MessageNavigator";
import { MessageQuote } from "./MessageQuote";
import { MessageCopyButton, SentMessageEditor } from "./SentMessage";
import SubagentGlyph, { subagentAccentColor } from "./SubagentGlyph";
import { activeAgentStates, agentStatusLabel, subagentKey } from "./subagentStatus";
import { TurnActions } from "./TurnActions";
import { Button, errorText, Notice, ProviderIcon } from "./ui";
import "./conversation.css";

const activeStatuses = ["queued", "running", "approval"];

const RICH_ARTIFACT_KINDS = new Set([
  "markdown",
  "html",
  "svg",
  "image",
  "pdf",
  "spreadsheet",
  "docx",
  "pptx",
  "ipynb",
  "tex",
  "mermaid",
  "audio",
  "video",
]);

const localTime = (s, tr) =>
  s && !Number.isNaN(Date.parse(s))
    ? new Date(s).toLocaleTimeString(tr("zh-CN", "en"), {
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      })
    : "";

function toEpochMs(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value) {
    const asNum = Number(value);
    if (Number.isFinite(asNum)) return asNum;
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return null;
}

export function formatCodexDuration(totalSeconds) {
  if (!Number.isFinite(totalSeconds) || totalSeconds < 0) return "";
  const sec = Math.max(0, Math.round(totalSeconds));
  if (sec < 60) return `${sec}s`;
  const mins = Math.floor(sec / 60);
  const remSec = sec % 60;
  if (mins < 60) return remSec > 0 ? `${mins}m ${remSec}s` : `${mins}m`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hours}h ${remMins}m` : `${hours}h`;
}

function useLiveTick(enabled) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!enabled) return undefined;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [enabled]);
  return now;
}

export function normalizeToolEvent(ev) {
  if (!ev) return { kind: "toolCall", category: "mcp", title: "工具调用", status: "completed" };
  const rawFiles = Array.isArray(ev.files)
    ? ev.files.map((f) => ({
        ...f,
        kind:
          f.kind ||
          (f.mode === "delete" ? "deleted" : f.mode === "add" ? "created" : "modified"),
      }))
    : undefined;
  const resolvedPath = ev.filePath || ev.path || undefined;
  const resolvedUrl = ev.url || ev.source?.url || undefined;
  const resolvedQuery = ev.query || ev.source?.title || undefined;

  if (ev.kind && ev.kind !== "meta") {
    const category =
      ev.category ||
      (ev.kind === "command"
        ? "command"
        : ev.kind === "webSearch"
          ? "web"
          : ev.kind === "fileChange"
            ? "edit"
            : ev.kind === "read" || ev.kind === "list" || ev.kind === "image"
              ? "read"
              : ev.kind === "search"
                ? "search"
                : ev.kind === "loadedTool"
                  ? "loaded"
                  : "mcp");
    const defaultTitle =
      ev.kind === "webSearch"
        ? resolvedQuery
          ? `已搜索网页：${resolvedQuery}`
          : resolvedUrl
            ? `已搜索网页：${resolvedUrl}`
            : ev.title || ev.text || "搜索网页"
        : ev.title || ev.text || ev.label || "工具调用";
    return {
      ...ev,
      category,
      ...(resolvedPath && { filePath: resolvedPath }),
      ...(resolvedUrl && { url: resolvedUrl }),
      ...(resolvedQuery && { query: resolvedQuery }),
      ...(rawFiles && { files: rawFiles }),
      title: defaultTitle,
      status: ev.status || "completed",
    };
  }

  const text = String(ev.text || "").trim();
  if (
    text.startsWith("执行命令 · ") ||
    text === "运行命令" ||
    text.startsWith("运行了命令") ||
    text.startsWith("等待权限确认 · 运行命令")
  ) {
    const cmd = text.startsWith("执行命令 · ") ? text.replace(/^执行命令\s*·\s*/, "").trim() : "";
    return {
      ...ev,
      kind: "command",
      category: "command",
      title: cmd || text || "运行命令",
      ...(cmd && { command: cmd }),
      status: text.startsWith("等待权限确认") ? "failed" : ev.status || "completed",
    };
  }
  if (
    text === "搜索网页" ||
    text === "读取网页" ||
    text.startsWith("网页搜索") ||
    text.startsWith("已搜索网页") ||
    text.startsWith("读取网页")
  ) {
    const q = text
      .replace(/^(?:网页搜索\s*·\s*|已搜索网页：?\s*|读取网页：?\s*|搜索网页|读取网页)/, "")
      .trim();
    const url = resolvedUrl || (/^https?:\/\//i.test(q) ? q : undefined);
    const query = resolvedQuery || (!url && q ? q : undefined);
    return {
      ...ev,
      kind: "webSearch",
      category: "web",
      title: query ? `已搜索网页：${query}` : url ? `读取网页：${url}` : text || "搜索网页",
      ...(url && { url }),
      ...(query && { query }),
      status: ev.status || "completed",
    };
  }
  if (
    text.startsWith("文件变更") ||
    text === "写入文件" ||
    text === "编辑文件" ||
    text === "修改文件" ||
    text.startsWith("创建文件") ||
    text.startsWith("修改文件")
  ) {
    return {
      ...ev,
      kind: "fileChange",
      category: "edit",
      ...(resolvedPath && { filePath: resolvedPath }),
      ...(rawFiles && { files: rawFiles }),
      title: text,
      status: ev.status || "completed",
    };
  }
  if (
    text.startsWith("读取") ||
    text.startsWith("查看") ||
    text.startsWith("列出") ||
    text.startsWith("搜索") ||
    text.startsWith("查找")
  ) {
    const isSearch = text.startsWith("搜索") || text.startsWith("查找");
    return {
      ...ev,
      kind: isSearch ? "search" : "read",
      category: isSearch ? "search" : "read",
      ...(resolvedPath && { filePath: resolvedPath }),
      title: text,
      status: ev.status || "completed",
    };
  }
  return {
    ...ev,
    kind: "toolCall",
    category: ev.category || "mcp",
    ...(resolvedPath && { filePath: resolvedPath }),
    title: text || "工具调用",
    status: ev.status || "completed",
  };
}

function summarizeToolGroup(events, taskRunning, tr) {
  const runningEv = taskRunning
    ? [...events].reverse().find((ev) => ev.status === "running")
    : null;
  if (runningEv) {
    switch (runningEv.category) {
      case "loaded":
        return { text: tr("正在加载工具", "Loading tools"), running: true };
      case "read":
      case "search":
        return { text: tr("正在读取文件", "Reading files"), running: true };
      case "command":
        return { text: tr("正在运行命令", "Running a command"), running: true };
      case "edit":
        return { text: tr("正在编辑文件", "Editing files"), running: true };
      case "web":
        return { text: tr("正在搜索网页", "Searching the web"), running: true };
      default:
        return { text: tr("正在调用工具", "Using a tool"), running: true };
    }
  }

  const seen = new Set();
  for (const ev of events) {
    if (ev.kind === "loadedTool" || ev.category === "loaded") seen.add("loaded");
    else if (ev.category === "read" || ev.category === "search") seen.add("read");
    else if (ev.kind === "command" || ev.category === "command") seen.add("command");
    else if (ev.kind === "fileChange" || ev.category === "edit") seen.add("edit");
    else if (ev.kind === "webSearch" || ev.category === "web") seen.add("web");
    else seen.add("mcp");
  }

  const ordered = [
    ["loaded", tr("加载了工具", "Loaded tools")],
    ["read", tr("读取文件", "Read files")],
    ["command", tr("运行了命令", "Ran commands")],
    ["edit", tr("编辑了文件", "Edited files")],
    ["web", tr("已搜索网页", "Searched the web")],
  ];
  const clauses = ordered.filter(([key]) => seen.has(key)).map(([, label]) => label);
  if (!clauses.length || (seen.has("mcp") && clauses.length === 0)) {
    clauses.push(tr("调用了工具", "Used tools"));
  }
  return { clauses, text: clauses.join(" "), running: false };
}

function liveTurnHeadline(task, resolvedAgents, toolEvents, tr) {
  if (!task) return tr("正在运行", "Running");
  if (task.status === "queued") return tr("等待运行", "Queued");
  if (task.status === "approval") {
    return task.approval?.kind === "questions" ? tr("等待回答", "Awaiting an answer") : tr("等待审批", "Awaiting approval");
  }
  if (resolvedAgents.some((a) => activeAgentStates.has(a.status))) {
    return tr("子智能体正在运行", "Subagents running");
  }
  const latestRunningTool = [...toolEvents].reverse().find((e) => e.status === "running");
  if (latestRunningTool) {
    if (latestRunningTool.category === "read" || latestRunningTool.category === "search") return tr("正在读取文件", "Reading files");
    if (latestRunningTool.category === "command" || latestRunningTool.kind === "command") return tr("正在运行命令", "Running a command");
    if (latestRunningTool.category === "edit" || latestRunningTool.kind === "fileChange") return tr("正在编辑文件", "Editing files");
    if (latestRunningTool.category === "web" || latestRunningTool.kind === "webSearch") return tr("正在搜索网页", "Searching the web");
    if (latestRunningTool.category === "loaded" || latestRunningTool.kind === "loadedTool") return tr("正在加载工具", "Loading tools");
    return tr("正在调用工具", "Using a tool");
  }
  return tr("正在思考", "Thinking");
}

export function extractRichMarkdownArtifacts(markdownText) {
  if (!markdownText || typeof markdownText !== "string") return [];
  const found = [];
  const linkRe = /(?<!!)\[([^\]]*)\]\(([^)\s]+)\)/g;
  let m;
  while ((m = linkRe.exec(markdownText)) !== null) {
    const parsed = parseFileReference(m[2]);
    if (!parsed || parsed.line != null) continue;
    const spec = classifyPreviewFile(parsed.path);
    if (RICH_ARTIFACT_KINDS.has(spec.previewKind)) {
      found.push({ path: parsed.path, action: null });
    }
  }
  return found;
}

function buildTurnModel(message, task, agentsByKey) {
  const isRunning = Boolean(task && activeStatuses.includes(task.status));
  const rawSegments =
    Array.isArray(message?.segments) && message.segments.length > 0
      ? message.segments.filter((s) => s && typeof s.text === "string" && s.text.trim().length > 0)
      : message?.text?.trim()
        ? [{ id: "seg-0", text: message.text }]
        : [];

  const allEvents = task?.events || [];
  const agentMap = new Map();
  const bucketTools = new Map();

  const pushBucketItem = (bucket, item) => {
    const list = bucketTools.get(bucket) || [];
    list.push(item);
    bucketTools.set(bucket, list);
  };

  for (const ev of allEvents) {
    if (!ev || isMetaTaskEvent(ev)) continue;
    const bucket = Number.isInteger(ev.segment) && ev.segment >= 0 ? ev.segment : 0;
    if (ev.agent?.id) {
      const agent = agentsByKey.get(subagentKey(task.botId, ev.agent.id));
      if (agent && !agentMap.has(agent.id)) {
        agentMap.set(agent.id, agent);
        pushBucketItem(bucket, { type: "agent", agent });
      }
      continue;
    }
    pushBucketItem(bucket, { type: "tool", event: normalizeToolEvent(ev) });
  }

  const maxEventBucket = bucketTools.size ? Math.max(...bucketTools.keys()) : -1;
  const finalSegment = turnTailSegment(rawSegments, maxEventBucket);
  const commentaryCount = rawSegments.length - (finalSegment ? 1 : 0);

  const buildBucketBlocks = (bucketIdx) => {
    const rawItems = bucketTools.get(bucketIdx) || [];
    const blocks = [];
    let pendingAgents = [];
    let pendingTools = [];

    const flushAgents = () => {
      if (pendingAgents.length) {
        blocks.push({ type: "agents", agents: pendingAgents });
        pendingAgents = [];
      }
    };
    const flushTools = () => {
      if (pendingTools.length) {
        blocks.push({ type: "tools", events: pendingTools });
        pendingTools = [];
      }
    };

    for (const item of rawItems) {
      if (item.type === "agent") {
        flushTools();
        if (pendingAgents.length && pendingAgents[0].status !== item.agent.status) flushAgents();
        pendingAgents.push(item.agent);
      } else if (item.type === "tool") {
        flushAgents();
        pendingTools.push(item.event);
      }
    }
    flushAgents();
    flushTools();
    return blocks;
  };

  const timelineBlocks = [];
  const maxSlot = Math.max(commentaryCount, maxEventBucket);
  for (let slot = 0; slot <= maxSlot; slot += 1) {
    for (const blk of buildBucketBlocks(slot)) {
      timelineBlocks.push({ ...blk, key: `b-${slot}-${timelineBlocks.length}` });
    }
    if (slot < commentaryCount && rawSegments[slot]) {
      timelineBlocks.push({
        type: "commentary",
        key: rawSegments[slot].id || `seg-${slot}`,
        text: rawSegments[slot].text,
      });
    }
  }

  // Collect known workspace files & generated/modified output cards.
  const knownFiles = new Set();
  const changedFilesMap = new Map();
  const allToolEvents = [];

  for (const ev of allEvents) {
    if (!ev || ev.agent || isMetaTaskEvent(ev)) continue;
    const norm = normalizeToolEvent(ev);
    allToolEvents.push(norm);
    if (norm.filePath) {
      knownFiles.add(norm.filePath);
    }
    if (Array.isArray(norm.files)) {
      for (const f of norm.files) {
        if (!f?.path) continue;
        knownFiles.add(f.path);
        if (norm.kind === "fileChange") {
          if (f.kind === "deleted") changedFilesMap.delete(f.path);
          else changedFilesMap.set(f.path, { path: f.path, action: f.kind || "modified" });
        }
      }
    }
  }

  const artifactCandidates = [...changedFilesMap.values()];
  if (finalSegment?.text) {
    for (const linked of extractRichMarkdownArtifacts(finalSegment.text)) {
      const exists = artifactCandidates.some(
        (c) => c.path === linked.path || fileBasename(c.path) === fileBasename(linked.path),
      );
      if (!exists) artifactCandidates.push(linked);
    }
  }

  return {
    isRunning,
    timelineBlocks,
    finalSegment,
    resolvedAgents: [...agentMap.values()],
    allToolEvents,
    knownFiles,
    outputFiles: artifactCandidates.slice(0, 6),
    totalChangedFiles: changedFilesMap.size,
  };
}

function SubagentBatchRow({ agents, onSelectAgent }) {
  const tr = useLanguage();
  const { status } = agents[0];

  return (
    <div className="codex-subagent-row">
      <span className="codex-subagent-glyphs" aria-hidden="true">
        {agents.slice(0, 5).map((agent) => (
          <SubagentGlyph key={agent.id} seed={agent.avatarSeed} size={16} />
        ))}
      </span>
      <span className="codex-subagent-copy">
        {agents.map((agent, idx) => {
          const isLast = idx === agents.length - 1;
          const isSecondLast = idx === agents.length - 2;
          const sep = !isLast ? (isSecondLast ? tr("和", " and ") : "、") : "";
          return (
            <React.Fragment key={agent.id}>
              <button
                type="button"
                className="codex-agent-link"
                style={{ "--agent-accent": subagentAccentColor(agent.avatarSeed) }}
                onClick={() => onSelectAgent?.(agent.key)}
              >
                {agent.name}
              </button>
              {sep && <span className="codex-subagent-sep">{sep}</span>}
            </React.Fragment>
          );
        })}
        <span className={`codex-subagent-status ${activeAgentStates.has(status) ? "codex-shimmer" : ""}`}>
          {" "}
          {agentStatusLabel(status, tr)}
        </span>
      </span>
    </div>
  );
}

function ToolRowIcon({ event }) {
  if (event.kind === "command" || event.category === "command") {
    return <SquareTerminal size={13.5} className="codex-tool-icon" aria-hidden="true" />;
  }
  if (event.kind === "webSearch" || event.category === "web" || event.category === "search") {
    return <Search size={13.5} className="codex-tool-icon" aria-hidden="true" />;
  }
  if (event.kind === "fileChange" || event.category === "edit") {
    return <FileDiff size={13.5} className="codex-tool-icon" aria-hidden="true" />;
  }
  if (event.category === "read") {
    return <FileText size={13.5} className="codex-tool-icon" aria-hidden="true" />;
  }
  return <Plug size={13.5} className="codex-tool-icon" aria-hidden="true" />;
}

function singleLineCommand(cmd) {
  return String(cmd || "")
    .replace(/\s*\n+\s*/g, "; ")
    .replace(/\s{2,}/g, " ")
    .trim();
}

export function ToolActivityCard({ events, taskRunning, onOpenFile, onOpenUrl }) {
  const tr = useLanguage();
  const [open, setOpen] = useState(true);
  const [expandedRow, setExpandedRow] = useState(null);
  const listRef = useRef(null);
  const stickBottom = useRef(true);
  const [overflowState, setOverflowState] = useState({ top: false, bottom: false });
  const summary = useMemo(() => summarizeToolGroup(events, taskRunning, tr), [events, taskRunning, tr]);

  const updateScrollShadows = useCallback(() => {
    const el = listRef.current;
    if (!el) return;
    const top = el.scrollTop > 8;
    const bottom = el.scrollHeight - el.clientHeight - el.scrollTop > 18;
    stickBottom.current = !bottom;
    setOverflowState((prev) => (prev.top === top && prev.bottom === bottom ? prev : { top, bottom }));
  }, []);

  useLayoutEffect(() => {
    const el = listRef.current;
    if (!el) return;
    if (stickBottom.current && taskRunning) {
      el.scrollTop = el.scrollHeight;
    }
    updateScrollShadows();
  }, [events.length, taskRunning, open, updateScrollShadows]);

  function scrollToLatest() {
    const el = listRef.current;
    if (!el) return;
    stickBottom.current = true;
    el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
  }

  return (
    <div className="codex-tool-group">
      <button
        type="button"
        className="codex-tool-header"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <Wrench size={13.5} className="codex-wrench-icon" aria-hidden="true" />
        <span className={`codex-tool-summary ${summary.running ? "codex-shimmer" : ""}`}>
          {summary.clauses
            ? summary.clauses.map((clause, i) => (
                <span key={clause} className="codex-summary-clause">
                  {clause}
                  {i < summary.clauses.length - 1 ? "" : ""}
                </span>
              ))
            : summary.text}
        </span>
        <ChevronDown size={13.5} className={`turn-chevron ${open ? "is-open" : ""}`} aria-hidden="true" />
      </button>

      <div className={`codex-tool-collapse ${open ? "is-open" : ""}`}>
        <div className="codex-tool-collapse-inner">
          <div
            className={`codex-tool-body-wrap ${overflowState.top ? "fade-top" : ""} ${overflowState.bottom ? "fade-bottom" : ""}`}
          >
            <div className="codex-tool-scroll" ref={listRef} onScroll={updateScrollShadows}>
              {events.map((ev, idx) => {
                const key = ev.callId || `ev-${idx}`;
                const singleFile =
                  ev.filePath || (ev.files?.length === 1 && ev.files[0].kind !== "deleted" ? ev.files[0].path : null);
                const hasDrawer = Boolean(
                  !singleFile && !ev.url && (ev.command || ev.output || (ev.files && ev.files.length > 1)),
                );
                const interactive = Boolean(singleFile || ev.url || hasDrawer);
                const isRowExpanded = expandedRow === key;

                const rowLabel =
                  ev.kind === "command" && ev.command
                    ? singleLineCommand(ev.command)
                    : ev.kind === "webSearch" && ev.url
                      ? tr(`已搜索网页：${ev.url}`, `Searched the web for ${ev.url}`)
                      : ev.title || ev.text || tr("工具调用", "Tool call");

                const diffTotals =
                  ev.kind === "fileChange" && Array.isArray(ev.files)
                    ? ev.files.reduce(
                        (acc, f) => ({
                          added: acc.added + (f.added || 0),
                          removed: acc.removed + (f.removed || 0),
                        }),
                        { added: 0, removed: 0 },
                      )
                    : null;

                function handleRowClick() {
                  if (singleFile) {
                    onOpenFile?.({ path: singleFile, line: ev.line || null });
                  } else if (ev.url) {
                    onOpenUrl?.(ev.url);
                  } else if (hasDrawer) {
                    setExpandedRow((cur) => (cur === key ? null : key));
                  }
                }

                return (
                  <div className="codex-tool-item" key={key}>
                    <button
                      type="button"
                      className={`codex-tool-row ${interactive ? "is-interactive" : ""} ${ev.status === "running" && taskRunning ? "is-running" : ""}`}
                      disabled={!interactive}
                      data-web-link={!singleFile && interactive ? ev.url : undefined}
                      onClick={interactive ? handleRowClick : undefined}
                      onContextMenu={singleFile && interactive ? event => onOpenFile?.({ path: singleFile, line: ev.line || null }, event) : undefined}
                      title={rowLabel}
                    >
                      <ToolRowIcon event={ev} />
                      <span className={`codex-tool-label ${ev.status === "running" && taskRunning ? "codex-shimmer" : ""}`}>
                        {rowLabel}
                      </span>
                      {diffTotals && (diffTotals.added > 0 || diffTotals.removed > 0) && (
                        <span className="codex-diff-stat">
                          {diffTotals.added > 0 && <ins>+{diffTotals.added}</ins>}
                          {diffTotals.removed > 0 && <del>−{diffTotals.removed}</del>}
                        </span>
                      )}
                      {interactive && (
                        <ChevronRight
                          size={13}
                          className={`codex-tool-arrow ${isRowExpanded ? "is-open" : ""}`}
                          aria-hidden="true"
                        />
                      )}
                    </button>

                    {hasDrawer && isRowExpanded && (
                      <div className="codex-tool-drawer">
                        {ev.command && (
                          <pre className="codex-drawer-cmd">
                            <code>$ {ev.command}</code>
                          </pre>
                        )}
                        {ev.output && <pre className="codex-drawer-out">{ev.output}</pre>}
                        {ev.exitCode != null && ev.exitCode !== 0 && (
                          <div className="codex-drawer-exit">{tr("退出码", "Exit code")} {ev.exitCode}</div>
                        )}
                        {ev.files?.length > 1 && (
                          <div className="codex-drawer-files">
                            {ev.files.map((f) => (
                              <button
                                key={f.path}
                                type="button"
                                disabled={f.kind === "deleted"}
                                onClick={() => onOpenFile?.({ path: f.path })}
                                onContextMenu={event => onOpenFile?.({ path: f.path }, event)}
                              >
                                <FileText size={12} />
                                <span>{f.path}</span>
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>

            {overflowState.bottom && (
              <button
                type="button"
                className="codex-tool-bottom-btn"
                aria-label={tr("滚动到最新工具记录", "Scroll to latest tool activity")}
                title={tr("滚动到底部", "Scroll to bottom")}
                onClick={scrollToLatest}
              >
                <ArrowDown size={14} strokeWidth={2} />
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

export function NativeQuestions({ request, busy, submit }) {
  const tr = useLanguage();
  const [answers, setAnswers] = useState({});
  const [custom, setCustom] = useState({});
  const answer = (id, value) => setAnswers((previous) => ({ ...previous, [id]: value }));
  return (
    <form
      className="approval native-questions"
      onSubmit={(event) => {
        event.preventDefault();
        submit(answers);
      }}
    >
      {request.questions.map((question) => (
        <fieldset key={question.id}>
          <legend>{question.question}</legend>
          {question.options.map((option) => (
            <label key={option.label}>
              <input
                type="radio"
                name={request.id + question.id}
                disabled={busy}
                checked={!custom[question.id] && answers[question.id] === option.label}
                onChange={() => {
                  setCustom((c) => ({ ...c, [question.id]: false }));
                  answer(question.id, option.label);
                }}
              />
              <span>
                {option.label}
                {option.description && <small>{option.description}</small>}
              </span>
            </label>
          ))}
          {question.isOther && question.options.length > 0 && (
            <label>
              <input
                type="radio"
                name={request.id + question.id}
                disabled={busy}
                checked={Boolean(custom[question.id])}
                onChange={() => {
                  setCustom((c) => ({ ...c, [question.id]: true }));
                  answer(question.id, "");
                }}
              />
              {tr("其他", "Other")}
            </label>
          )}
          {(!question.options.length || custom[question.id]) && (
            <textarea
              aria-label={question.question}
              className="snippet-input"
              rows={2}
              maxLength={10000}
              required
              disabled={busy}
              value={answers[question.id] || ""}
              onChange={(event) => answer(question.id, event.target.value)}
            />
          )}
        </fieldset>
      ))}
      <div className="actions">
        <Button
          type="submit"
          variant="primary"
          disabled={busy || request.questions.some((q) => !Object.hasOwn(answers, q.id) || !answers[q.id].trim())}
        >
          {tr("提交回答", "Submit answers")}
        </Button>
      </div>
    </form>
  );
}

function delegationProgress(rows, botName, tr) {
  if (!rows?.length) return "";
  const [first] = rows;
  if (first.deliveryError) return first.deliveryError;
  if (first.stopped) return tr("派工已停止", "Delegation stopped");
  if (first.resumeTaskId) {
    if (first.resumeStatus === "queued") return tr("接单已结束，等待来源汇总", "Assigned work ended · Summary queued");
    if (first.resumeStatus === "running") return tr("来源正在汇总结果", "Source is summarizing results");
    if (first.resumeStatus === "approval") return tr("来源汇总等待批准", "Summary needs approval");
    if (first.resumeStatus === "failed" || first.resumeStatus === "interrupted") {
      const status = first.resumeStatus === "failed" ? tr("来源汇总失败", "Summary failed") : tr("来源汇总已中断", "Summary interrupted");
      return [status, first.resumeError].filter(Boolean).join(" · ");
    }
    return "";
  }
  const pending = rows.filter(row => !delegationFinished(row.status));
  if (!pending.length) return tr("接单已结束，等待来源汇总", "Assigned work ended · Awaiting summary");
  if (rows.length === 1) return "";
  const names = pending.map(row => row.targetName || botName(row.childBotId));
  const progress = `${rows.length - pending.length}/${rows.length}`;
  return tr(`已结束 ${progress} 项 · 等待 ${names.join("、")}`, `${progress} finished · Waiting for ${names.join(", ")}`);
}

function DelegationTurnHeader({task, bot, account, showName, duration, expanded, onToggle, regionId, children}) {
  const tr = useLanguage();
  let label;
  switch (task.status) {
    case "queued": label = tr("等待运行", "Queued"); break;
    case "approval": label = task.approval?.kind === "questions" ? tr("等待回答", "Awaiting an answer") : tr("等待审批", "Awaiting approval"); break;
    case "failed": label = tr("运行失败", "Run failed"); break;
    case "interrupted": label = tr("已中断", "Interrupted"); break;
    case "running": label = duration ? tr(`已工作 ${duration}`, `Working for ${duration}`) : tr("正在工作", "Working"); break;
    default: label = duration ? tr(`工作了 ${duration}`, `Worked for ${duration}`) : tr("已完成", "Completed");
  }
  const identity = bot && !bot.id.startsWith("agent:")
    ? <BotAvatar bot={bot} size={24}/> : <ProviderIcon provider={account?.provider} size="small"/>;
  const content = <>{identity}{showName && bot && <strong>{bot.name}</strong>}<span>{label}</span></>;
  return <div className="delegation-turn-header">
    {onToggle ? <button type="button" aria-controls={regionId} aria-expanded={expanded} onClick={onToggle}>
      {content}<ChevronDown aria-hidden="true" size={13} className={`turn-chevron ${expanded ? "is-open" : ""}`} />
    </button> : <span>{content}</span>}
    {children}
  </div>;
}

function BotContextNote({ event, onOpen }) {
  const tr = useLanguage();
  const changed = event.changed;
  if (!Array.isArray(changed) || !changed.length) return null;
  const text = changed.map(key => key === "soul"
    ? tr("已应用更新后的灵魂", "Updated soul applied")
    : tr("记忆已在此聊天之外编辑", "Memory edited outside this chat")).join(" · ");
  return <div className="bot-context-note">
    <Notebook size={14} aria-hidden="true"/>
    <button type="button" title={text} onClick={() => onOpen(changed.length === 1 ? changed[0] : "main")}>{text}</button>
  </div>;
}

function BotTidyNote({ note, onOpen }) {
  const tr = useLanguage();
  const count = tr(`${note.changes} 项更改`, `${note.changes} ${note.changes === 1 ? "change" : "changes"}`);
  return <p className="bot-tidy-note">
    {tr("已整理记忆", "Tidied memory")} · <button type="button" aria-label={tr("查看 ", "Review ") + count}
      onClick={() => onOpen(note.runId)}>{count}</button>
  </p>;
}

function MemoryReceipt({ event, onOpen }) {
  const tr = useLanguage();
  const data = event.memory;
  const notice = {
    conflict: tr("记忆已更新，已跳过冲突的变更。", "Skipped a conflicting change to a newer memory."),
    ambiguous: tr("目标不明确，请指定要变更的记忆。", "Please specify which memory to change."),
    not_found: tr("未找到匹配的记忆，请确认原文。", "No matching memory found. Check the original wording."),
  }[event.status];
  if (!data) return <p className="memory-receipt" role="status"><CircleAlert size={14}/> {notice || event.text}</p>;
  const { added, removed, topics, soul } = data;
  const memory = added.length + removed.length + topics.length > 0;
  const summary = [
    soul && tr("已更新灵魂设置", "Soul updated"),
    memory && tr("记忆已更新", "Memory updated"),
    added.length > 0 && tr(`新增 ${added.length} 条`, `${added.length} added`),
    removed.length > 0 && tr(`移除 ${removed.length} 条`, `${removed.length} removed`),
    topics.length > 0 && tr(`变更 ${topics.length} 份笔记`, `${topics.length} notes changed`),
    notice,
  ].filter(Boolean).join(" · ");
  return <details className="memory-receipt">
    <summary><Brain size={14}/>{summary}<ChevronRight size={13}/></summary>
    {[[tr("新增", "Added"), added], [tr("移除", "Removed"), removed], [tr("笔记", "Notes"), topics]].map(([label, rows]) =>
      rows.length > 0 && <ul key={label}>{rows.map((line, i) => <li key={i}><small>{label}</small>{line}</li>)}</ul>)}
    {memory && <button type="button" className="text-btn" onClick={() => onOpen("memory")}>{tr("查看记忆", "Open memory")}</button>}
    {soul && <button type="button" className="text-btn" onClick={() => onOpen("soul")}>{tr("查看灵魂", "Open soul")}</button>}
  </details>;
}

function AssistantTurnBody({
  message,
  task,
  agentsByKey,
  bot,
  account,
  showAuthor,
  guest,
  annotationSource,
  onFork,
  invoke,
  onLogin,
  onConfigureChannel,
  onError,
  openWorkspace,
  recipientNames,
  delegationStatus,
  delegatedWork,
  itemReceipts,
  openBotItem,
  relatedDelegation,
  onOpenTask,
  fileBotId,
  fileTaskId,
}) {
  const tr = useLanguage();
  const [stepsOverride, setStepsOpen] = useState(null);
  const [busy, setBusy] = useState(false);
  const [taskActionError, setTaskActionError] = useState("");
  const [confirmStop, setConfirmStop] = useState(false);
  const stepsRegionId = useId();

  const model = useMemo(() => buildTurnModel(message, task, agentsByKey), [message, task, agentsByKey]);
  const { isRunning, timelineBlocks, finalSegment, resolvedAgents, allToolEvents, knownFiles, outputFiles, totalChangedFiles } =
    model;

  const nowMs = useLiveTick(isRunning);
  const startMs = toEpochMs(task?.startedAt) ?? toEpochMs(task?.createdAt);
  const endMs = isRunning
    ? nowMs
    : toEpochMs(task?.completedAt) ?? toEpochMs(message?.createdAt);
  const elapsedSeconds =
    startMs != null && endMs != null && endMs >= startMs ? Math.max(0, Math.round((endMs - startMs) / 1000)) : null;

  const hasIntermediateSteps = timelineBlocks.length > 0;
  const durationLabel =
    elapsedSeconds != null && (elapsedSeconds > 0 || hasIntermediateSteps || isRunning)
      ? formatCodexDuration(hasIntermediateSteps && !isRunning && elapsedSeconds === 0 ? 1 : elapsedSeconds)
      : "";

  const failed = task && ["failed", "interrupted"].includes(task.status);
  const locationFailure = task?.status === "failed" && task.error === antigravityLocationMessage;
  const botId = message?.botId || task?.botId || bot?.id;
  const dispatch = delegatedWork?.[0] || relatedDelegation;
  const stepsOpen = stepsOverride ?? (!dispatch || isRunning);
  const stepsVisible = dispatch ? stepsOpen : stepsOpen || isRunning;
  const canStopBatch = dispatch && !dispatch.stopped && (isRunning || (delegatedWork?.length && !dispatch.resumeTaskId));
  const stopBatchLabel = tr("停止整批派工", "Stop all delegated work");

  const fileMenu = useFileMenu(invoke);
  const checkFiles = useCallback(paths => invoke("panelExistingFiles", {
    paths, chatId: message?.chatId || task?.chatId, botId: fileBotId || botId, fileTaskId,
  }), [invoke, message?.chatId, task?.chatId, fileBotId, botId, fileTaskId]);
  const handleOpenFile = useCallback(
    (ref, event) => {
      if (!ref?.path) return;
      const file = {
        type: "file",
        path: ref.path,
        line: ref.line ?? null,
        column: ref.column ?? null,
        endLine: ref.endLine ?? null,
        allowWorkspaceAbsolute: true,
        botId: fileBotId || botId,
        fileTaskId,
      };
      const preview = () => openWorkspace?.(file);
      if (event) fileMenu(event, { ...file, chatId: message?.chatId || task?.chatId }, preview);
      else preview();
    },
    [openWorkspace, botId, fileBotId, fileTaskId, fileMenu, message?.chatId, task?.chatId],
  );

  const handleOpenUrl = useCallback(
    (url) => {
      if (!url) return;
      openWorkspace?.({ type: "url", url, botId });
    },
    [openWorkspace, botId],
  );

  const handleOpenChatLink = useCallback(
    (url) => {
      invoke("openChatLink", { url }).catch((err) => onError?.(errorText(err)));
    },
    [invoke, onError],
  );

  const handleSelectAgent = useCallback(
    (agentKey) => {
      openWorkspace?.({ type: "agents", agentKey, botId });
    },
    [openWorkspace, botId],
  );

  async function act(method, payload) {
    setTaskActionError("");
    setBusy(true);
    try {
      await invoke(method, payload);
    } catch (err) {
      setTaskActionError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  const slashSuffix = task?.runSettings?.slashCommand ? ` · /${task.runSettings.slashCommand}` : "";
  const response = finalSegment?.text && (
    <MarkdownContent
      text={finalSegment.text}
      onOpenChatLink={handleOpenChatLink}
      onOpenFile={handleOpenFile}
      onOpenUrl={handleOpenUrl}
      knownFiles={knownFiles}
      checkFiles={checkFiles}
    />
  );

  return (
    <div className="codex-turn">
      {showAuthor && !dispatch && (
        <div className="message-author">
          {message?.author !== "system" && (guest && bot
            ? <BotAvatar bot={bot} size={18} />
            : <ProviderIcon provider={account?.provider} size="small" />)}
          <strong>{message?.name || bot?.name || "Bot"}{recipientNames?.length ? " → " + recipientNames.join("、") : ""}</strong>
          {message?.createdAt && <time dateTime={message.createdAt}>{localTime(message.createdAt, tr)}</time>}
        </div>
      )}

      {dispatch && task ? (
        <DelegationTurnHeader task={task} bot={bot} account={account} showName={showAuthor}
          duration={durationLabel} expanded={stepsVisible} regionId={stepsRegionId}
          onToggle={hasIntermediateSteps ? () => setStepsOpen(!stepsOpen) : undefined}>
          {canStopBatch && !confirmStop && <button type="button" className="text-btn task-stop" disabled={busy}
            onClick={() => setConfirmStop(true)}>{stopBatchLabel}</button>}
        </DelegationTurnHeader>
      ) : isRunning ? (
        <div className="turn-live-bar">
          <span className="turn-live-status">
            <span className="codex-shimmer">
              {liveTurnHeadline(task, resolvedAgents, allToolEvents, tr)}
              {slashSuffix}
            </span>
            {durationLabel && <span className="turn-live-timer">{durationLabel}</span>}
          </span>
          {!dispatch?.stopped && (!canStopBatch || !confirmStop) && <button
            type="button"
            className="text-btn task-stop"
            onClick={() => canStopBatch ? setConfirmStop(true) : act("cancel", { taskId: task.id })}
            disabled={busy}
            title={canStopBatch ? stopBatchLabel : tr("停止任务", "Stop task")}
          >
            <Square size={10} />
            {canStopBatch ? stopBatchLabel : tr("停止", "Stop")}
          </button>}
        </div>
      ) : task?.status === "interrupted" ? (
        hasIntermediateSteps ? (
          <button
            type="button"
            className="turn-duration-toggle is-interrupted"
            aria-expanded={stepsOpen}
            aria-controls={stepsRegionId}
            onClick={() => setStepsOpen(!stepsOpen)}
          >
            <span>{durationLabel ? tr(`你在 ${durationLabel} 后停止了`, `You stopped this task after ${durationLabel}`) : tr("已中断", "Interrupted")}</span>
            <ChevronDown size={13} className={`turn-chevron ${stepsOpen ? "is-open" : ""}`} aria-hidden="true" />
          </button>
        ) : (
          <div className="turn-duration-static is-interrupted">
            {durationLabel ? tr(`你在 ${durationLabel} 后停止了`, `You stopped this task after ${durationLabel}`) : tr("已中断", "Interrupted")}
          </div>
        )
      ) : task?.status === "failed" ? (
        hasIntermediateSteps ? (
          <button
            type="button"
            className="turn-duration-toggle is-failed"
            aria-expanded={stepsOpen}
            aria-controls={stepsRegionId}
            onClick={() => setStepsOpen(!stepsOpen)}
          >
            <CircleAlert size={13} />
            <span>{tr("运行失败", "Run failed")}{durationLabel ? ` · ${durationLabel}` : ""}</span>
            <ChevronDown size={13} className={`turn-chevron ${stepsOpen ? "is-open" : ""}`} aria-hidden="true" />
          </button>
        ) : (
          <div className="turn-duration-static is-failed">
            <CircleAlert size={13} />
            <span>{tr("运行失败", "Run failed")}</span>
          </div>
        )
      ) : hasIntermediateSteps ? (
        <button
          type="button"
          className="turn-duration-toggle"
          aria-expanded={stepsOpen}
          aria-controls={stepsRegionId}
          onClick={() => setStepsOpen(!stepsOpen)}
        >
          <span>{durationLabel ? tr(`用时 ${durationLabel}`, `Took ${durationLabel}`) : tr("执行过程", "Activity")}</span>
          <ChevronDown size={13} className={`turn-chevron ${stepsOpen ? "is-open" : ""}`} aria-hidden="true" />
        </button>
      ) : durationLabel && elapsedSeconds >= 2 ? (
        <div className="turn-duration-static">{tr("用时", "Time")} {durationLabel}</div>
      ) : null}

      {canStopBatch && confirmStop && <div className="delegation-stop-confirm" role="group" aria-label={stopBatchLabel}>
        <span>{tr("同时停止这批派工中尚未结束的任务？", "Also stop any unfinished work in this delegation?")}</span>
        <button type="button" className="text-btn" disabled={busy} onClick={() => setConfirmStop(false)}>{tr("取消", "Cancel")}</button>
        <button type="button" className="text-btn" disabled={busy} onClick={async () => {
          await act("cancel", { taskId: dispatch.parentTaskId });
          setConfirmStop(false);
        }}>{stopBatchLabel}</button>
      </div>}

      {task?.events?.filter(event => event.kind === "botContext").map((event, index) =>
        <BotContextNote key={index} event={event} onOpen={section => openWorkspace?.({ type: "botProfile", botId, section })}/>)}

      {/* Chronological intermediate commentary, subagents, & tool activity groups */}
      {hasIntermediateSteps && (
        <div
          id={stepsRegionId}
          className={`turn-steps-collapse ${stepsVisible ? "is-open" : ""}`}
        >
          <div className="turn-steps-inner">
            {timelineBlocks.map((block) => {
              if (block.type === "commentary") {
                return (
                  <div className="turn-commentary" key={block.key} {...annotationSource}
                    data-annotation-source-id={annotationSource ? message.id + ":" + block.key : undefined}>
                    <MarkdownContent
                      text={block.text}
                      onOpenChatLink={handleOpenChatLink}
                      onOpenFile={handleOpenFile}
                      onOpenUrl={handleOpenUrl}
                      knownFiles={knownFiles}
                      checkFiles={checkFiles}
                    />
                  </div>
                );
              }
              if (block.type === "agents") {
                return (
                  <SubagentBatchRow
                    key={block.key}
                    agents={block.agents}
                    onSelectAgent={handleSelectAgent}
                  />
                );
              }
              if (block.type === "tools") {
                return (
                  <ToolActivityCard
                    key={block.key}
                    events={block.events}
                    taskRunning={isRunning}
                    onOpenFile={handleOpenFile}
                    onOpenUrl={handleOpenUrl}
                  />
                );
              }
              return null;
            })}
          </div>
        </div>
      )}

      <BotDelegationCards work={delegatedWork} onOpenTask={onOpenTask} />
      <BotItemReceipts entries={itemReceipts} onOpen={openBotItem} />
      {task?.serviceCards?.map(card=><BotServiceCard key={card.id} card={card} invoke={invoke}/>)}
      {delegationStatus && !isRunning && <div className="delegation-progress">{delegationStatus}</div>}
      {dispatch && task?.status === "running" && !hasIntermediateSteps && !response && (
        <div className="delegation-working"><span aria-hidden="true" />{liveTurnHeadline(task, resolvedAgents, allToolEvents, tr)}</div>
      )}
      {response && <div className="turn-final-answer" {...annotationSource}>{response}</div>}

      {/* Generated / modified end-resource file cards */}
      {outputFiles.length > 0 && (
        <div className="end-resource-list" aria-label={tr("生成与更新的文件", "Generated and updated files")}>
          {outputFiles.map((item) => (
            <EndResourceCard
              key={item.path}
              filePath={item.path}
              action={item.action}
              onOpen={event => handleOpenFile({ path: item.path }, event)}
            />
          ))}
          {totalChangedFiles > outputFiles.length && (
            <button
              type="button"
              className="text-btn erc-more-btn"
              onClick={() => openWorkspace?.({ type: "changes", botId: fileBotId || botId, fileTaskId })}
            >
              {tr("查看全部", "View all")} {totalChangedFiles} {tr("个变更文件", " changed files")}
            </button>
          )}
        </div>
      )}

      {task?.events?.filter(event => event.kind === "memoryReceipt").map((event, index) =>
        <MemoryReceipt key={index} event={event} onOpen={section => openWorkspace?.({ type: "botProfile", botId, section })}/>)}

      {/* Errors, re-auth, & interactive approval / NativeQuestions */}
      {task?.status === "quota" && task.usageLimit && <div className="usage-limit-notice" role="status">
        <span>{usageLimitWords(task.usageLimit,tr)}</span>
        <button className="text-btn" type="button" disabled={busy || task.usageLimit.queued} onClick={() => act("continueUsageLimit",{taskId:task.id,endedAt:task.usageLimit.endedAt})}>
          {tr("现在继续","Continue now")}</button>
        {task.usageLimit.automatic && <button className="text-btn" type="button" disabled={busy}
          onClick={() => act("cancelUsageLimitContinue",{taskId:task.id,endedAt:task.usageLimit.endedAt})}>{tr("取消自动继续","Cancel auto-continue")}</button>}
      </div>}
      {task?.status === "failed" && task.error && <div className="task-error">{locationFailure
        ? tr(antigravityLocationMessage, "Google rejected this Antigravity request because the region is unsupported (400 FAILED_PRECONDITION). Use the service in a supported region or select another available bot.")
        : task.error}</div>}
      {locationFailure && onConfigureChannel &&
        <button type="button" className="text-btn" onClick={onConfigureChannel}>{tr("更换频道 Bot", "Change channel bot")}</button>}
      {!locationFailure && shouldOfferAccountReauth(task, account) && (
        <button type="button" className="text-btn reauth" onClick={() => onLogin(account.id)}>
          <KeyRound size={12} />
          {tr("重新授权", "Reauthorize")}
        </button>
      )}
      {task?.status === "approval" && task.approval?.kind === "questions" && (
        <NativeQuestions
          key={task.approval.id}
          request={task.approval}
          busy={busy}
          submit={(answers) => act("answerQuestions", { taskId: task.id, requestId: task.approval.id, answers })}
        />
      )}
      {task?.status === "approval" && task.approval && task.approval.kind !== "questions" && (
        <div className="approval">
          <strong>
            <ShieldCheck size={15} />
            {task.approval.title || tr("原生工具请求权限", "The CLI requested permission")}
          </strong>
          {task.approval.detail && <pre>{task.approval.detail}</pre>}
          <div className="actions">
            <Button
              disabled={busy}
              onClick={() =>
                act("approve", {
                  taskId: task.id,
                  approvalId: task.approval.id,
                  allow: false,
                })
              }
            >
              {tr("拒绝", "Deny")}
            </Button>
            <Button
              variant="primary"
              disabled={busy}
              onClick={() =>
                act("approve", {
                  taskId: task.id,
                  approvalId: task.approval.id,
                  allow: true,
                })
              }
            >
              {tr("允许本次操作", "Allow once")}
            </Button>
          </div>
        </div>
      )}
      <Notice>{taskActionError}</Notice>

      {/* Codex-style subtle message action bar */}
      {(message?.text || !isRunning) && (
        <div className="codex-msg-actions">
          {message?.text && <MessageCopyButton text={message.text} reply onError={onError} />}
          {!isRunning && message?.author !== "system" && <TurnActions task={task} onFork={onFork} />}

        </div>
      )}

    </div>
  );
}

export function Conversation({
  chat,
  state,
  agents,
  invoke,
  open,
  onOpenChat,
  taskFocus,
  onTaskFocused,
  onForkTurn,
  onNewDraft,
  openWorkspace,
  sourceControl,
  onDraftFiles,
  restoreChat,
  openBotItem,
  openBotSettings,
  onError,
  firstProject,
}) {
  const tr = useLanguage();
  const { accounts, messages, tasks } = state;
  const agentsByKey = useMemo(() => new Map(agents.map(agent => [agent.key, agent])), [agents]);
  const itemReceipts = useMemo(() => chatItemReceipts(state.bots, chat.id), [state.bots, chat.id]);
  const members = conversationActors(chat, state);
  const channel = state.channels?.find(c => c.configured && c.chats?.some(entry => entry.id === chat.id));
  const configureChannel = channel ? () => open({ type: "channelSetup", id: channel.id }) : undefined;
  function chatLink(url, children, key) {
    return (
      <a
        className="chat-deeplink"
        key={key}
        href={url}
        onClick={(event) => {
          event.preventDefault();
          invoke("openChatLink", { url }).catch((error) => onError(errorText(error)));
        }}
      >
        {children}
      </a>
    );
  }
  function linkChatText(text) {
    if (typeof text !== "string" || !text.toLowerCase().includes("boteam://")) return text;
    return text
      .split(workspaceLinkPattern)
      .map((part, index) => (isWorkspaceLink(part) ? chatLink(part, isBotImportLink(part) ? tr("导入分享的 Bot", "Import shared bot") : part, index) : part));
  }

  const delegation = useMemo(() => delegationViews(state), [state]);
  const log = useMemo(() => messages.filter((m) => m.chatId === chat.id && !delegation.continuationInputs.has(m.id)),
    [messages, chat.id, delegation]);
  const jobs = useMemo(() => tasks.filter((t) => t.chatId === chat.id), [tasks, chat.id]);
  const speakers = conversationSpeakers(chat, members, state.bots, jobs);
  const bots = chat.kind === "agent" ? speakers : state.bots;
  const botName = id => bots.find(bot => bot.id === id)?.name || tr("已归档 Bot", "Archived bot");
  const group = chat.kind === "group";
  const showAuthor = group || speakers.length > 1;
  const isGuest = id => !members.some(bot => bot.id === id);
  const pausedBot = !group && members.find(member => member.paused);
  const publicMessages = useMemo(
    () => new Map(group ? log.filter((m) => m.publishSeq > 0).map((m) => [m.id, m]) : []),
    [log, group],
  );
  const latestVisible = group
    ? log.reduce((latest, m) => m.publishSeq > (latest?.publishSeq ?? 0) ? m : latest, null)
    : log.at(-1);
  const followupAnchor = latestVisible?.author === "bot" &&
    (latestVisible.peerAnswer || jobs.some(job => job.id === latestVisible.taskId && job.status === "done")) ? latestVisible.id : null;
  const bottom = useRef(null);
  const scroll = useRef(null);
  const follow = useRef(true);
  const navigatorScrollTop = useRef(null);
  const [showScrollBottom, setShowScrollBottom] = useState(false);
  const [edit, setEdit] = useState(null);
  const editingId = edit && log.some(m => m.id === edit.messageId) ? edit.messageId : null;
  const sentTime = useMemo(() => new Intl.DateTimeFormat(tr("zh-CN", "en"), {
    weekday: "short", hour: "2-digit", minute: "2-digit", hour12: false,
  }), [tr]);

  function beginEdit(message) {
    const last = messages.findLast(m => m.chatId === chat.id);
    setEdit({
      chatId: chat.id,
      messageId: message.id,
      expectedCreatedAt: message.createdAt,
      expectedLastMessageId: last?.id,
      expectedLastCreatedAt: last?.createdAt,
    });
  }

  function cancelEdit() {
    setEdit(null);
    requestAnimationFrame(() => {
      const article = document.getElementById(`message-${editingId}`);
      article?.querySelector(".sent-edit-button")?.focus({ preventScroll: true });
    });
  }

  async function sendEdit(text) {
    await invoke("editMessage", { ...edit, text });
    setEdit(null);
    jumpToConversationBottom();
  }

  useEffect(() => {
    if (follow.current && !editingId) bottom.current?.scrollIntoView({ block: "end" });
  }, [messages, tasks, editingId]);

  const focusTask = useCallback((taskId) => {
    const turn = document.getElementById(`delegation-assignment-${taskId}`)
      || document.getElementById(`turn-task-${taskId}`);
    if (!turn || !scroll.current?.contains(turn)) return false;
    follow.current = false;
    turn.focus({ preventScroll: true });
    turn.scrollIntoView({ block: "center" });
    return true;
  }, []);

  useEffect(() => {
    if (taskFocus?.chatId === chat.id && focusTask(taskFocus.taskId)) onTaskFocused?.();
  }, [chat.id, focusTask, onTaskFocused, taskFocus]);

  function openTask(chatId, taskId) {
    if (chatId === chat.id) focusTask(taskId);
    else onOpenChat(chatId, taskId);
  }

  const renderPendingTask = (task) => {
    const bot = bots.find((b) => b.id === task.botId);
    const account = accounts.find((a) => a.id === (task.accountId || bot?.accountId));
    const work = delegation.outgoing.get(task.id);
    return (
      <div key={task.id} id={`turn-task-${task.id}`} tabIndex={-1} className="pending-turn">
        <AssistantTurnBody
          message={null}
          agentsByKey={agentsByKey}
          itemReceipts={itemReceipts.tasks.get(task.id)}
          openBotItem={openBotItem}
          task={task}
          bot={bot}
          account={account}
          showAuthor={showAuthor}
          guest={isGuest(task.botId)}
          invoke={invoke}
          onLogin={(id) => open({ type: "login", id })}
          onConfigureChannel={configureChannel}
          onError={onError}
          openWorkspace={openWorkspace}
          delegatedWork={work}
          delegationStatus={delegationProgress(work, botName, tr)}
          relatedDelegation={delegation.byTask.get(task.id)}
          onOpenTask={openTask}
        />
      </div>
    );
  };

  const replied = new Set(log.map((m) => m.taskId).filter(Boolean));
  const parentIds = new Set(log.map((m) => m.id));
  const sentExtensions = new Map();
  for (const job of jobs) {
    const labels = job.runSettings?.extensionLabels;
    if (!labels?.length) continue;
    const prefix = group ? (bots.find((b) => b.id === job.botId)?.name || tr("已归档 Bot", "Archived bot")) + " · " : "";
    const chips = sentExtensions.get(job.messageId) || [];
    sentExtensions.set(
      job.messageId,
      chips.concat(labels.map((label) => prefix + label)),
    );
  }
  // Tidy notes are anchored alongside messages. They must never become copy,
  // quote, replay, navigation, or edit targets themselves.
  const tidyByMessage = new Map();
  for (const note of chat.tidyNotes || []) {
    const anchor = parentIds.has(note.after) ? note.after : null;
    if (!tidyByMessage.has(anchor)) tidyByMessage.set(anchor, []);
    tidyByMessage.get(anchor).push(<BotTidyNote key={note.runId} note={note}
      onOpen={memoryRunId => openWorkspace?.({ type: "botProfile", botId: chat.homeBotId, section: "memory", memoryRunId })}/>);
  }
  const empty = !log.length && !jobs.length && !chat.sourceChatId && !tidyByMessage.size;
  const directAccount = !group && accounts.find((a) => a.id === members[0]?.accountId);

  function jumpToConversationBottom() {
    follow.current = true;
    setShowScrollBottom(false);
    scroll.current?.scrollTo({ top: scroll.current.scrollHeight, behavior: "smooth" });
  }

  return (
    <section className={`conversation${empty ? " is-empty" : ""}`} aria-label={chat.name || tr("对话", "Chat")}>
      <div className="message-scroll-stage">
        <div
          className="message-scroll"
          ref={scroll}
          onScroll={() => {
            const y = scroll.current;
            if (!y) return;
            if (y.scrollTop === navigatorScrollTop.current) return;
            navigatorScrollTop.current = null;
            const dist = y.scrollHeight - y.clientHeight - y.scrollTop;
            follow.current = dist < 100;
            setShowScrollBottom(dist > 180);
          }}
        >
          {!empty ? (
            <div className="message-log" role="log" aria-live="polite" aria-label={tr("消息记录", "Messages")}>
              {chat.sourceChatId && (
                <p className="fork-origin">
                  {tr("分支自「", "Branched from ")}{state.chats.find((c) => c.id === chat.sourceChatId)?.name || tr("原会话", "Original chat")}{tr("」", "")}
                  <button className="text-btn" onClick={() => onOpenChat(chat.sourceChatId)}>
                    {tr("查看原会话", "View original chat")}
                  </button>
                </p>
              )}
              {tidyByMessage.get(null)}
              {log.map((m) => {
                const bot = bots.find((b) => b.id === m.botId) || chat.peerMembers?.find(b=>b.id===m.botId);
                const task = m.taskId && jobs.find((t) => t.id === m.taskId);
                const account = accounts.find((a) => a.id === (task?.accountId || bot?.accountId));
                const work = task && delegation.outgoing.get(task.id);
                const assignment = delegation.incoming.get(m.id);
                const review = task && state.groupReviews?.find(r => r.reviewTaskId === task.id);
                const user = m.author === "user";
                // Older agy versions reported the standalone regional warning as a completed reply.
                const legacyLocationFailure = !user && task?.status === "done" && account?.provider === "antigravity"
                  && task.totalTokens == null && isAntigravityLocationWarning(m.text)
                  && !(Array.isArray(m.segments) && m.segments.some(segment => segment?.phase === "final_answer"));
                const sender = user && m.name && m.name !== "我" ? m.name : null;
                const own = user && !sender && !chat.channelBotId;
                const editing = editingId === m.id;
                const editable = own && !chat.archived && !pausedBot && m.editable !== false;
                const quoted = publicMessages.get(m.replyToMessageId);
                const annotationSource = !chat.archived && !pausedBot && m.author !== "system" ? {
                  "data-annotation-source": sender || (user ? tr("你的消息", "Your message") : m.name || bot?.name || "Bot"),
                  "data-annotation-source-id": m.id,
                  "data-annotation-bot-id": m.author === "bot" ? m.botId : undefined,
                } : undefined;

                return (
                  <React.Fragment key={m.id}>
                  <article
                    id={`message-${m.id}`}
                    tabIndex={-1}
                    className={`message ${user ? "user-message" : "bot-message"}`}
                  >
                    {assignment ? (
                      <div id={`delegation-assignment-${assignment.childTaskId}`} tabIndex={-1}>
                        <BotDelegationAssignment work={assignment} onOpenTask={openTask}>
                          {linkChatText(m.text)}
                        </BotDelegationAssignment>

                      </div>
                    ) : user ? (
                      <>
                        <div className={editing ? "sent-edit-context" : "user-bubble"}
                          aria-label={sender ? tr(sender + "的消息", "Message from " + sender) : tr("你的消息", "Your message")}>
                          {sender && <div className="channel-sender-name">{sender}</div>}
                          <ItemCommentLabel receipt={itemReceipts.comments.get(m.id)} onOpen={openBotItem} />
                          {group && !itemReceipts.comments.has(m.id) && m.recipients?.length > 0 && (
                            <div className="sent-recipients">
                              {m.recipients
                                .map((id) => "@" + (m.peerAsks?.find(a=>a.id===id)?.name || botName(id)))
                                .join(" ")}
                            </div>
                          )}
                          {quoted && (
                            <button
                              type="button"
                              className="quote-card sent-quote"
                              aria-label={tr("查看引用原文", "View quoted message")}
                              aria-describedby={`quote-preview-${m.id}`}
                              onClick={() => {
                                const original = document.getElementById(`message-${quoted.id}`);
                                original?.focus({ preventScroll: true });
                                original?.scrollIntoView({ block: "center" });
                              }}
                            >
                              <MessageQuote message={quoted} descriptionId={`quote-preview-${m.id}`} />
                            </button>
                          )}
                          {m.attachments?.length > 0 && (
                            <div className="sent-attachments">
                              {m.attachments.map((file) => (
                                <span key={file.id} title={file.name}>
                                  <AttachmentPreview file={file} scope={m.chatId} />
                                  <Paperclip size={13} />
                                  <span>{file.name}</span>
                                </span>
                              ))}
                            </div>
                          )}
                          {sentExtensions.has(m.id) && (
                            <div className="sent-attachments" aria-label={tr("已发送扩展", "Sent extensions")}>
                              {sentExtensions.get(m.id).map((label, index) => (
                                <span key={index}>
                                  <Plug size={13} />
                                  {label}
                                </span>
                              ))}
                            </div>
                          )}
                          {!editing && <div {...annotationSource}>{linkChatText(m.text)}</div>}
                        </div>
                        {editing ? (
                          <SentMessageEditor message={m} hasLater={edit.expectedLastMessageId !== m.id}
                            disabled={!editable} onCancel={cancelEdit} onSend={sendEdit} />
                        ) : own && (m.text || editable) && (
                          <div className="sent-message-actions">
                            {Number.isFinite(Date.parse(m.createdAt)) &&
                              <time dateTime={m.createdAt}>{sentTime.format(new Date(m.createdAt))}</time>}
                            {m.text && <MessageCopyButton text={m.text} onError={onError} />}
                            {editable && <button type="button" className="codex-action-icon sent-edit-button"
                              aria-label={tr("编辑消息", "Edit message")} title={tr("编辑", "Edit")}
                              disabled={Boolean(editingId)} onClick={() => beginEdit(m)}>
                              <Pencil size={13.5} />
                            </button>}
                          </div>
                        )}
                        {m.peerAsks?.map(ask => <div key={ask.id} className="peer-group-status" role="status">
                          <strong>{ask.name}</strong> · {ask.state==='done' ? tr(ask.computer+' 已回复','Replied on '+ask.computer) :
                            ask.state==='sent' ? tr('已在 '+ask.computer+' 提问','Asked on '+ask.computer) :
                            ask.state==='unknown' ? tr('送达状态待确认','Delivery unknown') :
                            ask.state==='failed' ? tr('未收到 '+ask.computer+' 的回答','No answer from '+ask.computer) :
                            tr('正在向 '+ask.computer+' 提问…','Asking on '+ask.computer+'…')}
                          {ask.error && <small>{ask.error}</small>}
                        </div>)}

                      </>
                    ) : (
                      <div id={task ? `turn-task-${task.id}` : undefined}
                        tabIndex={task ? -1 : undefined}>
                        <AssistantTurnBody
                          message={legacyLocationFailure ? { ...m, text: "", segments: [] } : m}
                          agentsByKey={agentsByKey}
                          itemReceipts={itemReceipts.tasks.get(task?.id)}
                          openBotItem={openBotItem}
                          fileBotId={review?.mode === "review" ? review.writerId : undefined}
                          fileTaskId={review?.detachedSession ? task.id : undefined}
                          delegationStatus={delegationProgress(work, botName, tr)}
                          delegatedWork={work}
                          relatedDelegation={task && delegation.byTask.get(task.id)}
                          onOpenTask={openTask}
                          recipientNames={m.recipients?.map(botName)}
                          task={legacyLocationFailure ? { ...task, status: "failed", error: antigravityLocationMessage } : task}
                          bot={bot}
                          account={account}
                          showAuthor={showAuthor}
                          guest={isGuest(m.botId)}
                          annotationSource={annotationSource}
                          onFork={newWorktree => onForkTurn(m.id, newWorktree)}
                          invoke={invoke}
                          onLogin={(id) => open({ type: "login", id })}
                          onConfigureChannel={configureChannel}
                          onError={onError}
                          openWorkspace={openWorkspace}
                        />
                      </div>
                    )}
                    {jobs.filter((t) => t.messageId === m.id && !replied.has(t.id)).map(renderPendingTask)}
                  </article>
                  {tidyByMessage.get(m.id)}
                  </React.Fragment>
                );
              })}
              {jobs
                .filter((t) => !parentIds.has(t.messageId) && !replied.has(t.id))
                .map((t) => renderPendingTask(t))}
              <div ref={bottom} />
            </div>
          ) : (
            <div className="conversation-empty">
              <h1>{chat.name || members[0]?.name || tr("新对话", "New chat")}</h1>
              {group ? (
                <p>{tr("群聊 ·", "Group chat ·")} {members.length+(chat.peerMembers?.length || 0)} {tr("位可用成员", " available members")}</p>
              ) : !members.length ? (
                <p>{tr("此 Bot 已归档", "This bot is archived")}</p>
              ) : directAccount?.note ? (
                <p>{directAccount.note}</p>
              ) : chat.homeBotId && members[0]?.soulPending ? (
                <p>{tr("你好，想让我先做什么？", "Hi, what should I start with?")}</p>
              ) : null}
              {group && (
                <div className="empty-member-strip">
                  {[...members,...(chat.peerMembers || [])].map((b) => (
                    <span key={b.id}>
                      <ProviderIcon
                        provider={b.provider || accounts.find((a) => a.id === b.accountId)?.provider}
                        size="small"
                      />
                      {b.name}
                    </span>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>

        {showScrollBottom && !empty && (
          <button
            type="button"
            className="conv-scroll-bottom"
            aria-label={tr("回到底部", "Back to bottom")}
            title={tr("回到底部", "Back to bottom")}
            onClick={jumpToConversationBottom}
          >
            <ArrowDown size={15} strokeWidth={2} />
          </button>
        )}
      </div>

      <MessageNavigator
        messages={log}
        tasks={jobs}
        scrollRef={scroll}
        onNavigate={(scroller) => {
          navigatorScrollTop.current = scroller.scrollTop;
          const dist = scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop;
          follow.current = dist <= 2;
          setShowScrollBottom(dist > 180);
        }}
      />
      {chat.archived ? (
        <div className="archived-composer">
          <span>{tr("此聊天已归档", "This chat is archived")}</span>
          <Button onClick={restoreChat}>{tr("恢复聊天", "Restore chat")}</Button>
        </div>
      ) : pausedBot ? (
        <div className="archived-composer">
          <span>{tr("此 Bot 已暂停", "This bot is paused")}</span>
          <Button onClick={() => openBotSettings(pausedBot.id)}>{tr("Bot 设置", "Bot settings")}</Button>
        </div>
      ) : (
        <Composer
          onOpenChat={onOpenChat}
          onNewDraft={onNewDraft}
          chat={chat}
          members={members}
          state={state}
          invoke={invoke}
          firstProject={firstProject}
          followupAnchor={followupAnchor}
          sourceControl={sourceControl}
          onDraftFiles={onDraftFiles}
        />
      )}
    </section>
  );
}
