import { addressableText, delegationLimits, unknownLeadingMention } from "../../shared/member-addressing.mts";
import { defaultGroupMode, localManagerProvider, managerInitialRoute } from "../../shared/initial-recipients.mts";
import { stagedReview } from "../../shared/worker-intent.mts";
import { botDispatchIntent, groupDispatchIntent, type DispatchIntent } from "../../shared/bot-dispatch-intent.mts";
import type { ComposerDraft } from "../composerDrafts.ts";
import { mentionAudience } from "../conversationActors.ts";
import { editMentions, resolveMentions, shiftMentions } from "../mentions.ts";
import type { NamedEntity, Participant, Session, WorkspaceSnapshot } from "../model.ts";

// A snapshot of just the active editor, without storage metadata or alternates.
export function editorInput(saved?: ComposerDraft) {
  return {
    text: saved?.text || "",
    selected: saved?.selected || [],
    botMentions: saved?.botMentions || [],
    extensions: saved?.extensions || {},
    slashMember: saved?.slashMember,
    annotations: saved?.annotations || [],
    settingsByBot: saved?.settingsByBot || {},
    pausedGoals: saved?.pausedGoals || {},
    attachmentIds: saved?.attachmentIds || [],
  };
}
export type EditorInput = ReturnType<typeof editorInput>;
export type EditInput = (patch: Partial<Omit<EditorInput, "attachmentIds">>, caret?: number) => void;

// A second slash in the first token is a filesystem path.
export function slashToken(text: string) {
  return /^\/([^\s/\\]*)(?:(\s)([\s\S]*))?$/u.exec(text.trimStart());
}

export function textChange(input: EditorInput, text: string, caret: number) {
  return {
    text,
    botMentions: editMentions(input.botMentions, input.text, text, caret),
    slashMember: text.trimStart().startsWith("/") && input.text.trimStart().startsWith("/")
      ? input.slashMember : undefined,
  };
}

export function mentionAt(text: string, end: number) {
  const term = text.slice(0, end).match(/(?<![a-z\d_.+-])[@＠]([^\s@＠]*)$/iu)?.[1];
  return term === undefined ? null : { start: end - term.length - 1, end, term };
}

export function insertMention(input: EditorInput, bot: NamedEntity, start: number, end: number) {
  const tail = input.text.slice(end);
  const insertion = "@" + bot.name + (!tail || !/^[\s，。！？、：；,.!?:;]/u.test(tail) ? " " : "");
  const botMentions = shiftMentions(input.botMentions, start, end, insertion.length);
  return {
    caret: start + insertion.length,
    text: input.text.slice(0, start) + insertion + tail,
    botMentions: [...botMentions, { start, id: bot.id, name: bot.name }],
  };
}

export function draftSession(draft: Session): Session {
  return draft.kind === "group" ? { ...draft, replyMode: defaultGroupMode } : draft;
}

