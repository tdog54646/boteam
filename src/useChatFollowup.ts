import type { Chat, CommandResult, Invoke, Participant, RendererState } from "./model.ts";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { DraftEditor } from "./composer/useDraftEditor";
import type { InputRoute } from "./composer/input";

// The placeholder belongs to one completed reply and one configured agent.
// Even before effect cleanup runs, a changed key hides the previous reply's hint.
export function useChatFollowup(invoke: Invoke, chatId: string | undefined, anchorMessageId: string | null | undefined, actorKey: string, enabled: boolean) {
  const key = JSON.stringify([chatId, anchorMessageId, actorKey]);
  const [answer, setAnswer] = useState<{key: string, text: string, recipientBotId?: string} | null>(null);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const wanted = Boolean(enabled && chatId && anchorMessageId && key !== dismissed);
  const resolved = answer?.key === key;
  useEffect(() => {
    if (!chatId || !anchorMessageId || !wanted || resolved) return;
    let current = true;
    const timer = setTimeout(async () => {
      let result: CommandResult<"chatFollowupSuggestion"> | undefined;
      try {
        result = await invoke("chatFollowupSuggestion", { chatId, anchorMessageId });
      } catch { /* An unavailable prediction leaves the ordinary composer usable. */ }
      // Leave an empty response retryable when this composer becomes eligible again.
      if (current && result?.text) setAnswer({ key, text: result.text, recipientBotId: result.recipientBotId });
    }, 250);
    return () => { current = false; clearTimeout(timer); };
  }, [invoke, key, wanted, resolved, chatId, anchorMessageId]);
  return {
    suggestion: wanted && resolved ? answer.text : "",
    recipientBotId: wanted && resolved ? answer.recipientBotId : undefined,
    dismiss: () => setDismissed(key),
  };
}

interface FollowupSource {
  chat?: Chat;
  members: Participant[];
  state: RendererState;
  invoke: Invoke;
  followupAnchor?: string | null;
}

export function useComposerFollowup(
  editor: DraftEditor, route: InputRoute, { chat, members, state, invoke, followupAnchor }: FollowupSource,
  enabled: boolean, onSubmit: () => void,
) {
  const { isGroup, groupMembers } = route;
  const { accounts } = state;
  const replyMode = chat?.replyMode;
  const actor = isGroup && replyMode?.kind === "bot"
    ? members.find(bot => bot.id === replyMode.botId)
    : isGroup ? groupMembers.find(bot => accounts.some(a => a.id === bot.accountId && a.status === "ready"))
    : members[0];
  const account = accounts.find(item => item.id === actor?.accountId);
  const settings = state.composerSettings?.find(s => s.chatId === chat?.id && s.botId === actor?.id);
  const actorKey = JSON.stringify([actor?.id, actor?.name, account?.id, account?.bindingRevision,
    settings?.model ?? actor?.model ?? account?.model, settings?.effort ?? actor?.effort, replyMode?.kind]);
  const { text, selected, annotations, extensions } = editor.input;
  const { suggestion, recipientBotId, dismiss } = useChatFollowup(invoke, chat?.id, followupAnchor, actorKey,
    enabled && !text && !annotations.length && !selected.length && !Object.keys(extensions).length &&
    !state.botDelegations?.some(work => work.sourceChatId === chat?.id && !work.stopped && !work.resumeTaskId) &&
    Boolean(actor && !actor.paused && account?.status === "ready"));

  // Resolve mentions and routing on the accepted text before using the normal
  // send path. A changed anchor or actor leaves the accepted text editable.
  const pending = useRef<{text: string; anchor?: string | null; actorKey: string} | null>(null);
  function accept(sendNow: boolean) {
    if (!suggestion) return;
    const target = groupMembers.find(bot => bot.id === recipientBotId);
    if (recipientBotId && (!target || !suggestion.startsWith("@" + target.name + " "))) return;
    if (sendNow) pending.current = { text: suggestion, anchor: followupAnchor, actorKey };
    dismiss();
    editor.edit({
      text: suggestion,
      ...(target && { botMentions: [{ start: 0, id: target.id, name: target.name }] }),
    });
    editor.textarea.current?.focus();
  }
  useLayoutEffect(() => {
    const request = pending.current;
    if (!request) return;
    pending.current = null;
    if (request.text === text && request.anchor === followupAnchor && request.actorKey === actorKey) onSubmit();
  });
  return { suggestion, dismiss, accept };
}
