import "./conversation.css";
import React, { useEffect, useImperativeHandle, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ArrowUp, Plug, Square, X } from "lucide-react";
import type { ChatCreation, MessageInput } from "../shared/chat-commands.mts";
import type {
  Annotation, Attachment, Chat, ChatDraft, Extension, Invoke, OpenChat, Participant, PickId,
  ProjectChooserProps, RendererState, SlashCommand,
} from "./model.ts";
import { usePreferences } from "./preferences";
import { accountLabel, Button, errorText, lazyView, Notice, Spinner } from "./ui";
import { botDispatchDraft, dispatchModeLabel } from "./botDispatchDraft";
import { BotDispatchDialog } from "./BotDispatchDialog";
import { ComposerSlashMenu, slashToken, useComposerSlash } from "./ComposerSlash";
import type { GoalChange } from "./GoalDialog";
import { ComposerTools, type ComposerPopup } from "./ComposerTools";
import { DraftSettingsReview } from "./DraftSettingsReview";
import { useComposerActions } from "./useComposerActions";
import { useComposerFollowup } from "./useChatFollowup";
import { ComposerAnnotations } from "./ComposerAnnotations";
import { FirstChatProject } from "./FirstChatProject";
import { composerScope, finishComposerDraft, maxDraftTextLength, removeComposerAnnotations } from "./composerDrafts";
import { AttachmentChips, AttachmentDialog, useAttachments } from "./composer/attachments";
import { CommandDialog, useCommandControls } from "./composer/commands";
import { draftSession, routeInput, textChange } from "./composer/input";
import { composerShortcut } from "./composer/keyboard";
import { RecipientChips, RecipientMenu, RecipientTrigger, useRecipientPicker } from "./composer/recipients";
import { startDraftGoal, submitMessage } from "./composer/submission";
import { useComposerOperation } from "./composer/useComposerOperation";
import { useComposerSettings } from "./composer/useComposerSettings";
import { useNewDrawing } from "./fileMenu.ts";
import { usePluginMenu } from "./plugins/usePluginMenu.ts";
import { TurnControls } from "./composer/TurnControls.tsx";
import { ComposerToolbar } from "./composer/Toolbar.tsx";
import { useDraftEditor } from "./composer/useDraftEditor";

export interface SourceControl { pickFiles: () => Promise<boolean> }
export interface SourceDraft { chatId: string; files: Attachment[]; canPick: boolean }
export interface ComposerBindings {
  state: RendererState;
  members: Participant[];
  invoke: Invoke;
  firstProject?: Omit<ProjectChooserProps, "projects"> | null;
  onNewDraft: (input: ChatCreation) => void;
  openBotPanel?: (view: "items" | "tools") => void;
  sourceControl: React.Ref<SourceControl>;
  onDraftFiles: (draft: SourceDraft) => void;
}
type ComposerProps = ComposerBindings & {
  onBusyChange?: (busy: boolean) => void;
  followupAnchor?: string | null;
} & (
  | {chat: Chat; draft?: never; onOpenChat: OpenChat; onSent?: PickId}
  | {draft: ChatDraft; chat?: never; onOpenChat?: never; onSent: PickId}
);

const PluginActions = lazyView(() => import("./plugins/PluginActions.tsx"), "PluginActions");
const SlackMirrorControl = lazyView(() => import("./BotManagedSlack"), "SlackMirrorControl");