export function routeInput(session: Session, members: Participant[], state: WorkspaceSnapshot, input: EditorInput) {
  const { text, selected, botMentions, extensions, slashMember } = input;
  // Channel rooms use the individual-Bot picker even when the external room is a group.
  const isGroup = session.kind === "group" && !session.channelBotId;
  const isBotDirect = session.kind === "direct" && !session.channelBotId;
  const { owner, candidates, groupMembers } = mentionAudience(session, state);
  const slashTarget = isGroup
    ? members.find(bot => bot.id === (slashMember || (selected.length === 1 && selected[0])))
    : members[0];
  const match = slashToken(text);
  const prose = match || session.channelBotId ? text : addressableText(text);
  const groupDispatch = isGroup && !match && session.replyMode?.proactiveDelegation;
  const eligible = isGroup ? groupMembers : candidates;
  const managerRouting = !match && (groupDispatch || isBotDirect && owner?.proactiveDelegation) &&
    eligible.some(bot => (isGroup || bot.id === owner?.id) &&
      localManagerProvider(state.accounts.find(account => account.id === bot.accountId)));
  const directory = managerRouting ? [...state.bots.filter(bot => !bot.archived), ...(session.peerMembers || [])] : candidates;
  const limits = match || session.channelBotId ? undefined : delegationLimits(prose, directory, managerRouting ? groupMembers : undefined);
  const excluded = new Set(limits?.excluded);
  const initial = managerRouting && managerInitialRoute(prose, {
    owner: isBotDirect ? owner?.id : undefined, mode: isGroup ? session.replyMode : undefined,
    directory, roster: groupMembers, excluded: limits?.excluded || [], selected: isGroup ? selected : [],
    bindings: selected, picked: botMentions,
  });
  const groupAutomation = !!(isGroup && !match && (session.replyMode?.proactiveDelegation || session.replyMode?.autoRelay));
  const tokens = initial ? initial.tokens : match ? [] : resolveMentions(
    prose, session.channelBotId && owner ? [...candidates, owner] : candidates, selected,
    { allowEveryone: isGroup, allowGlued: groupAutomation, everyoneMembers: groupMembers, picked: botMentions },
  );
  const addressed = initial ? initial.addressed : [...new Set([...(isGroup ? selected : []), ...tokens.flatMap(token => token.ids)])].filter(id => !excluded.has(id));
  const unresolvedMentions = tokens.filter(token => token.ambiguous);
  const dispatchChat = session.kind === "agent" || isBotDirect;
  const dispatchCandidates = groupDispatch ? members : dispatchChat ? state.bots.filter(bot => !bot.archived && bot.id !== owner?.id) : [];
  const author = members[0];
  // A name in the brief after a colon cannot disambiguate the dispatch target.
  const briefStart = text.search(/[:：]/u);
  const commandBindings = briefStart < 0 ? addressed : tokens
    .filter(token => token.start < briefStart).flatMap(token => token.ids).filter(id => !excluded.has(id));
  const fallback = session.replyMode?.kind === "bot" ? session.replyMode.botId : undefined;
  const staged = !initial && groupDispatch ? stagedReview(text, members, addressed, fallback) : undefined;
  const groupOrder = !initial && groupDispatch && !staged ? groupDispatchIntent(text, members, commandBindings, fallback) : undefined;
  const dispatch: DispatchIntent | null = staged ? (staged.reviewer
    ? {mode:"review",targetIds:[staged.reviewer]} : {mode:null,targetIds:[],error:staged.error})
    : groupOrder ? groupOrder.intent : !initial && dispatchChat && !match
    ? botDispatchIntent(text, dispatchCandidates, commandBindings, author?.name)
    : null;
  const dispatching = Boolean(dispatch?.targetIds.length || dispatch?.chooseTargets);
  const provider = state.accounts.find(account => account.id === author?.accountId)?.provider || session.provider;
  const canOfferDispatch = dispatchChat && ["codex", "claude", "antigravity"].includes(provider || "");
  const mentionsSelf = session.channelBotId && addressed.includes(session.channelBotId);
  const available = new Set(candidates.map(bot => bot.id));
  const unavailableMention = addressed.some(id => !available.has(id)) || (initial ? initial.unknown : groupAutomation && unknownLeadingMention(prose,tokens));
  const coordinator = staged?.coordinator || groupOrder?.coordinator;
  const recipients = initial ? initial.recipients : coordinator ? [coordinator] : !isBotDirect && !dispatching && (isGroup || addressed.length)
    ? addressed.filter(id => available.has(id))
    : members.slice(0, 1).map(bot => bot.id);
  const extensionRecipients = isGroup ? recipients : members.slice(0, 1).map(bot => bot.id);
  const conflictingExtensions = !isGroup && !isBotDirect && !dispatching && addressed.length > 0 &&
    extensionRecipients.some(id => extensions[id]?.length);
  const hasCommand = recipients.length > 0 && recipients.every(id => extensions[id]?.length);
  return {
    managerRouting: !!initial, limits, soloConflict: !!initial && !!limits?.solo && recipients.length > 1,
    isGroup, groupDispatch, isBotDirect, owner, candidates, groupMembers, slashTarget, match, tokens, addressed,
    unresolvedMentions, ambiguous: unresolvedMentions.length > 0, dispatch, dispatching, dispatchCandidates,
    canOfferDispatch, mentionsSelf, unavailableMention, recipients, extensionRecipients, conflictingExtensions,
    hasCommand, staged, mentionedBotIds: dispatching && !staged ? commandBindings : addressed,
  };
}
export type InputRoute = ReturnType<typeof routeInput>;

export function withoutRecipient(input: EditorInput, route: InputRoute, id: string) {
  const extensions = { ...input.extensions };
  if (!route.isBotDirect && !route.dispatching) delete extensions[id];
  const matches = route.tokens.filter(token => token.ids.includes(id));
  let { text, botMentions, selected } = input;
  for (const { start, end } of matches.toReversed()) {
    text = text.slice(0, start) + text.slice(end);
    botMentions = shiftMentions(botMentions, start, end, 0);
  }
  if (route.isGroup) {
    const others = new Set([...selected, ...matches.flatMap(token => token.ids)]);
    others.delete(id);
    selected = [...others];
  }
  return { text, botMentions, selected, extensions };
}
