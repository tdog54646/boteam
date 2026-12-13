import type { MarkdownLinks, PickId, Translate } from "./model.ts";
import React, { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowDown, ChevronDown, ChevronRight, CircleAlert, FileDiff, FileText, Plug, Search, SquareTerminal, Wrench } from "lucide-react";
import { useLanguage } from "./preferences";
import { EndResourceCard } from "./EndResourceCard";
import { MarkdownContent, type MarkdownContentProps } from "./MarkdownContent";
import SubagentGlyph, { subagentAccentColor } from "./SubagentGlyph";
import { activeAgentStates, agentStatusLabel } from "./subagentStatus";

import type { SubagentBatch, ToolEvent, TimelineBlock, TurnFile } from "./turnModel.ts";
import type { PreviewSource } from "./panels.ts";

interface TurnStatusProps {
  status?: string | null;
  duration?: string;
  showTime?: boolean;
  count?: number;
  regionId: string;
  open: boolean;
  toggle?: (() => void) | null;
}
interface TurnContent {
  markdown: Omit<MarkdownContentProps, "text">;
  source?: PreviewSource;
}

function summarizeToolGroup(events: ToolEvent[], taskRunning: boolean, tr: Translate) {
  const runningEv = taskRunning
    ? events.findLast((ev) => ev.status === "running")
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

  const seen = new Set<string>();
  for (const ev of events) {
    if (ev.kind === "loadedTool" || ev.category === "loaded") seen.add("loaded");
    else if (ev.category === "read" || ev.category === "search") seen.add("read");
    else if (ev.kind === "command" || ev.category === "command") seen.add("command");
    else if (ev.kind === "fileChange" || ev.category === "edit") seen.add("edit");
    else if (ev.kind === "webSearch" || ev.category === "web") seen.add("web");
    else seen.add("mcp");
  }

  const ordered: [string, string][] = [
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

function SubagentBatchRow({ agents, onSelectAgent }: {agents: SubagentBatch, onSelectAgent?: PickId}) {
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

function ToolRowIcon({ event }: {event: ToolEvent}) {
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

function singleLineCommand(cmd: string) {
  return String(cmd || "")
    .replace(/\s*\n+\s*/g, "; ")
    .replace(/\s{2,}/g, " ")
    .trim();
}

function ToolActivityCard({ events, taskRunning, onOpenFile, onOpenUrl }: Partial<MarkdownLinks> & {events: ToolEvent[], taskRunning: boolean}) {
  const tr = useLanguage();
  const [open, setOpen] = useState(true);
  const [expandedRow, setExpandedRow] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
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
            ? summary.clauses.map(clause => <span key={clause} className="codex-summary-clause">{clause}</span>)
            : summary.text}
        </span>
        <ChevronDown size={13.5} className={`turn-chevron ${open ? "is-open" : ""}`} aria-hidden="true" />
      </button>

      <div inert={!open} className={`codex-tool-collapse ${open ? "is-open" : ""}`}>
        <div className="codex-tool-collapse-inner">
          <div
            className={`codex-tool-body-wrap ${overflowState.top ? "fade-top" : ""} ${overflowState.bottom ? "fade-bottom" : ""}`}
          >
            <div className="codex-tool-scroll" ref={listRef} onScroll={updateScrollShadows}>
              {events.map((ev, idx) => {
                const key = ev.callId || `ev-${idx}`;
                const singleFile = ev.filePath;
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
                      aria-expanded={hasDrawer ? isRowExpanded : undefined}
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
                        {ev.files && ev.files.length > 1 && (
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

export function TurnStatus({ status, duration, showTime, count, regionId, open, toggle }: TurnStatusProps) {
  const tr = useLanguage();
  const failed = status === "failed" || status === "errored";
  const interrupted = status === "interrupted";
  const style = failed ? " is-failed" : interrupted ? " is-interrupted" : "";
  const icon = failed && <CircleAlert size={13} />;
  let label: string | undefined;
  if (failed) label = tr("运行失败", "Run failed");
  else if (interrupted) label = duration
    ? tr(`你在 ${duration} 后停止了`, `You stopped this task after ${duration}`) : tr("已中断", "Interrupted");
  else if (toggle) label = duration ? tr(`用时 ${duration}`, `Took ${duration}`) : tr("执行过程", "Activity");
  else if (showTime && duration) label = tr("用时 ", "Time ") + duration;
  else return null;

  if (!toggle) return <div className={"turn-duration-static" + style}>{icon}<span>{label}</span></div>;
  if (failed && duration) label += " · " + duration;
  if (count) label += tr(` · ${count} 项操作`, ` · ${count} actions`);
  return <button type="button" className={"turn-duration-toggle" + style}
    aria-expanded={open} aria-controls={regionId} onClick={toggle}>
    {icon}<span>{label}</span>
    <ChevronDown size={13} className={`turn-chevron ${open ? "is-open" : ""}`} aria-hidden="true" />
  </button>;
}

export function TurnSteps({ blocks, running, open, regionId, markdown, source, onSelectAgent }: TurnContent & {blocks: TimelineBlock[], running: boolean, open: boolean, regionId: string, onSelectAgent?: PickId}) {
  if (!blocks.length) return null;
  return <div id={regionId} inert={!open} className={`turn-steps-collapse ${open ? "is-open" : ""}`}>
    <div className="turn-steps-inner">
      {blocks.map(block => {
        if (block.type === "agents") return <SubagentBatchRow key={block.key} agents={block.agents} onSelectAgent={onSelectAgent} />;
        if (block.type === "tools") return <ToolActivityCard key={block.key} events={block.events} taskRunning={running}
          onOpenFile={markdown.onOpenFile} onOpenUrl={markdown.onOpenUrl} />;
        return <div className="turn-commentary" key={block.key} {...source}
          data-annotation-source-id={source ? source["data-annotation-source-id"] + ":" + block.key : undefined}>
          <MarkdownContent text={block.text} {...markdown} />
        </div>;
      })}
    </div>
  </div>;
}

export function TurnOutput({ model, text, source, markdown, showChanges }: TurnContent & {model: {outputFiles: TurnFile[], totalChangedFiles: number}, text?: string, showChanges?: () => void}) {
  const tr = useLanguage();
  const { outputFiles, totalChangedFiles } = model;
  return <>
    {text && <div className="turn-final-answer" {...source}><MarkdownContent text={text} {...markdown} /></div>}
    {outputFiles.length > 0 && <div className="end-resource-list" aria-label={tr("生成与更新的文件", "Generated and updated files")}>
      {outputFiles.map(item => <EndResourceCard key={item.path} filePath={item.path} action={item.action}
        onOpen={event => markdown.onOpenFile?.({ path: item.path }, event)} />)}
      {showChanges && totalChangedFiles > outputFiles.length &&
        <button type="button" className="text-btn erc-more-btn" onClick={showChanges}>
          {tr("查看全部", "View all")} {totalChangedFiles} {tr("个变更文件", " changed files")}
        </button>}
    </div>}
  </>;
}
