import type { NamedEntity } from "./model.ts";
export interface Mention extends NamedEntity { start: number }

const everyone = ["全体成员", "全体", "所有人"];
const separator = /[\s，。！？、：；,.!?:;()（）[\]{}@＠]/u;

// Resolve display names only at mention boundaries. Duplicate Bot names need
// an explicit ID from the picker, which also shows each bound account.
export function resolveMentions(text: string, members: NamedEntity[], explicit: string[] = [], { allowEveryone = true, everyoneMembers = members, picked = [] }: {allowEveryone?: boolean, everyoneMembers?: NamedEntity[], picked?: Mention[]} = {}) {
  const names = [
    ...new Set([...(allowEveryone ? everyone : []), ...members.map((bot) => bot.name)]),
  ].sort((a, b) => b.length - a.length);
  const tokens: {start: number, end: number, ids: string[], ambiguous: boolean}[] = [];
  for (const match of text.matchAll(/[@＠]/gu)) {
    const start = match.index;
    if (start && /[a-z\d_.+-]/i.test(text.charAt(start - 1))) continue;
    const rest = text.slice(start + 1);
    const binding = picked.find(item => item.start === start);
    if (binding && rest.startsWith(binding.name) &&
        (rest.length === binding.name.length || separator.test(rest.charAt(binding.name.length)))) {
      tokens.push({ start, end: start + 1 + binding.name.length, ids: [binding.id], ambiguous: false });
      continue;
    }
    const name = names.find(
      (name) =>
        rest.startsWith(name) &&
        (rest.length === name.length || separator.test(rest.charAt(name.length))),
    );
    if (!name) continue;
    const all = allowEveryone && everyone.includes(name);
    const matches = all ? everyoneMembers : members.filter((bot) => bot.name === name);
    const ids =
      !all && matches.length > 1
        ? matches
            .filter((bot) => explicit.includes(bot.id))
            .map((bot) => bot.id)
        : matches.map((bot) => bot.id);
    tokens.push({
      start,
      end: start + name.length + 1,
      ids,
      ambiguous: !all && !ids.length,
    });
  }
  return tokens;
}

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
