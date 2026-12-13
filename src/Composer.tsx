import type { Annotation, Attachment, Chat, ChatDraft, Extension, Invoke, OpenChat, Participant, PickId, ProjectChooserProps, RendererState, RunSettings, SlashCommand } from "./model.ts";
import "./conversation.css";
import { useLanguage } from "./preferences";
import React, { useEffect, useEffectEvent, useId, useImperativeHandle, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  ArrowUp,
  AtSign,
  Check,
  File,
  Folder,
  Plug,
  Square,
  Text,
  UsersRound,
  X,
} from "lucide-react";
import { editMentions, resolveMentions, shiftMentions } from "./mentions";
import { botDispatchIntent } from "../shared/bot-dispatch-intent.mts";
import { botDispatchDraft, dispatchModeLabel } from "./botDispatchDraft";
import { BotDispatchDialog } from "./BotDispatchDialog";
import { BotAvatar } from "./BotAvatar";
import { mentionAudience } from "./conversationActors";
import {
  accountLabel,
  Button,
  errorText,
  IconButton,
  identityLabel,
  lazyView,
  Modal,
  Notice,
  Spinner,
} from "./ui";
import {
  ComposerSlashMenu,
  slashToken,
  useComposerSlash,
} from "./ComposerSlash";
import { GoalDialog, type GoalChange } from "./GoalDialog";
import { ComposerTools, type ComposerPopup } from "./ComposerTools";
import { DraftSettingsReview } from "./DraftSettingsReview";
import { useComposerActions } from "./useComposerActions";
import { useChatFollowup } from "./useChatFollowup";
import { permissionCapability } from "../shared/permission-modes.mts";
import { AttachmentPreview } from "./AttachmentPreview";
import { SketchDialog } from "./SketchDialog";
import { ComposerAnnotations } from "./ComposerAnnotations";
import { FirstChatProject } from "./FirstChatProject";
import {
  composerScope,
  confirmDraftSettings,
  finishComposerDraft,
  getComposerDraft,
  recordComposerSubmission,
  setComposerDraft,
  subscribeComposerDraft,
  switchComposerDraft,
} from "./composerDrafts";

import type { ChatCreation, DraftSubmission, MessageInput, FileInput } from "../shared/chat-commands.mts";
import type { ComposerDraft, DraftSettings } from "./composerDrafts.ts";

export interface SourceControl { pickFiles: () => Promise<boolean> }
export interface SourceDraft { chatId: string; files: Attachment[]; canPick: boolean }
export interface ComposerBindings {
  state: RendererState;
  members: Participant[];
  invoke: Invoke;
  firstProject?: Omit<ProjectChooserProps, "projects"> | null;
  onNewDraft: (input: ChatCreation) => void;
  sourceControl: React.Ref<SourceControl>;
  onDraftFiles: (draft: SourceDraft) => void;
}
type ComposerProps = ComposerBindings & {
  onBusyChange?: (busy: boolean) => void;
  followupAnchor?: string | null;
} & (
  | {chat: Chat; draft?: never; onOpenChat: OpenChat; onSent?: never}
  | {draft: ChatDraft; chat?: never; onOpenChat?: never; onSent: PickId}
);
type SlashDialog = {bot: Participant} & (
  | {action: "goal"; args?: string}
  | {action: "plan" | "mcp"; title: string; lines: string[]}
);

const SlackMirrorControl = lazyView(() => import("./BotManagedSlack"), "SlackMirrorControl");

