import type { NamedEntity } from "./model.ts";
export interface Mention extends NamedEntity { start: number }

export { resolveMentions } from "../shared/member-addressing.mts";

// Preserve picker IDs across edits before or after a token. An edit inside it
// turns it back into typed text and requires a new choice for duplicate names.
export function shiftMentions(picked: Mention[], start: number, end: number, insertedLength: number) {
  return picked.flatMap(item => {
    if (item.start + 1 + item.name.length <= start) return [item];
    if (item.start >= end) return [{ ...item, start: item.start + insertedLength - (end - start) }];
    return [];
  });
}

export function editMentions(picked: Mention[], before: string, after: string, caret?: number) {
  if (!picked.length || before === after) return picked;
  let start = 0;
  let oldEnd = before.length;
  let newEnd = after.length;
  // The suffix after the post-edit caret is untouched in a normal textarea
  // edit. Anchor there first so deleting identical text keeps the correct ID.
  const limit = caret != null && Number.isInteger(caret) ? caret : after.length;
  while (oldEnd > 0 && newEnd > limit && before[oldEnd - 1] === after[newEnd - 1]) {
    oldEnd--;
    newEnd--;
  }
  while (start < oldEnd && start < newEnd && before[start] === after[start]) start++;
  while (oldEnd > start && newEnd > start && before[oldEnd - 1] === after[newEnd - 1]) {
    oldEnd--;
    newEnd--;
  }
  return shiftMentions(picked, start, oldEnd, newEnd - start);
}
