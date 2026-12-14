interface ShortcutContext {
  suggestion: boolean;
  // Undefined means closed. A menu still loading has zero choices.
  slashChoices?: number;
  recipientsOpen: boolean;
  onlyMatch: boolean;
  matchesEveryone: boolean;
  isGroup: boolean;
  canSend: boolean;
}

type Key = Pick<KeyboardEvent, "key" | "keyCode" | "isComposing" | "repeat" | "shiftKey" | "metaKey" | "ctrlKey" | "altKey">;

export function composerShortcut(event: Key, context: ShortcutContext) {
  const { key, shiftKey } = event;
  if (event.isComposing || event.keyCode === 229) return;
  if (key === "Enter" && event.repeat && !shiftKey) return "prevent";
  if (context.suggestion && !shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey) {
    if (key === "Escape") return "dismissSuggestion";
    if (["Enter", "Tab", "ArrowRight"].includes(key)) return "acceptSuggestion";
  }
  const arrow = key === "ArrowDown" || key === "ArrowUp";
  if (context.slashChoices !== undefined && !shiftKey) {
    if (key === "Escape") return "dismissSlash";
    if (context.slashChoices && arrow) return "moveSlash";
    if (context.slashChoices && (key === "Enter" || key === "Tab")) return "chooseSlash";
  }
  if (key === "Escape") return "closeMenus";
  if (arrow && context.recipientsOpen) return "moveRecipients";
  if (shiftKey) return;
  if (context.onlyMatch && !context.matchesEveryone &&
      (key === "Tab" || (key === "Enter" && !context.isGroup))) return "chooseRecipient";
  if (key !== "Enter") return;
  if (context.canSend) return "send";
  if (context.onlyMatch) return "chooseRecipient";
  if (context.isGroup && !context.recipientsOpen) return "openRecipients";
  return "prevent";
}
