import { useState } from "react";
import { createPortal } from "react-dom";
import type { ChatCreation } from "../../shared/chat-commands.mts";
import type { ComposerPopup } from "../ComposerTools";
import { finishComposerCommand } from "../composerDrafts";
import { GoalDialog, type GoalChange } from "../GoalDialog";
import type { Account, Chat, ChatDraft, Invoke, OpenChat, Participant, PickId, RunSettings, SlashCommand } from "../model";
import { useLanguage } from "../preferences";
import { accountLabel, Modal } from "../ui";
import type { DraftEditor } from "./useDraftEditor";

type DialogState = {bot: Participant} & (
  | {action: "goal"; args?: string}
  | {action: "plan" | "mcp"; title: string; lines: string[]}
);

interface ControlSource {
  chat?: Chat;
  draft?: ChatDraft;
  invoke: Invoke;
  onOpenChat?: OpenChat;
  onNewDraft: (input: ChatCreation) => void;
  setPopup: (popup: ComposerPopup) => void;
  saveSettings: (botId: string, patch: RunSettings) => Promise<RunSettings | void>;
  planMode: boolean;
}

export function useCommandControls(editor: DraftEditor, source: ControlSource) {
  const tr = useLanguage();
  const [dialog, setDialog] = useState<DialogState | null>(null);
  const { chat, draft, invoke, onNewDraft, onOpenChat, setPopup, saveSettings } = source;

  async function run(bot: Participant, { action, name }: SlashCommand, args: string) {
    const session = chat || draft;
    const botId = bot.id;
    const settings = editor.input.settingsByBot[botId];
    if (action === "model" || action === "permission" || action === "quota" || action === "context" || action === "skills") {
      setPopup({ id: action === "skills" ? "add" : action, pinned: true, botId, skillsOnly: action === "skills" });
    } else if (action === "goal") {
      setDialog({ action, bot, args });
    } else if (action === "plan") {
      const planMode = !source.planMode;
      await saveSettings(botId, { planMode });
      setDialog({
        action, bot, title: tr("计划模式", "Plan mode"),
        lines: [planMode ? tr("已开启计划模式", "Plan mode enabled") : tr("已关闭计划模式", "Plan mode disabled")],
      });
    } else if (action === "mcp") {
      const info = await invoke("slashInfo", {
        ...(chat?.id && { chatId: chat.id }), ...(draft && settings && { settings }), botId, name,
      });
      setDialog({ ...info, action, bot });
    } else if (action === "fork") {
      if (!chat?.id)
        throw new Error(tr("请先在此聊天中完成一次原生对话，再创建分支。", "Finish a native turn in this chat before creating a branch."));
      await onOpenChat?.(await invoke("forkChat", { chatId: chat.id, botId }));
    } else if (action === "new" && session) {
      onNewDraft(session.kind === "agent"
        ? { kind: "agent", provider: session.provider, accountId: session.accountId ?? undefined, members: [], projectId: session.projectId }
        : { kind: "direct", members: [botId], projectId: session.projectId });
    } else {
      throw new Error(tr("此快捷命令尚未接入。", "This shortcut is unavailable."));
    }
    return finishComposerCommand(editor.scope, editor.input);
  }
  return { run, dialog, close: () => setDialog(null), goal: (bot: Participant) => setDialog({ action: "goal", bot }) };
}

interface DialogProps {
  dialog: DialogState;
  accounts: Account[];
  invoke: Invoke;
  chatId?: string;
  draftGoal?: string;
  onDraftSave: (update: GoalChange) => Promise<string | undefined>;
  onStarted?: PickId;
  onClose: () => void;
}

export function CommandDialog({ dialog, accounts, ...props }: DialogProps) {
  if (dialog.action === "goal") return createPortal(
    <GoalDialog bot={dialog.bot} initialObjective={dialog.args} {...props}/>, document.body,
  );
  return <Modal title={dialog.title} onClose={props.onClose}
    subtitle={dialog.bot.name + " · " + accountLabel(accounts.find(account => account.id === dialog.bot.accountId))}>
    <ul className="slash-info">
      {dialog.lines.map((line, index) => <li key={index}>{line}</li>)}
    </ul>
  </Modal>;
}
