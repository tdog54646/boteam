import type { Account, Chat, CommandArgs, CommandCall, FileReference, Message, OpenChat, OpenDialog, Participant, PickId, QuestionRequest, Refresh, ShowError, Task, TaskEvent, Translate } from "./model.ts";
import { useFileMenu } from "./fileMenu";
import { buildTurnModel, chatTimeline } from "./turnModel";
import { switchReasonWords, usageLimitWords } from "./usageLimitWords";
import { useLanguage } from "./preferences";
import React, { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDown,
  ArrowRightLeft,
  Brain,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  KeyRound,
  Notebook,
  Paperclip,
  Pencil,
  Plug,
  ShieldCheck,
  Square,
} from "lucide-react";
import { isSystemAccount, shouldOfferAccountReauth } from "../shared/auth-errors.mts";
import { antigravityLocationMessage, isAntigravityLocationWarning } from "../shared/antigravity-errors.mts";
import { isBotImportLink, isWorkspaceLink, workspaceLinkPattern } from "../shared/chat-links.mts";
import { AttachmentPreview } from "./AttachmentPreview";
import { conversationSpeakers } from "./conversationActors";
import { BotAvatar } from "./BotAvatar";
import { BotServiceCard } from "./BotServiceCard";
import { BotItemReceipts, chatItemReceipts, ItemCommentLabel, type OpenReceipt } from "./BotItemReceipts";
import { DispatchFilePicker } from "./DispatchFiles.tsx";
import { BotDelegationAssignment, BotDelegationCards, ManagedWorkerCards } from "./BotDelegationCards";
import { delegationFinished } from "./botDelegationViews";
import { Composer, type ComposerBindings } from "./Composer";
import { TurnStatus, TurnSteps, TurnOutput } from "./TurnActivity";
import { MessageNavigator } from "./MessageNavigator";
import { historyContext } from "./history/window";
import { useReadingWindow } from "./history/useReadingWindow";
import { historyPages } from "./history/pages";
import { HistoryFind } from "./history/HistoryFind";
import { useMessageHistory, type ChatFocus } from "./history/useMessageHistory";
import { MessageQuote } from "./MessageQuote";
import { MessageCopyButton, SentMessageEditor } from "./SentMessage";
import { activeAgentStates } from "./subagentStatus";
import { TurnActions } from "./TurnActions";
import { Button, errorText, Modal, Notice, ProviderIcon } from "./ui";
import "./conversation.css";

import type { DelegationView } from "./botDelegationViews.ts";
import type { PanelTarget, PreviewSource, ShowPanel } from "./panels.ts";
import type { Subagent } from "./subagentStatus.ts";
import type { ToolEvent } from "./turnModel.ts";

type Answers = CommandArgs<"answerQuestions">["answers"];
type QuestionDrafts = Map<string,{answers: Answers; custom: Record<string,boolean>}>;
type Editing = Omit<CommandArgs<"editMessage">, "text">;
type TaskUpdates = Map<string, Task> | null;
type RenderGroup = (messages: Message[], updates?: TaskUpdates) => React.ReactNode;
function UsageSwitch({next,busy,choose}: {
  next: NonNullable<NonNullable<Task["usageLimit"]>["next"]>; busy:boolean; choose:(enableAuto:boolean)=>void;
}) {
  const t = useLanguage();
  const [open,setOpen] = useState(false);
  const [enable,setEnable] = useState(false);
  return <>
    <button type="button" className="text-btn" disabled={busy} onClick={()=>setOpen(true)}>
      {t("切换账户并继续","Switch account and continue")}
    </button>
    {open && <Modal title={t("使用其他账户继续？","Continue with a different account?")} onClose={()=>setOpen(false)}>
      <p className="usage-switch-copy">{t("将切换到 ","Switch to ")}<strong>{next.label}</strong>
        {t("，使用当前聊天记录和附件继续这条回复。此账户也将用于后续普通聊天和新终端。",
          " and continue this reply with the chat history and attachments. Future chats and new terminals will also use this login.")}</p>
      {!next.automatic && <label className="usage-switch-check">
        <input type="checkbox" checked={enable} onChange={e=>setEnable(e.target.checked)}/>
        {t("以后达到用量上限时自动切换可用账户","Automatically switch to an available account at future limits")}
      </label>}
      <div className="form-actions">
        <Button onClick={()=>setOpen(false)}>{t("取消","Cancel")}</Button>
        <Button variant="primary" onClick={()=>{setOpen(false);choose(enable);}}>{t("切换并继续","Switch and continue")}</Button>
      </div>
    </Modal>}
  </>;
}

type TurnAction = "chooseDispatchFiles" | "cancel" | "continueUsageLimit" | "cancelUsageLimitContinue" | "answerQuestions" | "approve";
interface ConversationProps extends ComposerBindings {
  refresh: Refresh;
  chat: Chat;
  agents: Subagent[];
  open: OpenDialog;
  onOpenChat: OpenChat;
  focusRequest?: ChatFocus | null;
  onFocused: () => void;
  onForkTurn: (messageId: string, inNewWorktree?: boolean) => void;
  openWorkspace: ShowPanel;
  restoreChat: () => void;
  openBotItem: OpenReceipt;
  openBotSettings: PickId;
  onError: ShowError;
}
interface RowActions extends Pick<ConversationProps, "openBotItem" | "onForkTurn"> {
  openTask: OpenChat;
  openMessage: PickId;
  beginEdit: (message: Message) => void;
  cancelEdit: () => void;
  sendEdit: (text: string) => Promise<void>;
}
interface ViewInput extends Pick<ConversationProps, "invoke" | "open" | "onError" | "openWorkspace">,
  ReturnType<typeof historyContext> {
  jobs: Task[];
  group: boolean;
  pausedBot?: Participant | false;
  tr: Translate;
  actions: React.RefObject<RowActions>;
  questionDrafts: QuestionDrafts;
}
type ConversationView = ReturnType<typeof conversationView>;
interface MessageRowProps {
  message: Message;
  task?: Task;
  pending?: Task[];
  quoted?: Message;
  edit: Editing | null;
  view: ConversationView;
}
interface AssistantProps {
  message: Message | null;
  task?: Task;
  annotationSource?: PreviewSource;
  view: ConversationView;
}
interface HeaderProps {
  task: Task;
  bot?: Participant;
  account?: Pick<Account, "provider">;
  showName: boolean;
  duration: string;
  expanded: boolean;
  onToggle?: () => void;
  regionId: string;
  children: React.ReactNode;
}
interface NoteProps { event: TaskEvent; onOpen: PickId }



