import type { PluginTurnSelection } from "../../shared/contracts/plugins.mts";
import type { DraftSubmission, MessageInput } from "../../shared/chat-commands.mts";
import { finishComposerDraft, recordComposerSubmission, type DraftSettings } from "../composerDrafts.ts";
import type { ChatDraft, Invoke, Participant, RunSettings } from "../model.ts";
import type { EditorInput, InputRoute } from "./input.ts";

export function messageInput(
  input: EditorInput, route: InputRoute, slash?: MessageInput["slash"],
): MessageInput {
  if (slash) return {
    slash, text: ("/" + slash.name + " " + slash.arguments).trimEnd(),
    recipients: [slash.botId], attachmentIds: input.attachmentIds,
  };

  const nativeActions = Object.fromEntries(route.recipients.flatMap(id => {
    const selected = input.extensions[id];
    if (!selected?.length) return [];
    return [[id, {
      extensionIds: selected.map(item => item.id),
      labels: selected.map(item => item.label),
    }] as const];
  }));
  return {
    text: route.managerRouting ? input.text.trimEnd() : input.text.trim(), nativeActions,
    ...(route.managerRouting && route.isGroup
      ? {recipients: input.selected, expectedGroupRecipients: route.recipients}
      : {recipients: route.recipients}),
    ...(input.annotations.length > 0 && { annotations: input.annotations }),
    ...(route.addressed.length > 0 && { mentionedBotIds: route.mentionedBotIds }),
    attachmentIds: input.attachmentIds,
  };
}

export function draftRequest(
  draft: ChatDraft, members: Participant[], projectCwd: string | null, settings: DraftSettings,
  message: Omit<DraftSubmission, "draft">,
): DraftSubmission {
  const roster = new Set(members.map(member => member.id));
  const forMembers = <T>(values: Record<string, T>) =>
    Object.fromEntries(Object.entries(values).filter(([id]) => roster.has(id)));
  return {
    draft, settings: forMembers(settings.settingsByBot), pausedGoals: forMembers(settings.pausedGoals),
    expectedProjectCwd: projectCwd, ...message,
  };
}

interface ChatTarget {
  scope: string;
  invoke: Invoke;
  draft?: never;
  expectedProjectCwd?: string | null;
}

interface DraftTarget {
  scope: string;
  invoke: Invoke;
  draft: ChatDraft;
  members: Participant[];
  expectedProjectCwd: string | null;
}

interface SubmissionOptions {
  slash?: MessageInput["slash"];
  plugin?: PluginTurnSelection;
  pendingSettings?: Promise<RunSettings | void>;
}

// Everything sent or acknowledged comes from the same render snapshot. The
// store reconciles with the latest input only once the host confirms success.
export async function submitMessage(
  target: ChatTarget | DraftTarget, input: EditorInput, route: InputRoute,
  { slash, pendingSettings, plugin }: SubmissionOptions = {},
) {
  const { scope, invoke, expectedProjectCwd } = target;
  if (pendingSettings) await pendingSettings;
  if (plugin && (target.draft || slash)) throw new Error("仅能在已有私聊中发送本轮插件。");
  const message = messageInput(input, route, slash);
  let chatId = scope;
  if (target.draft) {
    const request = draftRequest(target.draft, target.members, target.expectedProjectCwd, input, message);
    await recordComposerSubmission(scope, input, request);
    ({ chatId } = await invoke("sendDraft", request));
  } else {
    await invoke("send", { ...message, chatId, ...(plugin && {pluginSelections:[plugin]}), ...(expectedProjectCwd !== undefined && { expectedProjectCwd }) });
  }
  return { chatId, remaining: finishComposerDraft(scope, chatId, input) };
}

export async function startDraftGoal(target: DraftTarget, settings: DraftSettings, botId: string, objective: string) {
  const request = draftRequest(target.draft, target.members, target.expectedProjectCwd, settings, {
    recipients: [botId], goalObjective: objective,
  });
  const { chatId } = await target.invoke("sendDraft", request);
  finishComposerDraft(target.scope, chatId, { settingsByBot: settings.settingsByBot, pausedGoals: settings.pausedGoals });
  return chatId;
}
