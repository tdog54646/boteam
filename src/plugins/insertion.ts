import type { Participant, Session, WorkspaceSnapshot } from "../model.ts";
import { maxDraftTextLength } from "../composerDrafts.ts";
import { routeInput, type EditorInput } from "../composer/input.ts";
import { shiftMentions } from "../mentions.ts";

interface Insertion {
  session: Session; members: Participant[]; state: WorkspaceSnapshot; input: EditorInput;
  start: number; end: number;
}

// Re-run the same parser used at send time, including across the two splice boundaries.
export function pluginInsertion({session,members,state,input,start,end}: Insertion, value:string) {
  if (start < 0 || start > end || end > input.text.length) return "stale";
  const text = input.text.slice(0,start) + value + input.text.slice(end);
  if (text.length > maxDraftTextLength) return "length";
  const botMentions = shiftMentions(input.botMentions,start,end,value.length);
  if (botMentions.length !== input.botMentions.length) return "routing";
  const before = routeInput(session,members,state,input);
  const after = routeInput(session,members,state,{...input,text,botMentions});
  if (before.match || after.match || before.dispatching || after.dispatching || before.dispatch?.error || after.dispatch?.error ||
      before.tokens.some(token=>token.end > start && token.start < end)) return "routing";
  const shift = value.length - (end-start);
  const tokens = before.tokens.map(token => token.start < end ? token :
    {...token,start:token.start+shift,end:token.end+shift});
  if (JSON.stringify([tokens,before.recipients,before.addressed]) !==
      JSON.stringify([after.tokens,after.recipients,after.addressed])) return "routing";
  return {patch:{text,botMentions},caret:start+value.length};
}