const localTime = (s: string, tr: Translate) =>
  s && !Number.isNaN(Date.parse(s))
    ? new Date(s).toLocaleTimeString(tr("zh-CN", "en"), {
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      })
    : "";

function toEpochMs(value: unknown) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value) {
    const asNum = Number(value);
    if (Number.isFinite(asNum)) return asNum;
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return null;
}

export function formatCodexDuration(totalSeconds: number) {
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

function useLiveTick(enabled: boolean) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!enabled) return undefined;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [enabled]);
  return now;
}

function waitingFor(task: Task, tr: Translate) {
  if (task.approval?.kind === "dispatchFiles") return tr("等待选择附件", "Awaiting file selection");
  return task.approval?.kind === "questions" ? tr("等待回答", "Awaiting an answer") : tr("等待审批", "Awaiting approval");
}

function liveTurnHeadline(task: Task | null | undefined, resolvedAgents: Subagent[], toolEvents: ToolEvent[], tr: Translate) {
  if (!task) return tr("正在运行", "Running");
  if (task.status === "queued") return tr("等待运行", "Queued");
  if (task.status === "approval") {
    return waitingFor(task,tr);
  }
  if (resolvedAgents.some((a) => activeAgentStates.has(a.status))) {
    return tr("子智能体正在运行", "Subagents running");
  }
  const latestRunningTool = toolEvents.findLast((e) => e.status === "running");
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

export function NativeQuestions({ request, busy, submit, drafts }: {
  request: QuestionRequest; busy: boolean; submit: (answers: Answers) => void; drafts?: QuestionDrafts;
}) {
  const tr = useLanguage();
  const [answers, setAnswers] = useState<Answers>(()=>drafts?.get(request.id)?.answers ?? {});
  const [custom, setCustom] = useState<Record<string, boolean>>(()=>drafts?.get(request.id)?.custom ?? {});
  useLayoutEffect(()=>{ drafts?.set(request.id,{answers,custom}); },[drafts,request.id,answers,custom]);
  const answer = (id: string, value: string) => setAnswers((previous) => ({ ...previous, [id]: value }));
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
          disabled={busy || request.questions.some((q) => !Object.hasOwn(answers, q.id) || !answers[q.id]?.trim())}
        >
          {tr("提交回答", "Submit answers")}
        </Button>
      </div>
    </form>
  );
}