export function Composer({
  chat,
  members,
  state,
  invoke,
  draft,
  onNewDraft,
  onSent,
  onOpenChat = onSent,
  onBusyChange,
  sourceControl,
  onDraftFiles,
  followupAnchor,
  firstProject,
}: ComposerProps) {
  const tr = useLanguage();
  const { accounts } = state;
  const session = chat || draft;
  const scope = composerScope(chat, draft) ?? session.id;
  const projectCwd = chat ? chat.initialProjectCwd ?? null : draft?.folder ??
    state.projects?.find(project => project.id === draft?.projectId)?.folders[0] ?? null;
  const [settingsByBot, setSettingsByBot] = useState<DraftSettings["settingsByBot"]>(() => getComposerDraft(scope)?.settingsByBot || {});
  const [checkingDraftPermission, setCheckingDraftPermission] = useState(false);
  const [pausedGoals, setPausedGoals] = useState<DraftSettings["pausedGoals"]>(() => getComposerDraft(scope)?.pausedGoals || {});
  const pendingSettings = Boolean(chat && (Object.keys(settingsByBot).length || Object.keys(pausedGoals).length));
  const [text, setText] = useState(() => getComposerDraft(scope)?.text || "");
  const alternateDrafts = getComposerDraft(scope)?.alternates;
  const [annotations, setAnnotations] = useState(() => getComposerDraft(scope)?.annotations || []);
  const [selected, setSelected] = useState(
    () => getComposerDraft(scope)?.selected || [],
  );
  const [botMentions, setBotMentions] = useState(() => getComposerDraft(scope)?.botMentions || []);
  const [extensions, setExtensions] = useState<ComposerDraft["extensions"]>(
    () => getComposerDraft(scope)?.extensions || {},
  );
  const [slashMember, setSlashMember] = useState(
    () => getComposerDraft(scope)?.slashMember,
  );
  const [slashDialog, setSlashDialog] = useState<SlashDialog | null>(null);
  const [dispatchDialog, setDispatchDialog] = useState(false);
  const restoreDispatchFocus = useRef(false);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [mention, setMention] = useState<{start: number; end: number; term: string} | null>(null);
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (!dispatchDialog && restoreDispatchFocus.current) {
      restoreDispatchFocus.current = false;
      ref.current?.focus();
    }
  }, [dispatchDialog]);
  const pendingMentionCaret = useRef<number | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const menuId = useId();
  // Channel rooms use the individual-Bot picker even when the external room is a group.
  const isGroup = session.kind === "group" && !session.channelBotId;
  const isBotDirect = session.kind === "direct" && !session.channelBotId;
  const {owner, candidates, groupMembers} = mentionAudience(session, state);
  const [popup, setPopup] = useState<ComposerPopup | null>(null);
  const [files, setFiles] = useState<Attachment[]>([]);
  const [filesReady, setFilesReady] = useState(false);
  const [fileRevision, setFileRevision] = useState(0);
  const [workingFiles, setWorkingFiles] = useState(false);
  const [snippet, setSnippet] = useState<string | null>(null);
  const [snippetType, setSnippetType] = useState("text");
  const [sketch, setSketch] = useState(false);
  const [dragging, setDragging] = useState(false);
  const dragDepth = useRef(0);
  const fileLock = useRef(false);
  const sendLock = useRef(false);
  const suppressDraftSave = useRef(false);
  const pendingSlashSend = useRef<{text: string; botId: string; scope: string} | null>(null);
  const pendingSuggestionSend = useRef<{text: string; anchor?: string | null; actorKey: string} | null>(null);
  useImperativeHandle(sourceControl, () => ({ pickFiles }));
  const canPick = filesReady && !busy && !workingFiles && members.length > 0;
  useEffect(() => {
    onDraftFiles?.({ chatId: session.id, files, canPick });
  }, [session.id, files, canPick, onDraftFiles]);
  const activeTasks = state.tasks.filter(
    (task) =>
      task.chatId === chat?.id &&
      ["queued", "running", "approval"].includes(task.status),
  );
  useEffect(() => {
    onBusyChange?.(busy || workingFiles);
    return () => onBusyChange?.(false);
  }, [busy, workingFiles, onBusyChange]);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el && el.value.length > 0) {
      el.setSelectionRange(el.value.length, el.value.length);
    }
  }, [scope]);
  useLayoutEffect(() => {
    if (pendingMentionCaret.current === null) return;
    const caret = pendingMentionCaret.current;
    pendingMentionCaret.current = null;
    ref.current?.focus();
    ref.current?.setSelectionRange(caret, caret);
  }, [text, botMentions]);
  useLayoutEffect(() => {
    if (suppressDraftSave.current) return;
    const saved = filesReady ? undefined : getComposerDraft(scope);
    setComposerDraft(scope, {
      text,
      selected,
      botMentions,
      extensions,
      slashMember,
      annotations,
      settingsByBot,
      pausedGoals,
      hasAttachments: saved?.hasAttachments,
      attachmentIds: filesReady ? files.map(file => file.id) : saved?.attachmentIds,
    });
  }, [scope, text, selected, botMentions, extensions, slashMember, annotations, settingsByBot, pausedGoals, filesReady, files]);
  function displayDraft(remote: ComposerDraft | null | undefined) {
    setAnnotations(remote?.annotations || []);
    setText(remote?.text || "");
    setSelected(remote?.selected || []);
    setBotMentions(remote?.botMentions || []);
    setExtensions(remote?.extensions || {});
    setSlashMember(remote?.slashMember);
    setSettingsByBot(remote?.settingsByBot || {});
    setPausedGoals(remote?.pausedGoals || {});
  }
  function reloadAttachments() {
    setFilesReady(false);
    setFileRevision(revision => revision + 1);
  }
  useEffect(() => subscribeComposerDraft(scope, remote => {
    displayDraft(remote);
    const ids = remote?.attachmentIds || [];
    // Never write the old file list back over another window's selection.
    if (!filesReady || ids.length !== files.length || files.some((file, i) => file.id !== ids[i]))
      reloadAttachments();
  }), [scope, files, filesReady]);
  useEffect(() => {
    if (workingFiles || filesReady) return;
    let current = true;
    invoke("listAttachments", { scope })
      .then((result) => {
        if (current) setFiles(result);
      })
      .catch((e: unknown) => {
        if (current) setError(errorText(e));
      })
      .finally(() => {
        if (current) setFilesReady(true);
      });
    return () => {
      current = false;
    };
  }, [scope, invoke, fileRevision, filesReady, workingFiles]);
  useEffect(() => {
    if (!popup) return;
    function outside(event: PointerEvent) {
      if (!(event.target instanceof Element) || !event.target.closest(".composer-slot")) setPopup(null);
    }
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [popup]);
  useEffect(() => {
    if (!open) return;
    function outside(e: PointerEvent) {
      if (!(e.target instanceof Node) || !root.current?.contains(e.target)) {
        setOpen(false);
        setMention(null);
      }
    }
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open]);
  const slashTarget = isGroup
    ? members.find(
        (b) => b.id === (slashMember || (selected.length === 1 && selected[0])),
      )
    : members[0];
  const match = slashToken(text);
  const tokens = !match
    ? resolveMentions(text, session.channelBotId && owner ? [...candidates,owner] : candidates, selected,
      { allowEveryone:isGroup, everyoneMembers:groupMembers, picked:botMentions })
    : [];
  const addressed = [...new Set([...(isGroup ? selected : []), ...tokens.flatMap(token => token.ids)])];
  const dispatchChat = session.kind === "agent" || isBotDirect;
  const dispatchCandidates = dispatchChat ? state.bots.filter(bot => !bot.archived && bot.id !== owner?.id) : [];
  const dispatchAuthor = members[0];
  // Only mentions in the direction itself can disambiguate its recipient.
  // The brief after a colon can refer to other bots with the same name.
  const briefStart = text.search(/[:：]/u);
  const commandBindings = briefStart < 0 ? addressed : tokens
    .filter(token => token.start < briefStart).flatMap(token => token.ids);
  const dispatch = dispatchChat && !match
    ? botDispatchIntent(text, dispatchCandidates, commandBindings, dispatchAuthor?.name)
    : null;
  const dispatching = Boolean(dispatch?.targetIds.length || dispatch?.chooseTargets);
  const sourceProvider = accounts.find(account => account.id === dispatchAuthor?.accountId)?.provider || session.provider;
  const canOfferDispatch = dispatchChat && ["codex", "claude", "antigravity"].includes(sourceProvider || "");
  const mentionsSelf = session.channelBotId && addressed.includes(session.channelBotId);
  const unavailableMention = addressed.some(id => !candidates.some(bot => bot.id === id));
  const recipients = !isBotDirect && !dispatching && (isGroup || addressed.length)
    ? addressed.filter(id => candidates.some(bot => bot.id === id))
    : members.slice(0, 1).map(b => b.id);
  const extensionRecipients = isGroup ? recipients : members.slice(0, 1).map(bot => bot.id);
  const conflictingExtensions = !isGroup && !isBotDirect && !dispatching && addressed.length > 0 && extensionRecipients.some(id => extensions[id]?.length);
  const recipientKey = recipients.join(",");
  const [inspected, setInspected] = useState<{recipients: string; id: string} | null>(null);
  const inspectedId = (match && slashTarget?.id) || popup?.botId ||
    (inspected?.recipients === recipientKey ? inspected.id : recipients[0]);
  const inspectedBot = members.find(member => member.id === inspectedId) || members[0];
  const actions = useComposerActions({ state, chat, draft, bot: inspectedBot, projectCwd,
    draftSettings: draft && inspectedBot && settingsByBot[inspectedBot.id], invoke });
  const slash = useComposerSlash({ match, target: slashTarget, actions });
  const dismissSlashMenu = useEffectEvent(() => slash.dismiss());
  const slashOpen = slash.open && !popup && !open && !slashDialog && !busy && !pendingSettings;
  useEffect(() => {
    if (!slashOpen) return;
    function outside(event: PointerEvent) {
      if (
        (!(event.target instanceof Element) || !event.target.closest(".slash-menu")) &&
        event.target !== ref.current
      ) {
        pendingSlashSend.current = null;
        dismissSlashMenu();
      }
    }
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [slashOpen]);
  const ambiguous = tokens.some((token) => token.ambiguous);
  const unresolvedMentions = tokens.filter(token => token.ambiguous);
  const query = mention?.term?.toLowerCase() || "";
  const matchesEveryone = isGroup && groupMembers.length > 0 && tr("全体成员", "Everyone").toLowerCase().includes(query);
  const shown = candidates.filter((b) => {
    const a = accounts.find((x) => x.id === b.accountId);
    return [b.name, b.computer, a?.note, a?.email, a?.identity].some((s) => s?.toLowerCase().includes(query));
  });
  const onlyMatch = shown.length === 1 ? shown[0] : undefined;
  const editingMention =
    mention && (isGroup || shown.length > 0) &&
    !tokens.some(
      (token) => token.start === mention.start && token.end === mention.end,
    );
  const hasCommand =
    recipients.length > 0 && recipients.every((id) => extensions[id]?.length);
  const stopping = activeTasks.length > 0 && !text.trim() && !files.length && !annotations.length && !hasCommand;
  const replyMode = chat?.replyMode;
  const followupActor = isGroup && replyMode?.kind === "bot"
    ? members.find(bot => bot.id === replyMode.botId)
    : isGroup ? groupMembers.find(bot => accounts.some(a => a.id === bot.accountId && a.status === "ready"))
    : members[0];
  const followupAccount = accounts.find(account => account.id === followupActor?.accountId);
  const followupSettings = state.composerSettings?.find(s => s.chatId === chat?.id && s.botId === followupActor?.id);
  const followupKey = JSON.stringify([followupActor?.id, followupActor?.name, followupAccount?.id, followupAccount?.bindingRevision,
    followupSettings?.model ?? followupActor?.model ?? followupAccount?.model,
    followupSettings?.effort ?? followupActor?.effort, chat?.replyMode?.kind]);
  const { suggestion, recipientBotId, dismiss } = useChatFollowup(invoke, chat?.id, followupAnchor, followupKey,
    !pendingSettings && !text && !activeTasks.length && filesReady && !files.length && !annotations.length &&
    !state.botDelegations?.some(work => work.sourceChatId === chat?.id && !work.stopped && !work.resumeTaskId) &&
    !selected.length && !Object.keys(extensions).length && !open && !popup && !slashDialog &&
    !dispatchDialog && !workingFiles && !busy && !dragging && snippet === null && !sketch &&
    Boolean(followupActor && !followupActor.paused && followupAccount?.status === "ready"));
  const canSend = Boolean(
    (text.trim() || files.length || annotations.length || hasCommand) &&
      (recipients.length || (chat?.replyMode && members.length) || slash.match) &&
      !unavailableMention &&
      !conflictingExtensions &&
      !dispatch?.error &&
      !ambiguous &&
      !editingMention &&
      !checkingDraftPermission &&
      !pendingSettings &&
      !busy &&
      !firstProject?.disabled &&
      filesReady &&
      !workingFiles,
  );
  function removeAnnotations(items: Annotation[]) {
    const removed = new Set(items.map(item => item.id));
    const retained = annotations.filter(item => !removed.has(item.id));
    setAnnotations(retained);
    const keptImages = new Set([...retained, ...(alternateDrafts || []).flatMap(item => item.annotations || [])]
      .map(item => item.imageId));
    for (const imageId of new Set(items.map(item => item.imageId).filter(id => id != null))) {
      if (!keptImages.has(imageId)) {
        invoke("discardAnnotationImage", { scope, id: imageId }).catch((error: unknown) => setError(errorText(error)));
      }
    }
  }
  function removeExtension(botId: string, id: string) {
    setExtensions((previous) => {
      const next = { ...previous };
      const retained = previous[botId]?.filter((item) => item.id !== id) || [];
      if (retained.length) next[botId] = retained;
      else delete next[botId];
      return next;
    });
  }
  function toggleExtension(bot: Participant, item: Extension, maxExtensions: number, singleRecipient = false) {
    const list = extensions[bot.id] || [];
    if (list.some((entry) => entry.id === item.id))
      removeExtension(bot.id, item.id);
    else {
      if (maxExtensions > 1 && list.length >= maxExtensions) {
        setError(tr(`每条消息最多为此成员选择 ${maxExtensions} 项扩展。`, `Choose up to ${maxExtensions} extensions per message for this member.`));
        return;
      }
      if (isGroup && singleRecipient) setSelected([bot.id]);
      else if (isGroup && !recipients.includes(bot.id))
        setSelected((ids) => [...ids, bot.id]);
      setExtensions((previous) => ({
        ...(singleRecipient ? {} : previous),
        [bot.id]:
          maxExtensions === 1 ? [item] : [...(previous[bot.id] || []), item],
      }));
    }
    ref.current?.focus();
  }
  function removeRecipient(id: string) {
    if (!isBotDirect && !dispatching) {
      setExtensions((previous) => {
        const next = { ...previous };
        delete next[id];
        return next;
      });
    }
    const matches = tokens.filter((token) => token.ids.includes(id));
    let nextText = text;
    let remaining = botMentions;
    for (const token of matches.toReversed()) {
      nextText = nextText.slice(0, token.start) + nextText.slice(token.end);
      remaining = shiftMentions(remaining, token.start, token.end, 0);
    }
    setText(nextText);
    setBotMentions(remaining);
    closeMenu();
    if (!isGroup) return;
    setSelected(
      [
        ...new Set([...selected, ...matches.flatMap((token) => token.ids)]),
      ].filter((value) => value !== id),
    );
  }
  function closeMenu() {
    setOpen(false);
    setMention(null);
  }
  function moveInMenu(e: React.KeyboardEvent<HTMLElement>) {
    if (e.key === "Escape") {
      e.preventDefault();
      closeMenu();
      (mention ? ref : trigger).current?.focus();
    }
    if (!["ArrowDown", "ArrowUp"].includes(e.key)) return;
    if (!menu.current) return;
    const options = [...menu.current.querySelectorAll<HTMLElement>(".recipient-option")];
    if (!options.length) return;
    e.preventDefault();
    const i = document.activeElement instanceof HTMLElement ? options.indexOf(document.activeElement) : -1;
    const next =
      e.key === "ArrowDown" ? i + 1 : i <= 0 ? options.length - 1 : i - 1;
    options[next % options.length]?.focus();
  }
  function select(ids: string[]) {
    setSelected([...new Set(ids)]);
    setOpen(false);
    if (mention) {
      setBotMentions(shiftMentions(botMentions, mention.start, mention.end, 0));
      setText((t) => t.slice(0, mention.start) + t.slice(mention.end));
      setMention(null);
    }
    ref.current?.focus();
  }
  function toggleRecipient(id: string) {
    if (mention && (!isGroup || !groupMembers.some(member => member.id === id) || ambiguous)) {
      const bot = candidates.find(member => member.id === id);
      if (!bot) return;
      const { start } = mention;
      const end = tokens.find(token => token.start === start)?.end ?? mention.end;
      const tail = text.slice(end);
      const token = "@" + bot.name;
      const insertion = token + (!tail || !/^[\s，。！？、：；,.!?:;]/u.test(tail) ? " " : "");
      pendingMentionCaret.current = start + insertion.length;
      setText(text.slice(0, start) + insertion + tail);
      setBotMentions([...shiftMentions(botMentions, start, end, insertion.length), { start, id, name: bot.name }]);
      closeMenu();
      return;
    }
    if (!mention && recipients.includes(id)) {
      removeRecipient(id);
      closeMenu();
      ref.current?.focus();
      return;
    }
    select([...selected, id]);
  }
  function change(e: React.ChangeEvent<HTMLTextAreaElement>) {
    const value = e.target.value;
    setBotMentions(editMentions(botMentions, text, value, e.target.selectionStart));
    setText(value);
    pendingSlashSend.current = null;
    slash.reveal();
    if (error) setError("");
    if (!value.trimStart().startsWith("/") || !text.trimStart().startsWith("/"))
      setSlashMember(undefined);
    if (slashToken(value)) {
      closeMenu();
      setPopup(null);
      return;
    }
    const end = e.target.selectionStart;
    const match = value.slice(0, end).match(/(?<![a-z\d_.+-])[@＠]([^\s@＠]*)$/iu);
    if (match?.[1] !== undefined) {
      setMention({ start: end - match[1].length - 1, end, term: match[1] });
      setOpen(true);
    } else if (mention) {
      setOpen(false);
      setMention(null);
    }
  }
  async function modifyFiles(operation: () => Promise<unknown>) {
    if (fileLock.current || !filesReady || busy || !members.length)
      return false;
    fileLock.current = true;
    setWorkingFiles(true);
    setPopup(null);
    setError("");
    try {
      await operation();
      return true;
    } catch (e) {
      setError(errorText(e));
      return false;
    } finally {
      fileLock.current = false;
      setWorkingFiles(false);
    }
  }
  async function addFiles(files: FileInput[]) {
    const added = await invoke("addAttachments", { scope, files });
    setFiles((previous) => [...previous, ...added]);
  }
  function pickFiles() {
    return modifyFiles(async () => {
      const added = await invoke("pickAttachments", { scope });
      setFiles(previous => [...previous, ...added]);
    });
  }
  function importFiles(list: FileList, dropped = false, hasFolder = false) {
    const incoming = Array.from(list);
    return modifyFiles(async () => {
      if (dropped && window.boteam.dropAttachments) {
        const added = await window.boteam.dropAttachments(scope, incoming);
        if (added) {
          setFiles((previous) => [...previous, ...added]);
          return;
        }
      }
      if (hasFolder)
        throw new Error(tr("请通过加号菜单的「文件和文件夹」选择要附加的文件夹。", "Choose Files and folders in the plus menu to attach a folder."));
      const mib = 1024 * 1024;
      if (
        incoming.some((f) => f.size > 32 * mib) ||
        incoming.reduce((sum, f) => sum + f.size, 0) > 64 * mib
      )
        throw new Error(tr("文件较大，请使用加号菜单中的「添加文件」选择。", "Choose this large file using Add files in the plus menu."));
      const files = await Promise.all(
        incoming.map(async (file) => ({
          name: file.name,
          bytes: new Uint8Array(await file.arrayBuffer()),
        })),
      );
      await addFiles(files);
    });
  }
  async function stop() {
    if (busy || sendLock.current) return;
    sendLock.current = true;
    setBusy(true);
    setError("");
    try {
      const outcomes = await Promise.allSettled(
        activeTasks.map((task) => invoke("cancel", { taskId: task.id })),
      );
      const failed = outcomes.find((outcome) => outcome.status === "rejected");
      if (failed) throw failed.reason;
    } catch (e) {
      setError(errorText(e));
    } finally {
      sendLock.current = false;
      setBusy(false);
    }
  }
  function selectSlashMember(id: string) {
    setSlashMember(id);
    slash.reveal();
    ref.current?.focus();
  }
  function chooseSlash(command: SlashCommand | undefined, fromSend = false) {
    if (busy || pendingSettings || firstProject?.disabled || !slashTarget || !command) return;
    if (annotations.length) {
      setError(tr("请先发送或移除注释，再执行快捷命令。", "Send or remove the annotations before running a shortcut."));
      return;
    }
    const { action, name } = command;
    const botId = slashTarget.id;
    const args = slash.exact?.name === name ? slash.args : "";
    setError("");
    if (["prompt", "compact", "review", "extension"].includes(action)) {
      if (fromSend || (slash.exact && slash.hasArguments)) {
        if (Object.values(extensions).some((items) => items.length)) {
          setError(tr("请移除已选插件与技能，再单独发送这条快捷命令。", "Remove the selected plugins and skills before sending this shortcut."));
          return;
        }
        sendMessage({ botId, name, arguments: args });
      } else {
        setSlashMember(botId);
        setText("/" + name + " ");
        slash.dismiss();
        ref.current?.focus();
      }
      return;
    }
    if (action === "unavailable") {
      setError(command.reason || tr("此命令需要在原生工具中使用。", "Run this command in the native CLI."));
      return;
    }
    if (args && action !== "goal") {
      setError(tr("此快捷方式在面板中操作，请移除命令后的参数。", "This shortcut opens a panel. Remove the arguments after the command."));
      return;
    }
    const runControl = async () => {
      if (sendLock.current) return;
      sendLock.current = true;
      setBusy(true);
      try {
        if (
          action === "model" || action === "permission" || action === "quota" || action === "context" || action === "skills"
        ) {
          setPopup({
            id: action === "skills" ? "add" : action,
            pinned: true,
            botId,
            skillsOnly: action === "skills",
          });
        } else if (action === "goal") {
          setSlashDialog({ action, bot: slashTarget, args });
        } else if (action === "plan") {
          const planMode = !actions.planMode;
          await saveSettings(botId, { planMode });
          setSlashDialog({
            action,
            bot: slashTarget,
            title: tr("计划模式", "Plan mode"),
            lines: [planMode ? tr("已开启计划模式", "Plan mode enabled") : tr("已关闭计划模式", "Plan mode disabled")],
          });
        } else if (action === "mcp") {
          const info = await invoke("slashInfo", {
            ...(chat?.id && { chatId: chat.id }),
            ...(draft && settingsByBot[botId] && { settings: settingsByBot[botId] }),
            botId,
            name,
          });
          setSlashDialog({ ...info, action, bot: slashTarget });
        } else if (action === "new" || action === "fork") {
          if (action === "fork") {
            if (!chat?.id)
              throw new Error(tr("请先在此聊天中完成一次原生对话，再创建分支。", "Finish a native turn in this chat before creating a branch."));
            await onOpenChat?.(await invoke("forkChat", { chatId: chat.id, botId }));
          } else {
            const session = chat || draft;
            onNewDraft(session.kind === "agent"
              ? { kind: "agent", provider: session.provider, accountId: session.accountId ?? undefined, members: [], projectId: session.projectId }
              : { kind: "direct", members: [botId], projectId: session.projectId });
          }
          suppressDraftSave.current = true;
          setComposerDraft(scope, { ...getComposerDraft(scope), text: "" });
        } else {
          throw new Error(tr("此快捷命令尚未接入。", "This shortcut is unavailable."));
        }
        setText("");
        suppressDraftSave.current = false;
        slash.dismiss();
      } catch (e) {
        setError(errorText(e));
      } finally {
        sendLock.current = false;
        setBusy(false);
      }
    }
    runControl();
  }
  function send() {
    if (!canSend) return;
    if (slash.match) {
      if (!slashTarget || !slash.ready || slash.error) {
        slash.reveal();
        if (slashTarget && !slash.ready && slash.name)
          pendingSlashSend.current = { text, botId: slashTarget.id, scope: actions.scope };
        if (slash.error) slash.retry?.();
        return;
      }
      if (slash.exact) return chooseSlash(slash.exact, true);
      if (slashOpen && slash.rows.length)
        return chooseSlash(slash.rows[slash.index]);
      if (text === "/") return slash.reveal();
      setError(tr("当前成员的原生工具未提供 /", "This member’s CLI does not provide /") + slash.name + "。");
      return;
    }
    sendMessage();
  }
  function acceptSuggestion(sendNow: boolean) {
    if (!suggestion || sendLock.current) return;
    if (recipientBotId) {
      const target = groupMembers.find(bot => bot.id === recipientBotId);
      if (!target || !suggestion.startsWith("@" + target.name + " ")) return;
      setBotMentions([{ start: 0, id: target.id, name: target.name }]);
    }
    if (sendNow) pendingSuggestionSend.current = { text: suggestion, anchor: followupAnchor, actorKey: followupKey };
    dismiss();
    setText(suggestion);
    ref.current?.focus();
  }
  // Submit through the ordinary composer once mentions, routing and validation
  // have been derived from the accepted text. An ambiguous mention stays editable.
  useLayoutEffect(() => {
    const pending = pendingSuggestionSend.current;
    if (!pending) return;
    pendingSuggestionSend.current = null;
    if (pending.text === text && pending.anchor === followupAnchor && pending.actorKey === followupKey &&
        !activeTasks.length && canSend) send();
  });
  const submitSlash = useEffectEvent(send);
  useEffect(() => {
    const pending = pendingSlashSend.current;
    if (!pending) return;
    if (
      text !== pending.text ||
      slashTarget?.id !== pending.botId ||
      actions.scope !== pending.scope ||
      slash.error
    ) {
      pendingSlashSend.current = null;
    } else if (slash.ready) {
      pendingSlashSend.current = null;
      submitSlash();
    }
  }, [text, slashTarget?.id, actions.scope, slash.ready, slash.error]);
  const settingsSaveChain = useRef<Promise<RunSettings | void>>(Promise.resolve());
  const activeSettingsSave = useRef<Promise<RunSettings> | null>(null);
  async function saveSettings(botId: string, patch: RunSettings) {
    if (!draft) {
      const next = settingsSaveChain.current
        .catch(() => {})
        .then(() => invoke("setComposerSettings", { chatId: chat.id, botId, ...patch }));
      settingsSaveChain.current = next;
      activeSettingsSave.current = next;
      next.then(
        () => {
          if (activeSettingsSave.current === next) activeSettingsSave.current = null;
        },
        () => {
          if (activeSettingsSave.current === next) activeSettingsSave.current = null;
        },
      );
      return next;
    }
    const accountId = members.find(member => member.id === botId)?.accountId;
    const provider = accounts.find(account => account.id === accountId)?.provider;
    const capability = permissionCapability(patch.permission || "");
    if (capability && actions.permission !== patch.permission && actions.data?.[capability] !== true) {
      setCheckingDraftPermission(true);
      try {
        const available = await invoke("composerActions", { botId, draft, settings: settingsByBot[botId], refresh: true });
        if (available[capability] !== true)
          throw new Error(tr("当前原生工具未提供所选操作权限。", "This CLI does not offer that permission mode."));
      } finally { setCheckingDraftPermission(false); }
    }
    setSettingsByBot(previous => {
      const settings = { ...previous[botId], ...patch };
      if (state.permissionModes?.[provider || ""]?.includes("plan")) {
        if (patch.planMode) settings.permission = "plan";
        else if (patch.planMode === false && (settings.permission ?? actions.inheritedPermission) === "plan") settings.permission = "default";
        if (patch.permission !== undefined || patch.planMode !== undefined) settings.planMode = settings.permission === "plan";
      }
      return { ...previous, [botId]: settings };
    });
    return undefined;
  }
  async function resolveDraftSettings(apply: boolean) {
    if (sendLock.current || busy || !pendingSettings || !chat) return;
    sendLock.current = true;
    setBusy(true);
    setError("");
    const confirmed: DraftSettings = { settingsByBot: {}, pausedGoals: {} };
    try {
      for (const [botId, patch] of Object.entries(settingsByBot)) {
        if (apply) {
          const actual = await saveSettings(botId, patch);
          if (patch.permission != null && actual?.permission !== patch.permission)
            throw new Error(tr("权限未生效，请重新确认。", "The permission change did not take effect. Review it before sending."));
        }
        confirmed.settingsByBot[botId] = patch;
      }
      for (const [botId, objective] of Object.entries(pausedGoals)) {
        if (apply) {
          const { goal } = await invoke("threadGoal", { chatId: chat.id, botId, action: "set", objective, status: "paused" });
          if (goal?.status !== "paused" || goal.objective !== objective.trim())
            throw new Error(tr("暂停目标未保存，请重试。", "The paused goal was not saved. Please retry."));
        }
        confirmed.pausedGoals[botId] = objective;
      }
    } catch (e) {
      setError(errorText(e));
    } finally {
      displayDraft(confirmDraftSettings(scope, confirmed));
      sendLock.current = false;
      setBusy(false);
    }
  }
  async function firstMessage(payload: Omit<DraftSubmission,"draft">, submitted?: ComposerDraft) {
    if (!draft) throw new Error(tr("草稿已关闭。", "The draft is closed."));
    const forMembers = <T,>(values: Record<string,T>) => Object.fromEntries(
      Object.entries(values).filter(([botId]) => members.some(member => member.id === botId)),
    );
    const request = {
      draft, settings: forMembers(settingsByBot), pausedGoals: forMembers(pausedGoals),
      expectedProjectCwd: projectCwd, ...payload,
    };
    if (submitted) await recordComposerSubmission(scope, submitted, request);
    return invoke("sendDraft", request);
  }
  async function saveDraftGoal({ action, botId, objective, status }: GoalChange) {
    if (action === "set" && status === "active") {
      const result = await firstMessage({ recipients: [botId], goalObjective: objective });
      suppressDraftSave.current = true;
      finishComposerDraft(scope, result.chatId, { settingsByBot, pausedGoals });
      return result.chatId;
    }
    setPausedGoals(previous => {
      const next = { ...previous };
      if (action === "clear") delete next[botId];
      else next[botId] = objective;
      return next;
    });
    return undefined;
  }
  async function sendMessage(command?: MessageInput["slash"]) {
    if (!canSend || sendLock.current || fileLock.current) return;
    const submitted = { text, selected, botMentions, extensions, slashMember, annotations, settingsByBot, pausedGoals,
      attachmentIds: files.map(file => file.id) };
    sendLock.current = true;
    setBusy(true);
    setError("");
    try {
      if (!draft && activeSettingsSave.current) {
        await activeSettingsSave.current;
      }
      const nativeActions = Object.fromEntries(recipients.flatMap(id => {
        const selected = extensions[id];
        if (!selected?.length) return [];
        return [[id, {
          extensionIds: selected.map(item => item.id),
          labels: selected.map(item => item.label),
        }] as const];
      }));
      const message: MessageInput = {
        ...(command ? { slash: command } : { nativeActions }),
        ...(firstProject && { expectedProjectCwd: projectCwd }),
        ...(!command && annotations.length > 0 && { annotations }),
        text: command
          ? ("/" + command.name + " " + command.arguments).trimEnd()
          : text.trim(),
        recipients: command ? [command.botId] : recipients,
        ...(!command && addressed.length > 0 && { mentionedBotIds:dispatching ? commandBindings : addressed }),
        attachmentIds: submitted.attachmentIds,
      };
      let chatId = session.id;
      if (draft) ({ chatId } = await firstMessage(message, submitted));
      else await invoke("send", { ...message, chatId });
      suppressDraftSave.current = Boolean(draft);
      const remaining = finishComposerDraft(scope, chatId, submitted);
      displayDraft(remaining);
      setFiles([]);
      if (!draft && remaining?.hasAttachments) reloadAttachments();
      setPopup(null);
      setOpen(false);
      setMention(null);
      ref.current?.focus();
      await onSent?.(chatId);
    } catch (e) {
      setError(errorText(e));
    } finally {
      sendLock.current = false;
      setBusy(false);
    }
  }
  return (
    <div className={`composer-area${draft ? " home-composer" : ""}`}>
      <div className="composer-wrap" ref={root}>
        {chat?.slackMirror && <SlackMirrorControl key={chat.id} chat={chat} invoke={invoke}/>}
        {pendingSettings && <DraftSettingsReview
          {...{ members, accounts, settingsByBot, pausedGoals }}
          busy={busy || workingFiles}
          onResolve={resolveDraftSettings}
        />}
        {alternateDrafts && <Button disabled={busy || workingFiles} onClick={() => {
          displayDraft(switchComposerDraft(scope));
          ref.current?.focus();
        }}>{tr("切换到另一份未发送的草稿", "Switch to another unsent draft")}</Button>}
        {firstProject && <div className="composer-project-row">
          <FirstChatProject projects={state.projects} {...firstProject} disabled={firstProject.disabled || busy} />
        </div>}
        {slashOpen && (
          <ComposerSlashMenu
            slash={slash}
            members={members}
            accounts={accounts}
            target={slashTarget}
            isGroup={isGroup}
            onTarget={selectSlashMember}
            onChoose={chooseSlash}
          />
        )}
        {open && (
          <div
            className="recipient-menu"
            ref={menu}
            id={menuId}
            role="group"
            aria-label={isGroup ? tr("选择接收人", "Choose recipients") : tr("提及 Bot", "Mention a bot")}
            onKeyDown={moveInMenu}
          >
            <div className="recipient-menu-header">
              <strong>{isGroup ? tr("选择接收人", "Choose recipients") : tr("提及 Bot", "Mention a bot")}</strong>
              <IconButton
                icon={X}
                label={tr("关闭接收人列表", "Close recipients")}
                onClick={() => {
                  closeMenu();
                  ref.current?.focus();
                }}
              />
            </div>
            {matchesEveryone && (
              <button
                type="button"
                className="recipient-option"
                onClick={() => select(groupMembers.map((b) => b.id))}
              >
                <UsersRound size={16} />
                <span>{tr("全体成员", "Everyone")}</span>
                <small>{groupMembers.length} {tr("位", " members")}</small>
              </button>
            )}
            {shown.map((b) => {
              const a = accounts.find((x) => x.id === b.accountId);
              return (
                <button
                  type="button"
                  key={b.id}
                  className="recipient-option"
                  aria-pressed={addressed.includes(b.id)}
                  onClick={() => toggleRecipient(b.id)}
                >
                  <BotAvatar bot={b} size={22}/>
                  <span>
                    {b.name}
                    <small>
                      {b.computer || accountLabel(a)}
                      {a?.note ? ` · ${identityLabel(a)}` : ""}
                    </small>
                  </span>
                  {addressed.includes(b.id) && <Check size={15} />}
                </button>
              );
            })}
            {!shown.length && !matchesEveryone && (
                <p className="menu-empty">{tr("没有匹配的已启用 Bot", "No matching enabled bots")}</p>
              )}
          </div>
        )}
        <div
          className={`composer${dragging ? " is-dragging" : ""}`}
          onDragEnter={(event) => {
            if (event.dataTransfer.types.includes("Files")) {
              event.preventDefault();
              dragDepth.current++;
              setDragging(true);
            }
          }}
          onDragOver={(event) => {
            if (event.dataTransfer.types.includes("Files")) {
              event.preventDefault();
              event.dataTransfer.dropEffect = "copy";
            }
          }}
          onDragLeave={() => {
            if (--dragDepth.current <= 0) {
              dragDepth.current = 0;
              setDragging(false);
            }
          }}
          onDrop={(event) => {
            dragDepth.current = 0;
            setDragging(false);
            if (event.dataTransfer.files.length) {
              event.preventDefault();
              const hasFolder = [...event.dataTransfer.items].some(
                (item) => item.webkitGetAsEntry?.()?.isDirectory,
              );
              importFiles(event.dataTransfer.files, true, hasFolder);
            }
          }}
          onPaste={(event) => {
            if (event.clipboardData.files.length) {
              event.preventDefault();
              importFiles(event.clipboardData.files);
            }
          }}
        >
          {annotations.length > 0 && (
            <ComposerAnnotations annotations={annotations} scope={scope} onChange={setAnnotations} onRemove={removeAnnotations} disabled={busy} />
          )}
          {files.length > 0 && (
            <div className="attachment-chips" aria-label={tr("待发送附件", "Attachments to send")}>
              {files.map((file) => {
                const Icon =
                  file.kind === "folder"
                    ? Folder
                    : file.kind === "text"
                      ? Text
                      : File;
                return (
                  <span key={file.id} title={file.name}>
                    {file.kind === "file" && (
                      <AttachmentPreview scope={scope} file={file} />
                    )}
                    <Icon size={14} />
                    <span title={file.name}>{file.name}</span>
                    {file.kind === "folder" &&
                      Number.isInteger(file.fileCount) && (
                        <small>
                          {file.fileCount} {tr("个文件", " files")}
                          {(file.skippedCount ?? 0) > 0
                            ? tr(` · 已跳过 ${file.skippedCount} 项`, ` · Skipped ${file.skippedCount}`)
                            : ""}
                        </small>
                      )}
                    <button
                      type="button"
                      disabled={workingFiles || busy}
                      aria-label={tr(`移除附件 ${file.name}`, `Remove attachment ${file.name}`)}
                      onClick={() =>
                        modifyFiles(async () => {
                          await invoke("removeAttachment", {
                            scope,
                            id: file.id,
                          });
                          setFiles((previous) =>
                            previous.filter((f) => f.id !== file.id),
                          );
                        })
                      }
                    >
                      <X size={12} />
                    </button>
                  </span>
                );
              })}
            </div>
          )}
          {extensionRecipients.some((id) => extensions[id]?.length) && (
            <div className="attachment-chips" aria-label={tr("已选插件与技能", "Selected plugins and skills")}>
              {extensionRecipients.flatMap((id) =>
                (extensions[id] || []).map((item) => (
                  <span key={id + item.id}>
                    <Plug size={13} />
                    <span>
                      {isGroup &&
                        members.find((m) => m.id === id)?.name + " · "}
                      {item.label}
                    </span>
                    <button
                      type="button"
                      disabled={busy}
                      aria-label={tr(`移除 ${item.label}`, `Remove ${item.label}`)}
                      onClick={() => removeExtension(id, item.id)}
                    >
                      <X size={12} />
                    </button>
                  </span>
                )),
              )}
            </div>
          )}
          {slashTarget && slash.exact &&
            slash.hasArguments &&
            (slash.exact.argumentHint || isGroup) && (
              <small className="slash-caption">
                {isGroup &&
                  slashTarget.name +
                    " · " +
                    accountLabel(
                      accounts.find((a) => a.id === slashTarget.accountId),
                    )}
                {isGroup && slash.exact.argumentHint && " · "}
                {slash.exact.argumentHint}
              </small>
            )}
          {dispatch?.error && <Notice>{tr(dispatch.error, "Choose a single action and the appropriate number of bots.")}</Notice>}
          {dispatching && dispatch?.mode && <small className="slash-caption">{dispatchModeLabel(dispatch.mode, tr)} · {dispatch.chooseTargets
            ? tr("由当前智能体选择接单人", "The current agent chooses the assignee")
            : dispatch.targetIds.map(id => dispatchCandidates.find(bot => bot.id === id)?.name).join(tr("、", ", "))}</small>}
          {!slash.match && (addressed.length > 0 || unresolvedMentions.length > 0) && (
            <div className="recipient-chips">
              {addressed.map((id) => {
                const name = state.bots.find(b => b.id === id)?.name || tr("已移除的 Bot", "Removed bot");
                return (
                  <button
                    type="button"
                    key={id}
                    aria-label={isBotDirect || dispatching ? tr(`移除对 ${name} 的提及`, `Remove mention of ${name}`)
                      : tr(`移除接收人 ${name}`, `Remove recipient ${name}`)}
                    title={isBotDirect || dispatching ? tr("移除提及", "Remove mention") : tr("移除接收人", "Remove recipient")}
                    onClick={() => removeRecipient(id)}
                  >
                    @{name}
                    <X size={11} />
                  </button>
                );
              })}
              {unresolvedMentions.map(({ start, end }) => {
                const name = text.slice(start + 1, end);
                return (
                  <button type="button" key={start}
                    aria-label={tr(`为 @${name} 选择 Bot`, `Choose bot for @${name}`)}
                    onClick={() => {
                      setPopup(null);
                      setMention({ start, end, term: name });
                      setOpen(true);
                      ref.current?.focus();
                    }}>
                    @{name} · {tr("选择 Bot", "Choose bot")}
                  </button>
                );
              })}
            </div>
          )}
          <textarea
            ref={ref}
            value={text}
            rows={1}
            placeholder={suggestion || (
              !members[0]
                ? tr("此对话的 Bot 已归档", "The bot in this chat is archived")
                : isGroup
                  ? tr("输入消息，使用 @ 选择接收人…", "Write a message, use @ to choose recipients…")
                  : tr(`和 ${members[0].name} 一起工作`, `Work with ${members[0].name}`)
            )}
            data-followup={suggestion ? "true" : undefined}
            title={suggestion ? tr("Enter、Tab 或 → 补齐建议，再按 Enter 发送，Esc 忽略", "Enter, Tab or → to accept the suggestion, then Enter to send. Esc to dismiss.") : undefined}
            disabled={!members.length}
            readOnly={busy}
            autoFocus
            maxLength={200000}
            aria-label={draft ? tr("新对话消息", "New chat message") : tr("消息内容", "Message")}
            aria-autocomplete="list"
            aria-controls={open ? menuId : slashOpen ? slash.listId : undefined}
            aria-activedescendant={
              slashOpen && (slashTarget ? slash.rows.length : members.length)
                ? slash.listId + "-" + slash.index
                : undefined
            }
            onFocus={() => {
              if (!slash.hasArguments) slash.reveal();
            }}
            onChange={change}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === "Enter" && e.repeat && !e.shiftKey) {
                e.preventDefault();
                return;
              }
              if (suggestion && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey &&
                  ["Enter", "Tab", "ArrowRight", "Escape"].includes(e.key)) {
                e.preventDefault();
                if (e.key === "Escape") dismiss();
                else acceptSuggestion(false);
                return;
              }
              if (slashOpen && !e.shiftKey) {
                const choices = slashTarget ? slash.rows : members;
                if (e.key === "Escape") {
                  pendingSlashSend.current = null;
                  e.preventDefault();
                  slash.dismiss();
                  return;
                }
                if (
                  choices.length &&
                  ["ArrowDown", "ArrowUp"].includes(e.key)
                ) {
                  e.preventDefault();
                  const step = e.key === "ArrowDown" ? 1 : -1;
                  slash.setActive(
                    (slash.index + choices.length + step) % choices.length,
                  );
                  return;
                }
                if (choices.length && (e.key === "Enter" || e.key === "Tab")) {
                  e.preventDefault();
                  if (slashTarget) chooseSlash(slash.rows[slash.index]);
                  else {
                    const member = members[slash.index];
                    if (member) selectSlashMember(member.id);
                  }
                  return;
                }
              }
              if (e.key === "Escape") {
                setPopup(null);
                closeMenu();
                return;
              }
              if (["ArrowDown", "ArrowUp"].includes(e.key) && open) {
                moveInMenu(e);
                return;
              }
              if (open && mention && onlyMatch && !matchesEveryone && !e.shiftKey &&
                (e.key === "Tab" || (e.key === "Enter" && (!isGroup || !canSend)))) {
                e.preventDefault();
                toggleRecipient(onlyMatch.id);
                return;
              }
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                if (canSend) {
                  send();
                } else if (open && mention && onlyMatch) {
                  toggleRecipient(onlyMatch.id);
                } else if (isGroup) {
                  setOpen(true);
                }
              }
            }}
          />
          <div className="composer-tools">
            <ComposerTools
              bot={inspectedBot}
              actionCatalog={actions}
              onInspect={id => {
                setInspected({ recipients: recipientKey, id });
                if (popup?.botId) setPopup({ ...popup, botId: id });
                if (slash.match && slashTarget) setSlashMember(id);
              }}
              filesDisabled={
                !members.length || workingFiles || !filesReady || busy
              }
              onFiles={pickFiles}
              onDispatch={canOfferDispatch ? () => {
                setPopup(null);
                closeMenu();
                restoreDispatchFocus.current = true;
                setDispatchDialog(true);
              } : undefined}
              onSnippet={() => {
                setError("");
                setPopup(null);
                setSnippetType("text");
                setSnippet("");
              }}
              onEditor={() => {
                setError("");
                setPopup(null);
                setSnippetType("editor");
                setSnippet("");
              }}
              onSketch={() => {
                setError("");
                setPopup(null);
                setSketch(true);
              }}
              onNative={toggleExtension}
              onGoal={bot => setSlashDialog({ action: "goal", bot })}
              selectedExtensions={extensions}
              chatId={chat?.id}
              state={state}
              members={members}
              isGroup={isGroup}
              invoke={invoke}
              saveSettings={saveSettings}
              draftSettings={draft ? settingsByBot : undefined}
              popup={popup}
              setPopup={(next) => {
                if (open) closeMenu();
                setPopup(next);
              }}
              busy={busy || pendingSettings}
              setError={setError}
            >
              {isGroup && (
                <button
                  type="button"
                  className="recipient-trigger"
                  disabled={!members.length}
                  aria-expanded={open}
                  aria-controls={open ? menuId : undefined}
                  title={tr("选择接收人", "Choose recipients")}
                  aria-label={tr("选择接收人", "Choose recipients")}
                  ref={trigger}
                  onKeyDown={(e) => {
                    if (e.key === "ArrowDown" && open) moveInMenu(e);
                  }}
                  onClick={() => {
                    setPopup(null);
                    setMention(null);
                    setOpen((x) => !x);
                  }}
                >
                  <AtSign size={15} />
                </button>
              )}
            </ComposerTools>
            <button
              type="button"
              className="send-btn"
              aria-label={stopping ? tr("停止当前对话任务", "Stop current task") : tr("发送消息", "Send message")}
              title={stopping ? tr("停止当前对话任务", "Stop current task") : tr("发送消息", "Send message")}
              disabled={stopping ? busy : !canSend && !suggestion}
              onClick={stopping ? stop : suggestion ? () => acceptSuggestion(true) : send}
            >
              {busy ? (
                <Spinner size={15} />
              ) : stopping ? (
                <Square size={10} fill="currentColor" />
              ) : (
                <ArrowUp size={17} />
              )}
            </button>
          </div>
        </div>
        {dispatchDialog && createPortal(
          <BotDispatchDialog candidates={candidates.filter(bot => bot.id !== owner?.id)} accounts={accounts}
            permissionModes={state.permissionModes}
            onClose={() => setDispatchDialog(false)}
            onChoose={(mode, bots) => {
              const next = botDispatchDraft(mode, bots, text, botMentions, tr);
              setDispatchDialog(false);
              pendingMentionCaret.current = next.text.length;
              setText(next.text);
              setBotMentions(next.mentions);
            }}/>, document.body,
        )}
        {slashDialog?.action === "goal" && !pendingSettings && createPortal(
          <GoalDialog
            bot={slashDialog.bot}
            initialObjective={slashDialog.args}
            chatId={chat?.id}
            draftGoal={pausedGoals[slashDialog.bot.id]}
            onDraftSave={saveDraftGoal}
            invoke={invoke}
            onStarted={draft ? onSent : undefined}
            onClose={() => setSlashDialog(null)}
          />, document.body,
        )}
        {slashDialog && slashDialog.action !== "goal" && (
          <Modal
            title={slashDialog.title}
            subtitle={
              slashDialog.bot.name +
              " · " +
              accountLabel(
                accounts.find((a) => a.id === slashDialog.bot.accountId),
              )
            }
            onClose={() => setSlashDialog(null)}
          >
            <ul className="slash-info">
              {slashDialog.lines.map((line, index) => (
                <li key={index}>{line}</li>
              ))}
            </ul>
          </Modal>
        )}
        {snippet !== null && (
          <Modal
            title={snippetType === "editor" ? tr("附加编辑器选区", "Attach editor selection") : tr("添加文本", "Add text")}
            onClose={() => {
              if (!workingFiles) setSnippet(null);
            }}
          >
            <form
              onSubmit={async (event) => {
                event.preventDefault();
                if (!snippet.trim()) return;
                const added = await modifyFiles(() =>
                  addFiles([
                    {
                      name:
                        snippetType === "editor"
                          ? tr("编辑器选区.txt", "Editor selection.txt")
                          : tr("添加的文本.txt", "Attached text.txt"),
                      text: snippet,
                    },
                  ]),
                );
                if (added) setSnippet(null);
              }}
            >
              <textarea
                className="snippet-input"
                data-autofocus
                aria-label={tr("文本内容", "Text content")}
                placeholder={
                  snippetType === "editor"
                    ? tr("从编辑器复制选区，然后粘贴到这里", "Copy a selection from your editor and paste it here")
                    : tr("输入或粘贴文本", "Type or paste text")
                }
                value={snippet}
                onChange={(e) => setSnippet(e.target.value)}
                disabled={workingFiles}
                rows={8}
              />
              <Notice>{error}</Notice>
              <div className="form-actions">
                <Button
                  onClick={() => setSnippet(null)}
                  disabled={workingFiles}
                >
                  {tr("取消", "Cancel")}
                </Button>
                <Button
                  type="submit"
                  variant="primary"
                  busy={workingFiles}
                  disabled={!snippet.trim()}
                >
                  {tr("添加到消息", "Add to message")}
                </Button>
              </div>
            </form>
          </Modal>
        )}
        {sketch && (
          <SketchDialog
            busy={workingFiles}
            error={error}
            onClose={() => {
              if (!workingFiles) setSketch(false);
            }}
            onAdd={async (canvas) => {
              const added = await modifyFiles(async () => {
                const blob = await new Promise<Blob | null>(resolve => { canvas.toBlob(resolve, "image/png"); });
                if (!blob) throw new Error(tr("无法导出草图，请重试。", "Could not export the sketch. Try again."));
                await addFiles([
                  {
                    name: tr("草图.png", "Sketch.png"),
                    bytes: new Uint8Array(await blob.arrayBuffer()),
                  },
                ]);
              });
              if (added) setSketch(false);
            }}
          />
        )}
        <Notice>
          {(snippet === null && !sketch && error) ||
            (mentionsSelf && owner && tr(`这是 ${owner.name} 的聊天。请移除对它自己的提及后再发送。`, `This chat belongs to ${owner.name}. Remove the self-mention to send.`)) ||
            (unavailableMention && tr("提及的 Bot 当前无法聊天，请先移除该接收人。", "A mentioned bot is unavailable. Remove that recipient to continue.")) ||
            (conflictingExtensions && tr("已选插件或技能属于当前智能体。请移除它们，或移除 Bot 提及。", "The selected plugins or skills belong to the current agent. Remove them or remove the bot mention.")) ||
            (ambiguous ? tr("有同名 Bot，请从接收人列表中按账号选择。", "Multiple bots share this name. Choose a recipient by account.") : "")}
        </Notice>
      </div>
    </div>
  );
}
