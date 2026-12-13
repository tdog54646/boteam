import type { Invoke, MarkdownLinks, SubagentEntry, Translate } from "./model.ts";
import { useLanguage } from "./preferences";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowDown, ArrowLeft, Check, ChevronRight, Copy } from "lucide-react";
import { buildSubagentTurns } from "./turnModel";
import { TurnStatus, TurnSteps, TurnOutput } from "./TurnActivity";
import { MarkdownContent, type CheckFiles } from "./MarkdownContent";
import SubagentGlyph from "./SubagentGlyph";
import { activeAgentStates as active, agentStatusLabel } from "./subagentStatus";
import { errorText, IconButton, providers, Spinner } from "./ui";
import "./conversation.css";
import "./subagents.css";

import type { OpenPanel } from "./panels.ts";
import type { Subagent } from "./subagentStatus.ts";
import type { ToolEvent } from "./turnModel.ts";

interface TranscriptProps {
  chatId: string;
  invoke: Invoke;
  activeTab: boolean;
  open: OpenPanel;
}
interface SubagentTurnProps extends MarkdownLinks {
  turn: ReturnType<typeof buildSubagentTurns>[number];
  agent: Subagent;
  emptyReply: string;
  waiting: boolean;
  checkFiles: CheckFiles;
}

const noEntries: SubagentEntry[] = [];
const awaiting = new Set(["dispatched", "unconfirmed"]);
const providerNames: Record<string, string> = { ...providers, antigravity: "Antigravity CLI" };

function State({ agent }: {agent: Subagent}) {
  const tr = useLanguage();
  return (
    <span className="subagent-state" data-state={agent.status}>
      <i aria-hidden="true" />
      {agentStatusLabel(agent.status, tr)}
    </span>
  );
}

function liveSubagentHeadline(toolEvents: ToolEvent[], tr: Translate) {
  const latest = [...toolEvents].reverse().find((ev) => ev.status === "running") || toolEvents.at(-1);
  if (!latest) return tr("正在思考", "Thinking");
  if (latest.category === "read" || latest.category === "search") return tr("正在读取文件", "Reading files");
  if (latest.category === "command" || latest.kind === "command") return tr("正在运行命令", "Running a command");
  if (latest.category === "edit" || latest.kind === "fileChange") return tr("正在编辑文件", "Editing files");
  if (latest.category === "web" || latest.kind === "webSearch") return tr("正在搜索网页", "Searching the web");
  return tr("正在调用工具", "Using a tool");
}