export function Composer({
  chat,
  members,
  state,
  invoke,
  draft,
  onNewDraft,
  openBotPanel,
  onSent,
  onOpenChat = onSent,
  onBusyChange,
  sourceControl,
  onDraftFiles,
  followupAnchor,
  firstProject,
}: ComposerProps) {
  const { t: tr, shortcuts } = usePreferences();
  const modelShortcut = !Object.values(shortcuts).includes("Mod+Shift+M");
  const { accounts } = state;
  const session = React.useMemo(() => chat || draftSession(draft), [chat, draft]);
  const scope = composerScope(chat, draft) ?? session.id;
  const projectCwd = chat ? chat.initialProjectCwd ?? null : draft?.folder ??
    state.projects?.find(project => project.id === draft?.projectId)?.folders[0] ?? null;
  const operation = useComposerOperation();
  const { busy, error, setError } = operation;
  const editor = useDraftEditor(scope, () => setError(tr("插入后超出消息长度限制，已保留原草稿。",
    "This would exceed the message limit. Your draft is unchanged.")));
  const { input, edit, textarea } = editor;
  const { text, selected, botMentions, annotations, extensions, settingsByBot, pausedGoals } = input;
  const route = routeInput(session, members, state, input);
  const { recipients, isGroup, slashTarget, extensionRecipients, owner, candidates, dispatch, dispatching,
    dispatchCandidates, unavailableMention, mentionsSelf, conflictingExtensions, ambiguous } = route;
  const [popup, setPopup] = useState<ComposerPopup | null>(null);
  const [dispatchDialog, setDispatchDialog] = useState(false);
  const restoreDispatchFocus = useRef(false);
  const picker = useRecipientPicker(editor, route, accounts, () => setPopup(null));
  const attachments = useAttachments({
    scope, ids: input.attachmentIds, invoke, enabled: members.length > 0, operation, closePopup: () => setPopup(null),
  });
  const { files, ready: filesReady, working: workingFiles, canPick, dragging } = attachments;
  useImperativeHandle(sourceControl, () => ({ pickFiles: attachments.tools.onFiles }));
  useEffect(() => {
    onDraftFiles?.({ chatId: session.id, files, canPick });
  }, [session.id, files, canPick, onDraftFiles]);
  useEffect(() => {
    onBusyChange?.(busy || workingFiles);
    return () => onBusyChange?.(false);
  }, [busy, workingFiles, onBusyChange]);
  useEffect(() => {
    if (!dispatchDialog && restoreDispatchFocus.current) {
      restoreDispatchFocus.current = false;
      textarea.current?.focus();
    }
  }, [dispatchDialog, textarea]);
  useEffect(() => {
    if (!popup) return;
    function outside(event: PointerEvent) {
      if (!(event.target instanceof Element) || !event.target.closest(".composer-slot")) setPopup(null);
    }
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [popup]);

  const recipientKey = recipients.join(",");
  const [inspected, setInspected] = useState<{recipients: string; id: string} | null>(null);
  const inspectedId = (route.match && slashTarget?.id) || popup?.botId ||
    (inspected?.recipients === recipientKey ? inspected.id : recipients[0]);
  const inspectedBot = members.find(member => member.id === inspectedId) || members[0];
  const actions = useComposerActions({ state, chat, draft, bot: inspectedBot, projectCwd,
    draftSettings: draft && inspectedBot && settingsByBot[inspectedBot.id], invoke });
  const settings = useComposerSettings(editor, { draft, state, members, invoke, actions });
  const pendingSettings = settings.pendingReview;
  const newDrawing=useNewDrawing();
  const plugins = usePluginMenu({
    session, chatId: chat?.id, members, bot: inspectedBot, state, invoke, editor, setError,
    showMenu: popup?.id === "add" && !popup.skillsOnly, busy: busy || workingFiles || !!pendingSettings,
  });
  const controls = useCommandControls(editor, {
    chat, draft, invoke, onNewDraft, onOpenChat, setPopup, saveSettings: settings.save, planMode: actions.planMode,
  });
  const slash = useComposerSlash({
    text, textarea, match: route.match, target: slashTarget, actions, onSubmit: send,
    enabled: !popup && !picker.open && !controls.dialog && !busy && !pendingSettings,
  });
  const activeTasks = (state.view?.activity.tasks ?? state.tasks).filter(task => task.chatId === chat?.id &&
    ["queued", "running", "approval"].includes(task.status));
  const hasContent = Boolean(text.trim() || files.length || annotations.length || route.hasCommand);
  const stopping = activeTasks.length > 0 && !hasContent;
  const canSend = Boolean(
    hasContent && (recipients.length || (chat?.replyMode && members.length) || slash.match) &&
    !route.soloConflict && !unavailableMention && !conflictingExtensions && !dispatch?.error && !ambiguous && !picker.editing &&
    !settings.savingDraft && !pendingSettings && !busy && !firstProject?.disabled && filesReady && !workingFiles,
  );
  const followup = useComposerFollowup(editor, route, { chat, members, state, invoke, followupAnchor },
    !pendingSettings && !activeTasks.length && filesReady && !files.length && !picker.open && !popup?.pinned &&
    !controls.dialog && !dispatchDialog && !workingFiles && !busy && !dragging && !attachments.dialog,
    () => { if (!activeTasks.length) send(); });
  const { suggestion } = followup;

  function removeAnnotations(items: Annotation[]) {
    for (const id of removeComposerAnnotations(scope, items)) {
      invoke("discardAnnotationImage", { scope, id }).catch((error: unknown) => setError(errorText(error)));
    }
  }
  function removeExtension(botId: string, id: string) {
    const next = { ...extensions };
    const retained = next[botId]?.filter(item => item.id !== id) || [];
    if (retained.length) next[botId] = retained;
    else delete next[botId];
    edit({ extensions: next });
  }
  function toggleExtension(bot: Participant, item: Extension, maxExtensions: number, singleRecipient = false) {
    const list = extensions[bot.id] || [];
    if (list.some(entry => entry.id === item.id)) removeExtension(bot.id, item.id);
    else {
      if (maxExtensions > 1 && list.length >= maxExtensions) {
        setError(tr(`每条消息最多为此成员选择 ${maxExtensions} 项扩展。`, `Choose up to ${maxExtensions} extensions per message for this member.`));
        return;
      }
      edit({
        selected: isGroup && singleRecipient ? [bot.id] : isGroup && !recipients.includes(bot.id) ? [...selected, bot.id] : selected,
        extensions: {
          ...(singleRecipient ? {} : extensions),
          [bot.id]: maxExtensions === 1 ? [item] : [...list, item],
        },
      });
    }
    textarea.current?.focus();
  }
  function change(event: React.ChangeEvent<HTMLTextAreaElement>) {
    const { value, selectionStart } = event.target;
    edit(textChange(input, value, selectionStart));
    slash.cancelPending();
    slash.reveal();
    if (error) setError("");
    if (slashToken(value)) {
      picker.close();
      setPopup(null);
    } else picker.search(value, selectionStart);
  }

  function selectSlashMember(id: string) {
    edit({ slashMember: id });
    slash.reveal();
    textarea.current?.focus();
  }
  function chooseSlash(command: SlashCommand | undefined, fromSend = false) {
    if (busy || pendingSettings || firstProject?.disabled || !slashTarget || !command) return;
    if (annotations.length) {
      setError(tr("请先发送或移除注释，再执行快捷命令。", "Send or remove the annotations before running a shortcut."));
      return;
    }
    if (plugins.selected) {
      setError(tr("请先移除本轮插件工具，再执行快捷命令。","Remove this turn’s tool before using a shortcut."));
      return;
    }
    const { action, name } = command;
    const botId = slashTarget.id;
    const args = slash.exact?.name === name ? slash.args : "";
    setError("");
    if (["prompt", "compact", "review", "extension"].includes(action)) {
      if (fromSend || (slash.exact && slash.hasArguments)) {
        if (Object.values(extensions).some(items => items.length)) {
          setError(tr("请移除已选插件与技能，再单独发送这条快捷命令。", "Remove the selected plugins and skills before sending this shortcut."));
          return;
        }
        sendMessage({ botId, name, arguments: args });
      } else {
        edit({ slashMember: botId, text: "/" + name + " " });
        slash.dismiss();
        textarea.current?.focus();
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
    void operation.run(async () => {
      const remaining = await controls.run(slashTarget, command, args);
      if (!remaining?.text) slash.dismiss();
    });
  }
  function send() {
    if (!canSend) return;
    if (!slash.match) return sendMessage();
    if (!slashTarget || !slash.ready || slash.error) {
      slash.reveal();
      slash.waitForCatalog();
      return;
    }
    if (slash.exact) return chooseSlash(slash.exact, true);
    if (slash.open && slash.rows.length) return chooseSlash(slash.rows[slash.index]);
    if (text === "/") return slash.reveal();
    setError(tr("当前成员的原生工具未提供 /", "This member’s CLI does not provide /") + slash.name + "。");
  }

  function acceptSuggestion(sendNow: boolean) {
    if (!operation.isBusy()) followup.accept(sendNow);
  }
  function toolShortcut(event: React.KeyboardEvent<HTMLDivElement>) {
    if (!inspectedBot || event.defaultPrevented || event.nativeEvent.isComposing || event.repeat ||
        event.metaKey || event.altKey || popup?.pinned || picker.open || slash.open) return;
    if (modelShortcut && event.ctrlKey && event.shiftKey && event.code === "KeyM") {
      event.preventDefault();
      setPopup({ id: "model", pinned: true, botId: inspectedBot.id });
    } else if (event.key === "@" && !event.ctrlKey && canPick &&
        event.target instanceof Element && event.target.matches(".composer-tools button")) {
      // In the draft, @ belongs to the mention picker.
      event.preventDefault();
      setPopup({ id: "add", pinned: true, botId: inspectedBot.id });
    }
  }
  function keyDown(event: React.KeyboardEvent<HTMLTextAreaElement>) {
    const choices = slashTarget ? slash.rows : members;
    const action = composerShortcut(event.nativeEvent, {
      suggestion: Boolean(suggestion), slashChoices: slash.open ? choices.length : undefined,
      recipientsOpen: picker.open, onlyMatch: Boolean(picker.onlyMatch), matchesEveryone: picker.matchesEveryone,
      isGroup, canSend,
    });
    if (!action) return;
    if (action === "closeMenus") {
      setPopup(null);
      picker.close();
      return;
    }
    if (action === "moveRecipients") return picker.move(event);
    event.preventDefault();
    switch (action) {
      case "prevent": return;
      case "acceptSuggestion": return acceptSuggestion(false);
      case "dismissSuggestion": return followup.dismiss();
      case "dismissSlash": return slash.dismiss();
      case "moveSlash": {
        const step = event.key === "ArrowDown" ? 1 : -1;
        return slash.setActive((slash.index + choices.length + step) % choices.length);
      }
      case "chooseSlash": {
        if (slashTarget) return chooseSlash(slash.rows[slash.index]);
        const member = members[slash.index];
        if (member) selectSlashMember(member.id);
        return;
      }
      case "chooseRecipient": return picker.onlyMatch && picker.choose(picker.onlyMatch);
      case "openRecipients": return picker.showAll();
      case "send": return send();
    }
  }

  function stop() {
    return operation.run(async () => {
      const outcomes = await Promise.allSettled(activeTasks.map(task => invoke("cancel", { taskId: task.id })));
      const failed = outcomes.find(outcome => outcome.status === "rejected");
      if (failed) throw failed.reason;
    });
  }
  const target = draft ? { scope, invoke, draft, members, expectedProjectCwd: projectCwd }
    : { scope, invoke, expectedProjectCwd: firstProject ? projectCwd : undefined };
  async function saveDraftGoal({ action, botId, objective, status }: GoalChange) {
    if (action === "set" && status === "active") {
      if (!target.draft) throw new Error(tr("草稿已关闭。", "The draft is closed."));
      return startDraftGoal(target, input, botId, objective);
    }
    const next = { ...pausedGoals };
    if (action === "clear") delete next[botId];
    else next[botId] = objective;
    edit({ pausedGoals: next });
    return undefined;
  }
  function sendMessage(command?: MessageInput["slash"]) {
    if (!canSend || attachments.isWorking() || (draft && settings.pending)) return;
    void operation.run(async () => {
      const submitted = { ...input, attachmentIds: files.map(file => file.id) };
      const { chatId, remaining } = await submitMessage(target, submitted, route, {
        slash: command, pendingSettings: settings.pending, plugin:plugins.selected?.tool.selection,
      });
      plugins.removeTool();
      attachments.sent(!draft && Boolean(remaining?.hasAttachments));
      setPopup(null);
      picker.closeAndFocus();
      await onSent?.(chatId);
    });
  }
  return (
    <div className={`composer-area${draft ? " home-composer" : ""}`}>
      <div className="composer-wrap" ref={picker.root}>
        {chat && !isGroup && !chat.channelBotId && <TurnControls key={chat.id} chatId={chat.id}
          state={state} invoke={invoke} operation={operation} hasContent={hasContent}
          canSteer={canSend && !!text.trim() && !files.length && !annotations.length && !slash.match &&
            !plugins.selected && !route.addressed.length && !dispatching && !route.hasCommand && recipients.length === 1}
          onStop={stop} onSteer={async (task, key) => {
            if (task.botId !== recipients[0]) throw new Error(tr("接收人已变更。", "Recipient changed."));
            try {
              await invoke("steerTurn", {chatId:chat.id,taskId:task.id,key,text});
            } catch (error) {
              throw new Error(tr("未确认送达，草稿已保留。", "Delivery unconfirmed. Draft kept. ") + errorText(error));
            }
            finishComposerDraft(scope, chat.id, input);
            picker.closeAndFocus();
          }}/>}
        {chat?.slackMirror && <SlackMirrorControl key={chat.id} chat={chat} invoke={invoke}/>}
        {pendingSettings && <DraftSettingsReview
          {...{ members, accounts, settingsByBot, pausedGoals }}
          busy={busy || workingFiles}
          onResolve={apply => operation.run(() => settings.resolve(apply))}
        />}
        {editor.alternates && <Button disabled={busy || workingFiles} onClick={editor.switchDraft}>
          {tr("切换到另一份未发送的草稿", "Switch to another unsent draft")}
        </Button>}
        {firstProject && <div className="composer-project-row">
          <FirstChatProject projects={state.projects} {...firstProject} disabled={firstProject.disabled || busy} />
        </div>}
        {slash.open && <ComposerSlashMenu
          slash={slash} members={members} accounts={accounts} target={slashTarget} isGroup={isGroup}
          onTarget={selectSlashMember} onChoose={chooseSlash}
        />}
        {picker.open && <RecipientMenu picker={picker} route={route}/>}
        <div className={`composer${dragging ? " is-dragging" : ""}`} {...attachments.dropEvents} onKeyDown={toolShortcut}>
          {annotations.length > 0 && <ComposerAnnotations
            annotations={annotations} scope={scope} disabled={busy} onRemove={removeAnnotations}
            onChange={change => edit({ annotations: typeof change === "function" ? change(annotations) : change })}
          />}
          <AttachmentChips scope={scope} files={files} disabled={busy || workingFiles} remove={attachments.remove}/>
          {plugins.selected && <div className="attachment-chips" aria-label={tr("本轮插件工具","Tool for this turn")}>
            <span><Plug size={13}/><span>{tr("仅本轮","This turn")} · {plugins.selected.tool.selection.name}</span>
              <button type="button" disabled={busy} aria-label={tr("移除本轮工具","Remove tool")} onClick={plugins.removeTool}>
                <X size={12}/>
              </button>
            </span>
          </div>}
          {extensionRecipients.some(id => extensions[id]?.length) && (
            <div className="attachment-chips" aria-label={tr("已选插件与技能", "Selected plugins and skills")}>
              {extensionRecipients.flatMap(id => (extensions[id] || []).map(item => (
                <span key={id + item.id}>
                  <Plug size={13} />
                  <span>
                    {isGroup && members.find(m => m.id === id)?.name + " · "}
                    {item.label}
                  </span>
                  <button type="button" disabled={busy}
                    aria-label={tr(`移除 ${item.label}`, `Remove ${item.label}`)}
                    onClick={() => removeExtension(id, item.id)}>
                    <X size={12} />
                  </button>
                </span>
              )))}
            </div>
          )}
          {slashTarget && slash.exact && slash.hasArguments && (slash.exact.argumentHint || isGroup) && (
            <small className="slash-caption">
              {isGroup && slashTarget.name + " · " + accountLabel(accounts.find(a => a.id === slashTarget.accountId))}
              {isGroup && slash.exact.argumentHint && " · "}
              {slash.exact.argumentHint}
            </small>
          )}
          {route.managerRouting && hasContent && !ambiguous && !unavailableMention && <small className="slash-caption">
            {tr("首轮收件人", "First recipients")} · {recipients.length
              ? recipients.map(id => candidates.find(bot => bot.id === id)?.name || owner?.name).join(tr("、", ", "))
              : tr("无人回复", "No replies")}
            {recipients.length > 1 && tr(" · 各自回复", " · Each replies directly")}
            {route.limits?.blocked && tr(" · 禁止委派", " · No delegation")}
            {!!route.limits?.excluded.length && <>{tr(" · 禁止联系 ", " · Do not contact ")}
              {route.limits.excluded.map(id => candidates.find(bot => bot.id === id)?.name ||
                state.bots.find(bot => bot.id === id)?.name).join(tr("、", ", "))}</>}
            {route.limits?.readOnly && tr(" · 只读", " · Read-only")}
          </small>}
          {route.soloConflict && <Notice>{tr("本轮要求单独处理，请只选择一位接收人。",
            "This request calls for one respondent. Choose a single recipient.")}</Notice>}
          {dispatch?.error && <Notice>{tr(dispatch.error, "Choose a single action and the appropriate number of bots.")}</Notice>}
          {dispatching && dispatch?.mode && <small className="slash-caption">{route.staged
            ? tr("完成后独立复核","Independent review after completion") : dispatchModeLabel(dispatch.mode, tr)} · {dispatch.chooseTargets
            ? tr("由当前智能体选择接单人", "The current agent chooses the assignee")
            : dispatch.targetIds.map(id => dispatchCandidates.find(bot => bot.id === id)?.name).join(tr("、", ", "))}</small>}
          <RecipientChips picker={picker} route={route} bots={state.bots} text={text}/>
          <textarea
            ref={textarea}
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
            maxLength={maxDraftTextLength}
            aria-label={draft ? tr("新对话消息", "New chat message") : tr("消息内容", "Message")}
            aria-autocomplete="list"
            aria-controls={picker.open ? picker.menuId : slash.open ? slash.listId : undefined}
            aria-activedescendant={
              slash.open && (slashTarget ? slash.rows.length : members.length)
                ? slash.listId + "-" + slash.index
                : undefined
            }
            onFocus={() => { if (!slash.hasArguments) slash.reveal(); }}
            onChange={change}
            onCompositionStart={() => { plugins.composing.current = true; }}
            onCompositionEnd={() => { plugins.composing.current = false; }}
            onKeyDown={keyDown}
          />
          <ComposerToolbar blocked={!!popup?.pinned || picker.open || slash.open} setPopup={setPopup}>
            <ComposerTools
              bot={inspectedBot}
              modelShortcut={modelShortcut}
              actionCatalog={actions}
              onInspect={id => {
                setInspected({ recipients: recipientKey, id });
                if (popup?.botId) setPopup({ ...popup, botId: id });
                if (slash.match && slashTarget) edit({ slashMember: id });
              }}
              filesDisabled={!canPick}
              {...attachments.tools}
              onNewDrawing={newDrawing ? () => {setPopup(null);picker.close();newDrawing();} : undefined}
              onPlugins={plugins.show ? () => {
                setPopup(null);
                picker.close();
                plugins.show?.();
              } : undefined}
              onDispatch={route.canOfferDispatch ? () => {
                setPopup(null);
                picker.close();
                restoreDispatchFocus.current = true;
                setDispatchDialog(true);
              } : undefined}
              onNative={toggleExtension}
              onGoal={controls.goal}
              selectedExtensions={extensions}
              chatId={chat?.id}
              state={state}
              members={members}
              isGroup={isGroup}
              invoke={invoke}
              saveSettings={settings.save}
              draftSettings={draft ? settingsByBot : undefined}
              popup={popup}
              setPopup={next => {
                if (picker.open) picker.close();
                setPopup(next);
              }}
              busy={busy || pendingSettings}
              setError={setError}
            >
              {isGroup && <RecipientTrigger picker={picker} disabled={!members.length}/>}
            </ComposerTools>
            <button
              type="button"
              className="send-btn"
              aria-label={stopping ? tr("停止当前对话任务", "Stop current task") : tr("发送消息", "Send message")}
              data-hint=""
              aria-keyshortcuts={!stopping && canSend && !suggestion ? "Enter" : undefined}
              disabled={stopping ? busy : !canSend && !suggestion}
              onClick={stopping ? stop : suggestion ? () => acceptSuggestion(true) : send}
            >
              {busy ? <Spinner size={15} /> : stopping ? <Square size={10} fill="currentColor" /> : <ArrowUp size={17} />}
            </button>
          </ComposerToolbar>
        </div>
        {dispatchDialog && createPortal(
          <BotDispatchDialog candidates={candidates.filter(bot => bot.id !== owner?.id)} accounts={accounts}
            permissionModes={state.permissionModes}
            onClose={() => setDispatchDialog(false)}
            onChoose={(mode, bots) => {
              const next = botDispatchDraft(mode, bots, text, botMentions, tr);
              setDispatchDialog(false);
              edit({ text: next.text, botMentions: next.mentions }, next.text.length);
            }}/>, document.body,
        )}
        {plugins.active && inspectedBot && createPortal(
          <PluginActions key={plugins.active.key} bot={inspectedBot} session={session} entries={plugins.active.entries}
            openBotPanel={openBotPanel} invoke={invoke} onInsert={plugins.insert} onUse={plugins.useForTurn} onClose={plugins.close}/>, document.body,
        )}
        {plugins.undo && <div className="plugin-undo" role="status">
          {tr("已插入草稿", "Added to draft")}
          <button type="button" onClick={plugins.undo} disabled={busy}>{tr("撤销插入", "Undo insertion")}</button>
        </div>}
        {controls.dialog && (controls.dialog.action !== "goal" || !pendingSettings) && <CommandDialog
          dialog={controls.dialog} accounts={accounts} chatId={chat?.id} invoke={invoke}
          draftGoal={pausedGoals[controls.dialog.bot.id]} onDraftSave={saveDraftGoal}
          onStarted={draft ? onSent : undefined} onClose={controls.close}
        />}
        {attachments.dialog && <AttachmentDialog mode={attachments.dialog} busy={workingFiles} error={error}
          onClose={attachments.close} attach={attachments.attach}/>}
        <Notice>
          {(!attachments.dialog && error) ||
            (mentionsSelf && owner && tr(`这是 ${owner.name} 的聊天。请移除对它自己的提及后再发送。`, `This chat belongs to ${owner.name}. Remove the self-mention to send.`)) ||
            (unavailableMention && tr("提及的 Bot 当前无法聊天，请先移除该接收人。", "A mentioned bot is unavailable. Remove that recipient to continue.")) ||
            (conflictingExtensions && tr("已选插件或技能属于当前智能体。请移除它们，或移除 Bot 提及。", "The selected plugins or skills belong to the current agent. Remove them or remove the bot mention.")) ||
            (ambiguous ? tr("有同名 Bot，请从接收人列表中按账号选择。", "Multiple bots share this name. Choose a recipient by account.") : "")}
        </Notice>
      </div>
    </div>
  );
}