function delegationProgress(rows: DelegationView[] | null | undefined, botName: (id: string) => string, tr: Translate) {
  if (!rows?.[0]) return "";
  const first = rows[0];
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

function DelegationTurnHeader({task, bot, account, showName, duration, expanded, onToggle, regionId, children}: HeaderProps) {
  const tr = useLanguage();
  let label: string;
  switch (task.status) {
    case "queued": label = tr("等待运行", "Queued"); break;
    case "approval": label = waitingFor(task,tr); break;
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

function BotContextNote({ event, onOpen }: NoteProps) {
  const tr = useLanguage();
  const changed = event.changed;
  if (!Array.isArray(changed) || !changed.length) return null;
  const section = changed.length === 1 && changed[0] ? changed[0] : "main";
  const text = changed.map(key => key === "soul"
    ? tr("已应用更新后的灵魂", "Updated soul applied")
    : tr("记忆已在此聊天之外编辑", "Memory edited outside this chat")).join(" · ");
  return <div className="bot-context-note">
    <Notebook size={14} aria-hidden="true"/>
    <button type="button" title={text} onClick={() => onOpen(section)}>{text}</button>
  </div>;
}

function BotTidyNote({ note, onOpen }: {note: NonNullable<Chat["tidyNotes"]>[number]; onOpen: PickId}) {
  const tr = useLanguage();
  const count = tr(`${note.changes} 项更改`, `${note.changes} ${note.changes === 1 ? "change" : "changes"}`);
  return <p className="bot-tidy-note">
    {tr("已整理记忆", "Tidied memory")} · <button type="button" aria-label={tr("查看 ", "Review ") + count}
      onClick={() => onOpen(note.runId)}>{count}</button>
  </p>;
}

function MemoryReceipt({ event, onOpen }: NoteProps) {
  const tr = useLanguage();
  const data = event.memory;
  const notices: Record<string, string> = {
    conflict: tr("记忆已更新，已跳过冲突的变更。", "Skipped a conflicting change to a newer memory."),
    ambiguous: tr("目标不明确，请指定要变更的记忆。", "Please specify which memory to change."),
    not_found: tr("未找到匹配的记忆，请确认原文。", "No matching memory found. Check the original wording."),
  };
  const notice = notices[event.status || ""];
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
    {([[tr("新增", "Added"), added], [tr("移除", "Removed"), removed], [tr("笔记", "Notes"), topics]] as const).map(([label, rows]) =>
      rows.length > 0 && <ul key={label}>{rows.map((line, i) => <li key={i}><small>{label}</small>{line}</li>)}</ul>)}
    {memory && <button type="button" className="text-btn" onClick={() => onOpen("memory")}>{tr("查看记忆", "Open memory")}</button>}
    {soul && <button type="button" className="text-btn" onClick={() => onOpen("soul")}>{tr("查看灵魂", "Open soul")}</button>}
  </details>;
}

function AssistantTurnBody({ message, task, annotationSource, view }: AssistantProps) {
  const { tr, agentsByKey, byBot, byAccount, byReview, memberIds, showAuthor, botName, delegation,
    invoke, onError, openWorkspace, openBotItem, onLogin, onConfigureChannel, openTask: onOpenTask } = view;
  const author = message?.botId ?? task?.botId ?? "";
  const bot = byBot.get(author);
  const account = byAccount.get(task?.accountId || bot?.accountId || "");
  const switched = task?.botId?.startsWith("agent:") && task.events?.findLast(e=>e.kind==="meta" && e.label==="account-switch");
  // Display the local label or a masked login, never a raw CLI identifier.
  const login = switched && task?.identity?.match(/^([^@\s])[^@\s]*(@[^@\s]+)$/);
  const destination = account && (isSystemAccount(account) ? tr("系统默认","System default")
    : account.note || (login && login[1]+"•••"+login[2]));
  const review = task && byReview.get(task.id);
  const fileBotId = review?.mode === "review" ? review.writerId : undefined;
  const fileTaskId = review?.detachedSession ? task?.id : undefined;
  const guest = !memberIds.has(author);
  const itemReceipts = view.itemReceipts.tasks.get(task?.id || "");
  const delegatedWork = task && delegation.outgoing.get(task.id);
  const relatedDelegation = task && delegation.byTask.get(task.id);
  const delegationStatus = delegationProgress(delegatedWork, botName, tr);
  const recipientNames = message?.recipients?.map(botName);
  const messageId = message?.id;
  const onFork = messageId ? (newWorktree?: boolean) => view.onForkTurn(messageId, newWorktree) : undefined;
  // Older agy versions reported the standalone regional warning as a completed reply.
  if (message && task?.status === "done" && account?.provider === "antigravity" &&
      task.totalTokens == null && isAntigravityLocationWarning(message.text) &&
      !message.segments?.some(segment => segment?.phase === "final_answer")) {
    message = { ...message, text: "", segments: [] };
    task = { ...task, status: "failed", error: antigravityLocationMessage };
  }
  const [stepsOverride, setStepsOpen] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [taskActionError, setTaskActionError] = useState("");
  const [confirmStop, setConfirmStop] = useState(false);
  const stepsRegionId = useId();

  const model = useMemo(() => buildTurnModel(message, task, agentsByKey), [message, task, agentsByKey]);
  const { isRunning, timelineBlocks, finalSegment, resolvedAgents, allToolEvents, knownFiles } =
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

  const locationFailure = task?.status === "failed" && task.error === antigravityLocationMessage;
  const botId = message?.botId || task?.botId || bot?.id;
  const dispatch = delegatedWork?.[0] || relatedDelegation;
  const stepsOpen = stepsOverride ?? (!dispatch || isRunning);
  const stepsVisible = dispatch ? stepsOpen : stepsOpen || isRunning;
  const canStopBatch = dispatch && !dispatch.stopped && (isRunning || (delegatedWork?.length && !dispatch.resumeTaskId));
  const stopBatchLabel = tr("停止整批派工", "Stop all delegated work");

  const fileMenu = useFileMenu(invoke);
  const checkFiles = useCallback((paths: string[]) => invoke("panelExistingFiles", {
    paths, chatId: message?.chatId || task?.chatId, botId: fileBotId || botId, fileTaskId,
  }), [invoke, message?.chatId, task?.chatId, fileBotId, botId, fileTaskId]);
  const handleOpenFile = useCallback(
    (ref: FileReference, event?: React.MouseEvent) => {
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
      } satisfies PanelTarget;
      const preview = () => openWorkspace?.(file);
      if (event) fileMenu(event, { ...file, chatId: message?.chatId || task?.chatId }, preview);
      else preview();
    },
    [openWorkspace, botId, fileBotId, fileTaskId, fileMenu, message?.chatId, task?.chatId],
  );

  const handleOpenUrl = useCallback(
    (url: string) => {
      if (!url) return;
      openWorkspace?.({ type: "url", url, botId });
    },
    [openWorkspace, botId],
  );

  const handleOpenChatLink = useCallback(
    (url: string) => {
      invoke("openChatLink", { url }).catch((err: unknown) => onError?.(errorText(err)));
    },
    [invoke, onError],
  );

  const handleSelectAgent = useCallback(
    (agentKey: string) => {
      openWorkspace?.({ type: "agents", agentKey, botId });
    },
    [openWorkspace, botId],
  );

  async function act(...call: CommandCall<TurnAction>) {
    setTaskActionError("");
    setBusy(true);
    try {
      await invoke(...call);
    } catch (err) {
      setTaskActionError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  const approval = task?.approval;
  const usageLimit = task?.usageLimit;
  const slashSuffix = task?.runSettings?.slashCommand ? ` · /${task.runSettings.slashCommand}` : "";
  const markdown = { onOpenChatLink: handleOpenChatLink, onOpenFile: handleOpenFile, onOpenUrl: handleOpenUrl, knownFiles, checkFiles };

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
          {task && !dispatch?.stopped && (!canStopBatch || !confirmStop) && <button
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
      ) : <TurnStatus status={task?.status} duration={durationLabel} showTime={elapsedSeconds != null && elapsedSeconds >= 2}
        regionId={stepsRegionId} open={stepsOpen} toggle={hasIntermediateSteps ? () => setStepsOpen(!stepsOpen) : null} />}

      {dispatch && canStopBatch && confirmStop && <div className="delegation-stop-confirm" role="group" aria-label={stopBatchLabel}>
        <span>{tr("同时停止这批派工中尚未结束的任务？", "Also stop any unfinished work in this delegation?")}</span>
        <button type="button" className="text-btn" disabled={busy} onClick={() => setConfirmStop(false)}>{tr("取消", "Cancel")}</button>
        <button type="button" className="text-btn" disabled={busy} onClick={async () => {
          await act("cancel", { taskId: dispatch.parentTaskId });
          setConfirmStop(false);
        }}>{stopBatchLabel}</button>
      </div>}

      {switched && <div className="turn-account-change" role="status">
        <ArrowRightLeft size={13} aria-hidden="true"/>
        <span>{switched.status==="limit" ? tr("已达用量上限，已切换账户继续","Usage limit reached. Switched accounts to continue.")
          : tr("已切换账户","Account switched")}{destination && <> · <bdi>{destination}</bdi></>}</span>
      </div>}
      {task?.events?.filter(event => event.kind === "botContext").map((event, index) =>
        <BotContextNote key={index} event={event} onOpen={section => botId && openWorkspace?.({ type: "botProfile", botId, section })}/>)}

      <TurnSteps blocks={timelineBlocks} running={isRunning} open={stepsVisible} regionId={stepsRegionId}
        markdown={markdown} source={annotationSource} onSelectAgent={handleSelectAgent} />
      <BotDelegationCards work={delegatedWork} onOpenTask={onOpenTask} onDelivery={entry => openWorkspace({
        type: "changes", botId: entry.childBotId, delivery: {kind:"member",taskId:entry.childTaskId},
        title: [tr("交付", "Delivery"),entry.targetName].filter(Boolean).join(" · "),
      })}/>
      {task?.memberDelivery && <button type="button" className="text-btn delivery-link" onClick={() => openWorkspace({
        type: "changes", botId: task.botId, delivery: {kind:"member",taskId:task.id},
        title: [tr("交付", "Delivery"),bot?.name].filter(Boolean).join(" · "),
      })}>{tr("查看交付", "View delivery")}</button>}
      {task?.workers && <ManagedWorkerCards plan={task.workers} busy={busy}
        onDelivery={job => openWorkspace({type:"changes", botId:task.botId, title:tr("交付 · ", "Delivery · ")+job.key,
          delivery:{kind:"worker",jobId:job.id,parentTaskId:task.id}})}
        stop={()=>act("cancel",{taskId:task.id})}/>}
      <BotItemReceipts entries={itemReceipts} onOpen={openBotItem} />
      {task?.serviceCards?.map(card=><BotServiceCard key={card.id} card={card} invoke={invoke}/>)}
      {delegationStatus && !isRunning && <div className="delegation-progress">{delegationStatus}</div>}
      {dispatch && task?.status === "running" && !hasIntermediateSteps && !finalSegment?.text && (
        <div className="delegation-working"><span aria-hidden="true" />{liveTurnHeadline(task, resolvedAgents, allToolEvents, tr)}</div>
      )}
      <TurnOutput model={model} text={finalSegment?.text} source={annotationSource} markdown={markdown}
        showChanges={() => openWorkspace?.({ type: "changes", botId: fileBotId || botId, fileTaskId })} />

      {task?.events?.filter(event => event.kind === "memoryReceipt").map((event, index) =>
        <MemoryReceipt key={index} event={event} onOpen={section => botId && openWorkspace?.({ type: "botProfile", botId, section })}/>)}

      {/* Errors, re-auth, & interactive approval / NativeQuestions */}
      {task?.status === "quota" && usageLimit && <div className="usage-limit-notice" role="status">
        <span>{usageLimitWords(usageLimit,tr)}</span>
        {usageLimit.reason && <span>{switchReasonWords(usageLimit.reason,tr)}</span>}
        <button className="text-btn" type="button" disabled={busy || usageLimit.queued} onClick={() => act("continueUsageLimit",{taskId:task.id,endedAt:usageLimit.endedAt})}>
          {tr("现在继续","Continue now")}</button>
        {usageLimit.next && <UsageSwitch key={usageLimit.next.id+usageLimit.endedAt} next={usageLimit.next}
          busy={busy || usageLimit.queued} choose={enableAuto=>act("continueUsageLimit",{
            taskId:task.id,endedAt:usageLimit.endedAt,switchTo:usageLimit.next!.id,enableAuto,
          })}/>}
        {usageLimit.automatic && <button className="text-btn" type="button" disabled={busy}
          onClick={() => act("cancelUsageLimitContinue",{taskId:task.id,endedAt:usageLimit.endedAt})}>{tr("取消自动继续","Cancel auto-continue")}</button>}
      </div>}
      {task?.status === "failed" && task.error && <div className="task-error">{locationFailure
        ? tr(antigravityLocationMessage, "Google rejected this Antigravity request because the region is unsupported (400 FAILED_PRECONDITION). Use the service in a supported region or select another available bot.")
        : task.error}</div>}
      {locationFailure && onConfigureChannel &&
        <button type="button" className="text-btn" onClick={onConfigureChannel}>{tr("更换频道 Bot", "Change channel bot")}</button>}
      {!locationFailure && account && shouldOfferAccountReauth(task, account) && (
        <button type="button" className="text-btn reauth" onClick={() => onLogin(account.id)}>
          <KeyRound size={12} />
          {tr("重新授权", "Reauthorize")}
        </button>
      )}
      {task?.status === "approval" && approval?.kind === "questions" && (
        <NativeQuestions
          key={approval.id}
          request={approval}
          drafts={view.questionDrafts}
          busy={busy}
          submit={(answers) => act("answerQuestions", { taskId: task.id, requestId: approval.id, answers })}
        />
      )}
      {task?.status === "approval" && approval?.kind === "dispatchFiles" && (
        <DispatchFilePicker key={approval.id} request={approval} busy={busy}
          submit={attachmentIds => act("chooseDispatchFiles", { taskId:task.id, requestId:approval.id, attachmentIds })} />
      )}
      {task?.status === "approval" && approval && approval.kind !== "questions" && approval.kind !== "dispatchFiles" && (
        <div className="approval">
          <strong>
            <ShieldCheck size={15} />
            {approval.title || tr("原生工具请求权限", "The CLI requested permission")}
          </strong>
          {approval.detail && <pre>{approval.detail}</pre>}
          <div className="actions">
            <Button
              disabled={busy}
              onClick={() =>
                act("approve", {
                  taskId: task.id,
                  approvalId: approval.id,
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
                  approvalId: approval.id,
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

// Snapshot-level projections stay referentially stable during reply updates.
function conversationView({ chat, members, agents, accounts, bots, channelId, delegation, groupReviews,
  jobs, group, pausedBot, tr, invoke, open, onError, openWorkspace, actions, questionDrafts }: ViewInput) {
  const speakers = conversationSpeakers(chat, members, bots, jobs);
  const byBot = new Map<string, Participant>((chat.kind === "agent" ? speakers : bots).map(bot => [bot.id, bot]));
  for (const peer of chat.peerMembers || []) if (!byBot.has(peer.id)) byBot.set(peer.id, peer);
  const botName = (id: string) => byBot.get(id)?.name || tr("已归档 Bot", "Archived bot");
  const sentExtensions = new Map<string, string[]>();
  for (const job of jobs) {
    const labels = job.runSettings?.extensionLabels;
    if (!labels?.length) continue;
    const prefix = group ? botName(job.botId) + " · " : "";
    const chips = sentExtensions.get(job.messageId) || [];
    sentExtensions.set(
      job.messageId,
      chips.concat(labels.map((label) => prefix + label)),
    );
  }
  function chatLink(url: string, children: React.ReactNode, key: number) {
    return (
      <a
        className="chat-deeplink"
        key={key}
        href={url}
        onClick={(event) => {
          event.preventDefault();
          invoke("openChatLink", { url }).catch((error: unknown) => onError(errorText(error)));
        }}
      >
        {children}
      </a>
    );
  }
  function linkChatText(text: string) {
    if (typeof text !== "string" || !text.toLowerCase().includes("boteam://")) return text;
    return text
      .split(workspaceLinkPattern)
      .map((part, index) => (isWorkspaceLink(part) ? chatLink(part, isBotImportLink(part) ? tr("导入分享的 Bot", "Import shared bot") : part, index) : part));
  }

  return {
    chat, group, pausedBot, byBot, botName, tr, delegation, sentExtensions, linkChatText, questionDrafts,
    memberIds: new Set(members.map(bot => bot.id)),
    showAuthor: group || speakers.length > 1,
    byAccount: new Map(accounts.map(account => [account.id, account])),
    byReview: new Map(groupReviews?.map(row => [row.reviewTaskId, row])),
    agentsByKey: new Map(agents.map(agent => [agent.key, agent])),
    itemReceipts: chatItemReceipts(bots, chat.id),
    sentTime: new Intl.DateTimeFormat(tr("zh-CN", "en"), {
      weekday: "short", hour: "2-digit", minute: "2-digit", hour12: false,
    }),
    invoke, onError, openWorkspace,
    onLogin: (id: string) => open({ type: "login", id }),
    onConfigureChannel: channelId ? () => open({ type: "channelSetup", id: channelId }) : undefined,
    openBotItem: (...args: Parameters<OpenReceipt>) => actions.current.openBotItem(...args),
    openTask: (...args: Parameters<OpenChat>) => actions.current.openTask(...args),
    openMessage: (id: string) => actions.current.openMessage(id),
    onForkTurn: (...args: Parameters<RowActions["onForkTurn"]>) => actions.current.onForkTurn(...args),
    beginEdit: (message: Message) => actions.current.beginEdit(message),
    cancelEdit: () => actions.current.cancelEdit(),
    sendEdit: (text: string) => actions.current.sendEdit(text),
  };
}

function PendingTurns({ tasks, view, hidden }: {tasks?: Task[]; view: ConversationView; hidden?: boolean}) {
  return tasks?.map(task => (
    <div key={task.id} id={`turn-task-${task.id}`} tabIndex={-1} className="pending-turn" hidden={hidden}>
      <AssistantTurnBody message={null} task={task} view={view} />
    </div>
  ));
}

const MessageRow = React.memo(function MessageRow({ message: m, task, pending, quoted, edit, view }: MessageRowProps) {
  const { chat, group, pausedBot, byBot, botName, tr, delegation, sentExtensions, linkChatText, sentTime,
    openTask, itemReceipts, openBotItem, beginEdit, cancelEdit, sendEdit, onError } = view;
  const assignment = delegation.incoming.get(m.id);
  const bot = byBot.get(m.botId || "");
  const user = m.author === "user";
  const sender = user && m.name && m.name !== "我" ? m.name : null;
  const own = user && !sender && !chat.channelBotId;
  const editingId = edit?.messageId;
  const editing = editingId === m.id;
  const editable = own && !chat.archived && !pausedBot && m.editable !== false;
  const annotationSource = !chat.archived && !pausedBot && m.author !== "system" ? {
    "data-annotation-source": sender || (user ? tr("你的消息", "Your message") : m.name || bot?.name || "Bot"),
    "data-annotation-source-id": m.id,
    "data-annotation-bot-id": m.author === "bot" ? m.botId : undefined,
  } : undefined;


  return (
    <article id={`message-${m.id}`} tabIndex={-1} className={`message ${user ? "user-message" : "bot-message"}`}>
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
                onClick={() => view.openMessage(quoted.id)}
              >
                <MessageQuote message={quoted} descriptionId={`quote-preview-${m.id}`} />
              </button>
            )}
            {m.attachments?.length > 0 && (
              <div className="sent-attachments">
                {m.attachments.map((file) => (
                  <span key={file.id} title={file.name}>
                    <AttachmentPreview file={file} scope={m.chatId} defer />
                    <Paperclip size={13} />
                    <span>{file.name}</span>
                  </span>
                ))}
              </div>
            )}
            {sentExtensions.has(m.id) && (
              <div className="sent-attachments" aria-label={tr("已发送扩展", "Sent extensions")}>
                {sentExtensions.get(m.id)?.map((label, index) => (
                  <span key={index}>
                    <Plug size={13} />
                    {label}
                  </span>
                ))}
              </div>
            )}
            {!editing && <div {...annotationSource}>{linkChatText(m.text)}</div>}
          </div>
          {editing && edit ? (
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
        <div id={task ? `turn-task-${task.id}` : undefined} tabIndex={task ? -1 : undefined}>
          <AssistantTurnBody message={m} task={task} view={view} annotationSource={annotationSource} />
        </div>
      )}
      <PendingTurns tasks={pending} view={view} />
    </article>
  );
});

export function Conversation({
  chat,
  members,
  state,
  agents,
  invoke,
  refresh,
  open,
  onOpenChat,
  focusRequest,
  onFocused,
  onForkTurn,
  onNewDraft,
  openWorkspace,
  sourceControl,
  onDraftFiles,
  restoreChat,
  openBotPanel,
  openBotItem,
  openBotSettings,
  onError,
  firstProject,
}: ConversationProps) {
  const tr = useLanguage();
  const { accounts, bots, channels, delegation, groupReviews, tasks } = state;
  const [edit, setEdit] = useState<Editing | null>(null);
  const { rows, messages, remote, showingAll, reset:resetReadingRange } = useReadingWindow(state,invoke,refresh,onError,edit?.messageId);
  const expandedContext = useRef<ReturnType<typeof historyContext> | null>(null);
  const context = useMemo(
    () => historyContext({ chat, members, agents, accounts, bots, channels, delegation, groupReviews },
      showingAll ? expandedContext.current : null),
    [chat, members, agents, accounts, bots, channels, delegation, groupReviews, showingAll],
  );
  useLayoutEffect(() => {
    expandedContext.current = showingAll ? context : null;
  }, [context, showingAll]);
  const {timeline,taskTimeline} = rows;
  const jobs = useMemo(() => taskTimeline.filter(t => t.chatId === chat.id), [taskTimeline, chat.id]);
  // A backfill may move the question into another group. Retain only
  // in-flight answers, scoped to this conversation and this window.
  const [questionDrafts] = useState<QuestionDrafts>(()=>new Map());
  useLayoutEffect(()=>{
    if (!questionDrafts.size) return;
    const active = new Set(jobs.filter(job=>job.status==="approval").map(job=>job.approval?.id));
    for (const id of questionDrafts.keys()) if (!active.has(id)) questionDrafts.delete(id);
  },[questionDrafts,jobs]);
  const liveJobs = useMemo(() => {
    if (tasks === state.taskTimeline) return null;
    const updates = new Map<string, Task>();
    tasks.forEach((task, i) => { if (task !== state.taskTimeline[i]) updates.set(task.id, task); });
    return updates;
  }, [tasks, state.taskTimeline]);
  const { chat: historyChat, delegation: historyDelegation } = context;
  const group = chat.kind === "group";
  const pausedBot = !group && context.members.find(member => member.paused);
  const { byTask, pending, parentIds, publicMessages, positions, turns, liveMessages, latest: latestVisible } = useMemo(
    () => chatTimeline(timeline, historyChat, jobs, historyDelegation.continuationInputs, rows),
    [timeline, historyChat, jobs, historyDelegation, rows],
  );
  const followupAnchor = latestVisible?.author === "bot" &&
    (latestVisible.peerAnswer || byTask.get(latestVisible.taskId || "")?.status === "done") ? latestVisible.id : null;
  const bottom = useRef<HTMLDivElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const navigatorScrollTop = useRef<number | null>(null);
  const [showScrollBottom, setShowScrollBottom] = useState(false);
  const editingId = edit && parentIds.has(edit.messageId) ? edit.messageId : null;
  const pages = useMemo(() => historyPages(timeline, positions, liveMessages, rows), [timeline, positions, liveMessages, rows]);
  const history = useMessageHistory(pages, scroll, !!editingId, remote);
  useLayoutEffect(()=>{
    const editor = document.activeElement;
    if (editingId && editor instanceof HTMLTextAreaElement && editor.form?.classList.contains("sent-message-editor") &&
      scroll.current?.contains(editor)) editor.form.scrollIntoView({ block: "nearest" });
  },[editingId, timeline]);
  const { start, end, reveal, jump } = history;
  const attention = [...rows.requests].find(([taskId,id])=>
    byTask.has(taskId) && parentIds.has(id) && !pages.visible(id,start,end));
  function beginEdit(message: Message) {
    const last = state.messages.findLast(m => m.chatId === chat.id);
    if (!last) return;
    setEdit({
      chatId: chat.id,
      messageId: message.id,
      expectedCreatedAt: message.createdAt,
      expectedLastMessageId: last.id,
      expectedLastCreatedAt: last.createdAt,
    });
  }

  function cancelEdit() {
    setEdit(null);
    requestAnimationFrame(() => {
      const article = document.getElementById(`message-${editingId}`);
      article?.querySelector<HTMLButtonElement>(".sent-edit-button")?.focus({ preventScroll: true });
    });
  }

  async function sendEdit(text: string) {
    if (!edit) return;
    await invoke("editMessage", { ...edit, text });
    // Editing replaces the entire following branch, including its cursors.
    // Never attempt to reveal the deleted last message after a successful send.
    follow.current = true;
    setShowScrollBottom(false);
    setEdit(null);
    resetReadingRange();
    history.reset();
  }

  const alignBottom = useCallback(() => {
    // Include the log's bottom padding, including after thumbnails reflow.
    const log = scroll.current;
    if (log && bottom.current) log.scrollTop = log.scrollHeight;
  }, []);
  useEffect(() => {
    if (follow.current && !editingId) alignBottom();
  }, [messages, tasks, editingId, alignBottom]);

  const focusTurn = useCallback((message: HTMLElement, taskId?: string) => {
    // An initial scroll to the tail can finish while an older page is loading.
    // Stop following again at the actual jump, after the target is mounted.
    follow.current = false;
    const turn = taskId && document.getElementById(`turn-task-${taskId}`);
    const request = turn && turn.querySelector<HTMLElement>(".approval");
    const target = taskId && (document.getElementById(`delegation-assignment-${taskId}`) || turn);
    const focus = target && scroll.current?.contains(target) ? target : message;
    focus.focus({ preventScroll: true });
    (request || focus).scrollIntoView({ block: "center" });
  }, []);

  const openMessage = useCallback((id: string, taskId?: string) => {
    follow.current = false;
    reveal(id, message => focusTurn(message, taskId));
  }, [reveal, focusTurn]);

  const focusTask = useCallback((taskId: string) => {
    const turn = document.getElementById(`delegation-assignment-${taskId}`)
      || document.getElementById(`turn-task-${taskId}`);
    if (turn && scroll.current?.contains(turn) && !turn.closest('[hidden]')) {
      focusTurn(turn, taskId);
      return true;
    }
    const task = byTask.get(taskId);
    if (!task || !parentIds.has(task.messageId) && !timeline.some(m=>m.taskId===taskId)) {
      follow.current = false;
      return jump({taskId}, message => focusTurn(message, taskId));
    }
    const id = delegation.incoming.has(task.messageId) ? task.messageId
      : timeline.find(m => m.taskId === taskId && parentIds.has(m.id))?.id ?? task.messageId;
    if (!parentIds.has(id)) return false;
    openMessage(id, taskId);
    return true;
  }, [byTask, delegation.incoming, openMessage, parentIds, timeline, jump, focusTurn]);

  useEffect(() => {
    if (focusRequest?.chatId !== chat.id || "find" in focusRequest) return;
    if ("messageId" in focusRequest) openMessage(focusRequest.messageId);
    else if (!focusTask(focusRequest.taskId)) return;
    onFocused();
  }, [chat.id, focusTask, onFocused, focusRequest, openMessage]);

  function openTask(chatId: string, taskId?: string) {
    if (chatId === chat.id) { if (taskId) focusTask(taskId); }
    else onOpenChat(chatId, taskId);
  }

  // Event handlers must see the latest message at edit time, even when React
  // can reuse an earlier row throughout a long stream.
  const actions = useRef<RowActions>({ beginEdit, cancelEdit, sendEdit, openBotItem, openTask, openMessage, onForkTurn });
  useLayoutEffect(() => {
    actions.current = { beginEdit, cancelEdit, sendEdit, openBotItem, openTask, openMessage, onForkTurn };
  });
  const view = useMemo(() => conversationView({
    ...context, jobs, group, pausedBot, tr, invoke, open, onError, openWorkspace, actions, questionDrafts,
  }), [context, jobs, group, pausedBot,
    tr, invoke, open, onError, openWorkspace, questionDrafts]);
  const { byAccount } = view;
  // Retain stable group keys when prepending history. During a stream React
  // only needs new elements for the group containing the live reply.
  const { notes, renderRows } = useMemo(() => {
    const notes = new Map<string | null, React.ReactNode[]>();
    for (const note of historyChat.tidyNotes || []) {
      const anchor = note.after && parentIds.has(note.after) ? note.after : null;
      if (!notes.has(anchor)) notes.set(anchor, []);
      notes.get(anchor)?.push(<BotTidyNote key={note.runId} note={note}
        onOpen={memoryRunId => historyChat.homeBotId && openWorkspace?.({ type: "botProfile", botId: historyChat.homeBotId, section: "memory", memoryRunId })}/>);
    }
    const row = (m: Message, updates?: TaskUpdates) => (
      <React.Fragment key={m.id}>
        <MessageRow message={m} task={m.taskId ? updates?.get(m.taskId) || byTask.get(m.taskId) : undefined} pending={pending.get(m.id)}
          quoted={publicMessages.get(m.replyToMessageId || "")} edit={editingId ? edit : null} view={view} />
        {notes.get(m.id)}
      </React.Fragment>
    );
    const groups: RenderGroup[] = [];
    for (const page of pages.mounted(start, end)) {
      const slots = positions.slice(page.start, page.end);
      // Keep the active editor mounted if a page boundary moves under it.
      const key = editingId && slots.some(i => timeline[i]?.id === editingId) ? "edit:" + editingId : "page:" + page.first;
      const group: RenderGroup = (rows, updates) => <div className="message-group" key={key} hidden={page.hidden}
        data-history={rows === timeline && !updates ? "" : undefined}>
        {slots.map(i => {
          const message = rows[i];
          return message && row(message, updates);
        })}
      </div>;
      const history = group(timeline);
      groups.push((live, updates) => slots.some(i => live[i] !== timeline[i] || updates?.has(live[i]?.taskId || ""))
        ? group(live, updates) : history);
    }
    return { notes, renderRows: (live: Message[], updates: TaskUpdates) => groups.map(render => render(live, updates)) };
  }, [historyChat, parentIds, openWorkspace, byTask, pending, publicMessages, editingId, edit, view, pages, start, end, positions, timeline]);
  // Let Chromium record real group heights before skipping offscreen work.
  // Full refreshes and width changes can reflow every message.
  useLayoutEffect(() => {
    const log = scroll.current?.querySelector<HTMLElement>(".message-log");
    if (!log) return;
    let width = 0;
    let frame: number | undefined;
    const reset = () => {
      if (frame !== undefined) cancelAnimationFrame(frame);
      delete log.dataset.measured;
    };
    const observer = new ResizeObserver(([entry]) => {
      if (follow.current && !editingId) alignBottom();
      if (!entry || end - start < 4 || entry.contentRect.width === width) return;
      width = entry.contentRect.width;
      reset();
      if (width) frame = requestAnimationFrame(() => { log.dataset.measured = ""; });
    });
    observer.observe(log);
    return () => {
      observer.disconnect();
      reset();
    };
  }, [renderRows, start, end, alignBottom, editingId]);
  const empty = !positions.length && !jobs.length && !chat.sourceChatId && !notes.size;
  const directAccount = group ? undefined : byAccount.get(members[0]?.accountId || "");

  function jumpToConversationBottom() {
    follow.current = true;
    setShowScrollBottom(false);
    const last = remote?.lastId ?? pages.groups.at(-1)?.last;
    if (history.later && last) reveal(last, alignBottom);
    else scroll.current?.scrollTo({ top: scroll.current.scrollHeight, behavior: "smooth" });
  }

  return (
    <section className={`conversation${empty ? " is-empty" : ""}`} aria-label={chat.name || tr("对话", "Chat")}>
      <div className="message-scroll-stage">
        <HistoryFind invoke={invoke} chatId={state.view ? chat.id : undefined} revision={state.revision} messages={messages} positions={positions} reveal={reveal} stopFollowing={() => { follow.current = false; }}
          requested={focusRequest?.chatId === chat.id && "find" in focusRequest} onOpened={onFocused}
          showAll={history.earlier || history.later ? history.showAll : undefined} />
        <div
          className="message-scroll"
          ref={scroll}
          onScroll={() => {
            const y = scroll.current;
            if (!y) return;
            if (y.scrollTop === navigatorScrollTop.current) return;
            navigatorScrollTop.current = null;
            const dist = y.scrollHeight - y.clientHeight - y.scrollTop;
            follow.current = !history.later && dist < 100;
            setShowScrollBottom(dist > 180);
            history.onScroll(y);
          }}
        >
          {!empty ? (
            <div className="message-log" role="log" aria-live="polite" aria-label={tr("消息记录", "Messages")}>
              {!history.earlier && chat.sourceChatId && (
                <p className="fork-origin">
                  {tr("分支自「", "Branched from ")}{state.chats.find((c) => c.id === chat.sourceChatId)?.name || tr("原会话", "Original chat")}{tr("」", "")}
                  <button className="text-btn" onClick={() => chat.sourceChatId && onOpenChat(chat.sourceChatId)}>
                    {tr("查看原会话", "View original chat")}
                  </button>
                </p>
              )}
              {!history.earlier && notes.get(null)}
              {renderRows(messages, liveJobs)}
              <PendingTurns tasks={pending.get(null)} view={view} hidden={history.later} />
              {history.later ? (
                <button type="button" className="text-btn history-expand" onClick={jumpToConversationBottom}>
                  {tr("跳到最新消息", "Jump to latest message")}
                </button>
              ) : <div ref={bottom} />}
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
                        provider={b.provider || byAccount.get(b.accountId || "")?.provider}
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

        {attention && <button type="button" className="history-attention" onClick={()=>focusTask(attention[0])}>
          <ShieldCheck size={15} aria-hidden="true"/>{tr("查看待处理请求", "Review pending request")}
        </button>}
        {(showScrollBottom || history.later) && !empty && (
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
        invoke={invoke}
        chatId={state.view?.page?.before ? chat.id : undefined}
        revision={state.view?.historyVersion ?? state.revision}
        messages={messages}
        entries={turns}
        firstSlot={pages.groups[start]?.start ?? 0}
        hasLater={history.later}
        reveal={reveal}
        scrollRef={scroll}
        onNavigate={(scroller) => {
          navigatorScrollTop.current = scroller.scrollTop;
          const dist = scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop;
          follow.current = !!bottom.current && dist <= 2;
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
          openBotPanel={openBotPanel}
          onSent={jumpToConversationBottom}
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