function SubagentTurnView({
  turn,
  agent,
  emptyReply,
  waiting,
  onOpenFile,
  checkFiles,
  onOpenUrl,
  onOpenChatLink,
}: SubagentTurnProps) {
  const tr = useLanguage();
  const hasIntermediateSteps = turn.timelineBlocks.length > 0;
  const [stepsOpen, setStepsOpen] = useState(true);
  const [copied, setCopied] = useState(false);
  const stepsRegionId = useId();

  async function copyReply() {
    if (!turn.finalText) return;
    try {
      await navigator.clipboard.writeText(turn.finalText);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {}
  }

  const markdown = { onOpenChatLink, onOpenFile, onOpenUrl, knownFiles: turn.knownFiles, checkFiles };
  const showTurnBody =
    hasIntermediateSteps ||
    Boolean(turn.finalText) ||
    turn.turnRunning ||
    (turn.isLastTurn && (waiting || Boolean(emptyReply)));

  return (
    <div className="subagent-turn-group">
      {turn.userEntry && (
        <article className="message user-message subagent-user-message">
          <div className="user-bubble">
            <MarkdownContent text={turn.userEntry.text} {...markdown} />
          </div>
        </article>
      )}

      {showTurnBody && (
        <article className="message bot-message subagent-bot-message">
          <div className="codex-turn">
            {turn.turnRunning ? (
              <div className="turn-live-bar">
                <span className="turn-live-status">
                  <span className="codex-shimmer">{liveSubagentHeadline(turn.allToolEvents, tr)}</span>
                </span>
              </div>
            ) : <TurnStatus status={turn.isLastTurn ? agent.status : null} count={turn.allToolEvents.length}
              regionId={stepsRegionId} open={stepsOpen} toggle={hasIntermediateSteps ? () => setStepsOpen(!stepsOpen) : null} />}
            <TurnSteps blocks={turn.timelineBlocks} running={turn.turnRunning} open={stepsOpen || turn.turnRunning}
              regionId={stepsRegionId} markdown={markdown} />
            <TurnOutput model={turn} text={turn.finalText} markdown={markdown} />

            {turn.isLastTurn && !turn.finalText && waiting && (
              <p className="subagent-hint" role="status">
                <span className="codex-shimmer">{tr("正在等待子智能体输出", "Waiting for subagent output")}</span>
              </p>
            )}

            {turn.isLastTurn && !turn.finalText && !waiting && emptyReply && (
              <p className="subagent-hint">{emptyReply}</p>
            )}

            {turn.finalText && (
              <div className="codex-msg-actions">
                <button
                  type="button"
                  className="codex-action-icon"
                  aria-label={copied ? tr("已复制回复", "Reply copied") : tr("复制回复", "Copy reply")}
                  title={copied ? tr("已复制", "Copied") : tr("复制", "Copy")}
                  onClick={copyReply}
                >
                  {copied ? <Check size={13.5} /> : <Copy size={13.5} />}
                </button>
              </div>
            )}
          </div>
        </article>
      )}
    </div>
  );
}

function AgentTranscript({ agent, chatId, invoke, activeTab, open, back }: TranscriptProps & {agent: Subagent, back: () => void}) {
  const tr = useLanguage();
  const [result, setResult] = useState<{entries?: SubagentEntry[], error?: string} | null>(null);
  const [retry, setRetry] = useState(0);
  const [showScrollBottom, setShowScrollBottom] = useState(false);
  const view = useRef<HTMLDivElement>(null);
  const isAgentActive = active.has(agent.status);
  const stickToBottom = useRef(isAgentActive);

  useEffect(() => {
    if (!activeTab) return;
    let disposed = false;
    let busy = false;
    let pending = false;
    async function refresh() {
      if (disposed) return;
      if (busy) {
        pending = true;
        return;
      }
      busy = true;
      try {
        const entries: SubagentEntry[] = await invoke("agentTranscript", {
          chatId,
          botId: agent.botId,
          agentId: agent.id,
        });
        if (!disposed) {
          setResult((previous) => {
            const saved = previous?.entries;
            const same =
              saved?.length === entries.length &&
              entries.every((entry, index) => {
                const prior = saved[index];
                return prior && entry.id === prior.id && entry.role === prior.role &&
                  entry.text === prior.text &&
                  JSON.stringify(entry.meta || null) === JSON.stringify(prior.meta || null);
              });
            return same ? previous : { entries };
          });
        }
      } catch (error) {
        if (!disposed) setResult({ error: errorText(error) });
      } finally {
        busy = false;
        if (pending) {
          pending = false;
          void refresh();
        }
      }
    }
    void refresh();
    const unsubscribe = window.boteam?.subscribe(refresh);
    return () => {
      disposed = true;
      unsubscribe?.();
    };
  }, [agent.id, agent.botId, chatId, invoke, activeTab, retry]);

  useLayoutEffect(() => {
    const el = view.current;
    if (!el) return;
    if (stickToBottom.current && isAgentActive) {
      el.scrollTop = el.scrollHeight;
    }
    const dist = el.scrollHeight - el.clientHeight - el.scrollTop;
    setShowScrollBottom(dist > 160);
  }, [result, isAgentActive]);

  const checkFiles = useCallback<CheckFiles>(paths => invoke("panelExistingFiles", { paths, chatId, botId: agent.botId }),
    [invoke, chatId, agent.botId]);
  const handleOpenFile = useCallback<MarkdownLinks["onOpenFile"]>(
    (ref, event) => {
      if (!ref?.path) return;
      open?.({
        type: "file",
        botId: agent.botId,
        path: ref.path,
        line: ref.line ?? null,
        column: ref.column ?? null,
        endLine: ref.endLine ?? null,
        allowWorkspaceAbsolute: true,
      }, event);
    },
    [open, agent.botId],
  );

  const handleOpenUrl = useCallback<MarkdownLinks["onOpenUrl"]>(
    (url) => {
      if (!url) return;
      open?.({ type: "url", botId: agent.botId, url });
    },
    [open, agent.botId],
  );

  const handleOpenChatLink = useCallback<MarkdownLinks["onOpenChatLink"]>(
    (url) => {
      invoke("openChatLink", { url }).catch(() => {});
    },
    [invoke],
  );

  const provider = providerNames[agent.provider || ""];
  const model = [agent.model, agent.effort].filter(Boolean).join(" · ");
  const details = [provider, model].filter(Boolean).join(" · ");
  const waiting = active.has(agent.status);
  const entries = result?.entries || noEntries;
  const noReply = result?.entries && !entries.some((entry) => entry.role === "assistant");
  const blockedOnApproval = entries.some(
    (entry) => entry.role === "activity" && entry.text.includes("等待权限确认"),
  );
  const emptyReply = blockedOnApproval
    ? tr("该子智能体因调用需交互授权的工具已挂起中断，后续由主会话接管。", "This subagent was interrupted while waiting for interactive approval. The main chat will take over.")
    : agent.nativeThreadId && agent.provider === "antigravity"
      ? tr("已读取原生子会话，当前没有正文回复。", "The native subagent session has no reply yet.")
      : ({
          dispatched: tr("CLI 已确认派发，尚未提供子智能体会话或完成状态。", "The CLI accepted the task and has not yet provided a subagent session or completion status."),
          unconfirmed: tr("主任务已结束，暂未收到子智能体回复。", "The main task has ended without a subagent reply."),
        } as Record<string, string>)[agent.status] || tr("此任务没有可预览的子智能体回复。", "No subagent reply is available to preview.");

  const turns = useMemo(() => buildSubagentTurns(entries, waiting), [entries, waiting]);

  function jumpToBottom() {
    stickToBottom.current = true;
    setShowScrollBottom(false);
    view.current?.scrollTo({ top: view.current.scrollHeight, behavior: "smooth" });
  }

  return (
    <>
      <header className="subagent-heading">
        <IconButton icon={ArrowLeft} label={tr("返回子智能体列表", "Back to subagents")} onClick={back} />
        <SubagentGlyph seed={agent.avatarSeed} size={24} />
        <div className="subagent-identity">
          <h2 title={agent.name}>{agent.name}</h2>
          {details && <small title={details}>{details}</small>}
        </div>
        <State agent={agent} />
      </header>
      <div className="subagent-transcript-stage">
        <div
          className="subagent-transcript"
          ref={view}
          role="region"
          aria-label={tr("子智能体会话", "Subagent chat")}
          onScroll={(event) => {
            const el = event.currentTarget;
            const dist = el.scrollHeight - el.clientHeight - el.scrollTop;
            stickToBottom.current = dist < 64;
            setShowScrollBottom(dist > 160);
          }}
        >
          {!result ? (
            <p className="subagent-hint" role="status">
              <Spinner size={14} /> {tr("正在读取子智能体会话", "Loading subagent chat")}
            </p>
          ) : result.error ? (
            <p className="subagent-hint" role="alert">
              {result.error}{" "}
              <button
                type="button"
                className="text-btn"
                onClick={() => {
                  setResult(null);
                  setRetry((n) => n + 1);
                }}
              >
                {tr("重试", "Retry")}
              </button>
            </p>
          ) : turns.length > 0 ? (
            <div className="subagent-message-log">
              {turns.map((turn) => (
                <SubagentTurnView
                  key={turn.id}
                  turn={turn}
                  agent={agent}
                  emptyReply={noReply ? emptyReply : ""}
                  waiting={waiting}
                  onOpenFile={handleOpenFile}
                  checkFiles={checkFiles}
                  onOpenUrl={handleOpenUrl}
                  onOpenChatLink={handleOpenChatLink}
                />
              ))}
            </div>
          ) : (
            <>
              {waiting && (
                <p className="subagent-hint" role="status">
                  <span className="codex-shimmer">{tr("正在等待子智能体输出", "Waiting for subagent output")}</span>
                </p>
              )}
              {!waiting && <p className="subagent-hint">{emptyReply}</p>}
            </>
          )}
        </div>
        {showScrollBottom && (
          <button
            type="button"
            className="codex-float-scroll-btn conv-scroll-bottom"
            aria-label={tr("回到底部", "Back to bottom")}
            title={tr("回到底部", "Back to bottom")}
            onClick={jumpToBottom}
          >
            <ArrowDown size={15} />
          </button>
        )}
      </div>
    </>
  );
}

export function SubagentsPanel({ agents, agentKey, select, chatId, invoke, activeTab, open }: TranscriptProps & {agents: Subagent[], agentKey?: string | null, select: (key: string | null) => void}) {
  const tr = useLanguage();
  const agent = agents.find((item) => item.key === agentKey);
  if (agent) {
    return (
      <AgentTranscript
        key={agent.key}
        agent={agent}
        chatId={chatId}
        invoke={invoke}
        activeTab={activeTab}
        open={open}
        back={() => select(null)}
      />
    );
  }
  const groups = [
    { title: tr("进行中", "In progress"), items: agents.filter((item) => active.has(item.status)) },
    { title: tr("待确认", "Pending"), items: agents.filter((item) => awaiting.has(item.status)) },
    { title: tr("已结束", "Finished"), items: agents.filter((item) => !active.has(item.status) && !awaiting.has(item.status)) },
  ].filter((group) => group.items.length);
  return (
    <div className="subagent-list" aria-label={tr("子智能体列表", "Subagents")}>
      {!groups.length && <p className="subagent-hint">{tr("当前对话暂无子智能体记录。", "This chat has no subagents yet.")}</p>}
      {groups.map(({ title, items }) => (
        <section key={title} aria-label={title}>
          <h2>
            {title} <span>{items.length}</span>
          </h2>
          {items.map((item) => (
            <button type="button" key={item.key} className="subagent-row" onClick={() => select(item.key)}>
              <SubagentGlyph seed={item.avatarSeed} size={24} />
              <span className="subagent-title">
                <strong>{item.name}</strong>
                {(item.botName || item.provider) && (
                  <small>{[providerNames[item.provider || ""], item.botName].filter(Boolean).join(" · ")}</small>
                )}
              </span>
              <State agent={item} />
              <ChevronRight size={13} aria-hidden="true" />
            </button>
          ))}
        </section>
      ))}
    </div>
  );
}
