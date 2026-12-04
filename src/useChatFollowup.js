import { useEffect, useState } from "react";

// The placeholder belongs to one completed reply and one configured agent.
// Even before effect cleanup runs, a changed key hides the previous reply's hint.
export function useChatFollowup(invoke, chatId, anchorMessageId, actorKey, enabled) {
  const key = JSON.stringify([chatId, anchorMessageId, actorKey]);
  const [answer, setAnswer] = useState(null);
  const [dismissed, setDismissed] = useState(null);
  const wanted = Boolean(enabled && chatId && anchorMessageId && key !== dismissed);
  const resolved = answer?.key === key;
  useEffect(() => {
    if (!wanted || resolved) return;
    let current = true;
    const timer = setTimeout(async () => {
      let result;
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
