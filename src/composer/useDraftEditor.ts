import { useCallback, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from "react";
import {
  getComposerDraft, setComposerDraft, subscribeComposerDraft, switchComposerDraft,
} from "../composerDrafts";
import { editorInput, type EditInput } from "./input";

// One snapshot for edits, storage events and late acknowledgements. Saving an
// edit is explicit: restoring a snapshot cannot trigger a second write.
export function useDraftEditor(scope: string, onTooLong: () => void) {
  const saved = useSyncExternalStore(
    useCallback(notify => subscribeComposerDraft(scope, notify), [scope]),
    () => getComposerDraft(scope),
  );
  const input = useMemo(() => editorInput(saved), [saved]);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const pendingCaret = useRef<number | null>(null);
  useLayoutEffect(() => {
    const el = textarea.current;
    if (el?.value) el.setSelectionRange(el.value.length, el.value.length);
  }, [scope]);
  useLayoutEffect(() => {
    const caret = pendingCaret.current;
    if (caret === null) return;
    pendingCaret.current = null;
    textarea.current?.focus();
    textarea.current?.setSelectionRange(caret, caret);
  });
  const edit: EditInput = (patch, caret) => {
    if (caret !== undefined) pendingCaret.current = caret;
    if (!setComposerDraft(scope, { ...getComposerDraft(scope), ...patch })) {
      pendingCaret.current = null;
      onTooLong();
    }
  };
  function switchDraft() {
    switchComposerDraft(scope);
    textarea.current?.focus();
  }
  return { scope, input, edit, textarea, alternates: saved?.alternates, switchDraft };
}
export type DraftEditor = ReturnType<typeof useDraftEditor>;
