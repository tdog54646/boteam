import type { Annotation, ChatDraft, Extension, Message, RunSettings, Session } from "./model.ts";
import { validAnnotation } from "../shared/chat-annotations.mts";
import { draftRequestJSON } from "../shared/draft-request.mts";
import { draftStorage } from "./draftStorage.ts";

import type { Mention } from "./mentions.ts";

import { isCount, isRecord } from "../shared/guards.mts";

export interface DraftSettings {
  settingsByBot: Record<string, RunSettings>;
  pausedGoals: Record<string, string>;
}
export interface ComposerDraft extends DraftSettings {
  text: string;
  selected: string[];
  botMentions?: Mention[];
  extensions: Record<string, Extension[]>;
  slashMember?: string;
  annotations?: Annotation[];
  alternates?: ComposerDraft[];
  attachmentIds?: string[];
  hasAttachments?: boolean;
  draftDigest?: string;
}
type StoredDraft = ComposerDraft | null | undefined;
type DraftScope = string | null | undefined;
type Listener<T> = (value: T) => void;
type Subscribers<T> = Map<string, Set<Listener<T>>>;

export const composerDraftStorageKey = "boteam:composer-inputs";
const storage = draftStorage(composerDraftStorageKey);

const maxStoredDrafts = 200;
export const maxDraftTextLength = 200_000;

function isNonEmptyObject(value: unknown): value is Record<string, unknown> {
  return isRecord(value) && Object.keys(value).length > 0;
}

function draftSettings(raw: unknown): DraftSettings["settingsByBot"] {
  if (!isNonEmptyObject(raw)) return {};
  return Object.fromEntries(Object.entries(raw).flatMap(([id, patch]) => {
    if (!isNonEmptyObject(patch)) return [];
    const values = Object.entries(patch).filter(([key, value]) => key === "planMode" ? typeof value === "boolean" :
      ["model", "effort", "permission"].includes(key) && (typeof value === "string" || value === null));
    return values.length ? [[id, Object.fromEntries(values)]] : [];
  }));
}

function sanitizeEntry(raw: unknown, includeAlternates = true): ComposerDraft | null {
  if (!isRecord(raw)) return null;
  const text = typeof raw.text === "string" ? raw.text.slice(0, maxDraftTextLength) : "";
  const selected = Array.isArray(raw.selected)
    ? raw.selected.filter((id: unknown): id is string => typeof id === "string" && id.length > 0).slice(0, 64)
    : [];
  const botMentions = Array.isArray(raw.botMentions) ? raw.botMentions.filter((item: unknown): item is Mention =>
    isRecord(item) && typeof item.id === "string" && typeof item.name === "string" && item.name.length > 0 &&
    isCount(item.start) && text.startsWith("@" + item.name, item.start)
  ).map(({ id, name, start }) => ({ id, name, start })) : [];
  const extensions =
    isRecord(raw.extensions)
      ? Object.fromEntries(
          Object.entries(raw.extensions)
            .filter((entry): entry is [string, unknown[]] => Array.isArray(entry[1]) && entry[1].length > 0)
            .map(([botId, list]): [string, Extension[]] => [
              botId,
              list.filter((item): item is Extension => isNonEmptyObject(item) && typeof item.id === "string" && typeof item.label === "string").slice(0, 32),
            ])
            .filter(([, list]) => list.length > 0),
        )
      : {};
  const slashMember = typeof raw.slashMember === "string" && raw.slashMember ? raw.slashMember : undefined;
  const annotations = Array.isArray(raw.annotations) ? raw.annotations.filter(validAnnotation) : [];
  const settingsByBot = draftSettings(raw.settingsByBot);
  const pausedGoals = isNonEmptyObject(raw.pausedGoals)
    ? Object.fromEntries(Object.entries(raw.pausedGoals).filter((entry): entry is [string, string] => typeof entry[1] === "string" && !!entry[1].trim()))
    : {};
  const attachmentIds = Array.isArray(raw.attachmentIds) ? raw.attachmentIds.filter((id: unknown): id is string => typeof id === "string" && id.length > 0) : [];
  const hasAttachments = Boolean(raw.hasAttachments || attachmentIds.length);
  const alternates = includeAlternates && Array.isArray(raw.alternates)
    ? raw.alternates.map((entry: unknown) => sanitizeEntry(entry, false)).filter(entry => entry != null) : [];

  if (
    !text &&
    !selected.length &&
    !isNonEmptyObject(extensions) &&
    !annotations.length &&
    !alternates.length &&
    !isNonEmptyObject(settingsByBot) &&
    !isNonEmptyObject(pausedGoals) &&
    !hasAttachments
  ) {
    return null;
  }
  return {
    text,
    selected,
    ...(botMentions.length && { botMentions }),
    extensions,
    ...(slashMember && { slashMember }),
    ...(annotations.length && { annotations }),
    ...(alternates.length && { alternates }),
    settingsByBot,
    pausedGoals,
    ...(hasAttachments && { hasAttachments: true }),
    ...(attachmentIds.length && { attachmentIds }),
    ...(typeof raw.draftDigest === "string" && /^[a-f0-9]{64}$/.test(raw.draftDigest) && { draftDigest: raw.draftDigest }),
  };
}

function loadFromStorage() {
  const map = new Map<string, ComposerDraft>();
  try {
    for (const [scope, entry] of storage.all()) {
      if (!scope) continue;
      const clean = sanitizeEntry(entry);
      if (clean) map.set(scope, clean);
    }
  } catch { /* Keep editing in memory when local storage is unavailable. */ }
  return map;
}

const cache = loadFromStorage();
const unsaved = new Set<string>();
const subscribers: Subscribers<StoredDraft> = new Map();
const annotationSubscribers: Subscribers<Annotation[]> = new Map();
const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

function store(scope: string, entry: StoredDraft, persist = true) {
  const previous = cache.get(scope);
  cache.delete(scope);
  if (entry) cache.set(scope, entry);
  unsaved.add(scope);
  if (persist) {
    try {
      storage.write(scope, entry);
      unsaved.delete(scope);
    } catch { /* Do not let another window's storage event erase a local edit. */ }
  }
  notifyDraft(scope, previous, entry);
  return !unsaved.has(scope);
}

// Local writes and storage events publish the same immutable cache snapshot.
// A late IPC callback may belong to a previous mount of the same editor.
function notifyDraft(scope: string, previous: StoredDraft, entry: StoredDraft) {
  for (const listener of subscribers.get(scope) || []) listener(entry);
  const before = previous?.annotations, after = entry?.annotations;
  const listeners = annotationSubscribers.get(scope);
  if (!listeners?.size || JSON.stringify(before || []) === JSON.stringify(after || [])) return;
  for (const listener of listeners) listener(after || []);
}

function allAnnotations(entry: StoredDraft) {
  return [entry, ...(entry?.alternates || [])].flatMap(item => item?.annotations || []);
}

function dropUnusedDraft(scope: string) {
  const entry = cache.get(scope);
  // A storage event for an edit in another window may still be queued.
  const current = readStored(scope);
  if (!same(entry, current)) return syncScope(scope, current);
  const annotations = allAnnotations(entry);
  if (!store(scope, null)) return;
  if (!annotations.some(item => item.imageId) || !globalThis.window?.boteam) return;
  const source = scope.startsWith("panel-side/") ? scope.slice("panel-side/".length, scope.lastIndexOf("/")) : scope;
  const retained = new Set([...cache.values()].flatMap(allAnnotations).map(item => item.imageId));
  for (const id of new Set(annotations.map(item => item.imageId).filter((id): id is string => id != null && id !== ""))) {
    if (!retained.has(id)) void window.boteam.invoke("discardAnnotationImage", { scope: source, id }).catch(() => {});
  }
}

function enforceLimit() {
  while (cache.size > maxStoredDrafts) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    dropUnusedDraft(oldest);
  }
}

function readStored(scope: string) {
  if (!unsaved.has(scope)) {
    try { return sanitizeEntry(storage.get(scope)) || undefined; } catch {}
  }
  return cache.get(scope);
}

function syncScope(scope: string, next = readStored(scope)) {
  const previous = cache.get(scope);
  if (unsaved.has(scope) || same(previous, next)) return;
  cache.delete(scope);
  if (next) cache.set(scope, next);
  notifyDraft(scope, previous, next);
}

if (typeof window !== "undefined") {
  window.addEventListener("storage", (event) => {
    if (event.storageArea !== localStorage || !storage.matches(event.key)) return;
    const scope = storage.scopeFor(event.key);
    if (scope) return syncScope(scope);
    const all = loadFromStorage();
    for (const key of new Set([...cache.keys(), ...all.keys()])) syncScope(key, all.get(key));
  });
}

export function composerScope(chat: Session | null | undefined, draft: ChatDraft): string;
export function composerScope(chat: Session, draft: ChatDraft | null | undefined): string;
export function composerScope(chat: Session | null | undefined, draft: ChatDraft | null | undefined): string | null;
export function composerScope(chat: Session | null | undefined, draft: ChatDraft | null | undefined) {
  if (chat) return chat.id;
  if (draft) return draft.legacyHome ? "home:" + draft.members[0] : "draft:" + draft.id;
  return null;
}

export function getComposerDraft(scope: DraftScope) {
  if (!scope) return;
  if (!cache.has(scope)) {
    const entry = readStored(scope);
    if (entry) cache.set(scope, entry);
  }
  return cache.get(scope);
}

// An IPC reply or startup snapshot can beat another window's storage event.
export function latestDraft(scope: string) {
  syncScope(scope);
  return cache.get(scope);
}

export function hasComposerDraft(scope: DraftScope) {
  return Boolean(getComposerDraft(scope));
}

export function savedDraftScopes() {
  return [...cache.keys()].filter(scope => scope.startsWith("draft:"));
}

function activeInput(entry: Partial<ComposerDraft> | null | undefined | false) {
  return sanitizeEntry(entry && { ...entry, draftDigest: undefined }, false);
}

// Bind the main process's idempotency digest to exactly the local input that
// produced that request. A late hash must never certify a newer edit.
export async function recordComposerSubmission(scope: string, submitted: Partial<ComposerDraft>, request: object) {
  const bytes = new TextEncoder().encode(draftRequestJSON(request));
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const current = latestDraft(scope);
  if (!current || !same(activeInput(current), activeInput(submitted))) return;
  const draftDigest = Array.from(hash, b => b.toString(16).padStart(2, "0")).join("");
  store(scope, { ...current, draftDigest });
}

function mergeDrafts(primary: StoredDraft, incoming: StoredDraft) {
  if (!primary || !incoming) return primary || incoming;
  const alternates = [...(primary.alternates || [])];
  const active = sanitizeEntry(primary, false);
  for (const entry of [sanitizeEntry(incoming, false), ...(incoming.alternates || [])]) {
    if (entry && !same(active, entry) && !alternates.some(item => same(item, entry))) alternates.push(entry);
  }
  return sanitizeEntry({ ...primary, alternates });
}

export function setComposerDraft(scope: DraftScope, value: Partial<ComposerDraft> | null) {
  // Loading a damaged stored value is best effort. Never truncate live edits.
  if (!scope || (value?.text && value.text.length > maxDraftTextLength)) return false;
  const previous = cache.get(scope);
  let clean = sanitizeEntry(value && { alternates: previous?.alternates, ...value, draftDigest: undefined });
  if (clean && previous?.draftDigest && same(activeInput(previous), activeInput(clean))) clean.draftDigest = previous.draftDigest;
  if (same(previous, clean) && !unsaved.has(scope)) return true;
  const remote = readStored(scope);
  if (remote && !same(previous, remote)) clean = mergeDrafts(clean, remote) ?? null;
  store(scope, clean);
  enforceLimit();
  return true;
}

// List, drop and picker replies can race an edit in another window. Only
// publish against the list the operation started with, retaining newer text.
export function updateComposerAttachments(scope: string, expected: string[], attachmentIds: string[]) {
  const current = latestDraft(scope);
  if (!same(current?.attachmentIds || [], expected)) return false;
  setComposerDraft(scope, { ...current, attachmentIds, hasAttachments: attachmentIds.length > 0 });
  return true;
}

// A panel command consumes its own text, never a replacement typed while a
// native lookup or navigation was pending. Settings and files are independent.
export function finishComposerCommand(scope: string, submitted: Pick<ComposerDraft, "text" | "selected" | "slashMember">) {
  const current = latestDraft(scope);
  if (current && current.text === submitted.text && current.slashMember === submitted.slashMember &&
      same(current.selected, submitted.selected)) {
    setComposerDraft(scope, { ...current, text: "" });
  }
  return getComposerDraft(scope);
}

// Keep different recipients and annotations separate. Files belong to the chat
// and remain visible whichever text draft is active.
export function switchComposerDraft(scope: string) {
  const current = latestDraft(scope);
  if (!current?.alternates?.length) return current;
  const [next, ...others] = current.alternates;
  const active = sanitizeEntry({ ...current, hasAttachments: false, attachmentIds: [] }, false);
  if (active) others.push(active);
  setComposerDraft(scope, { ...next, alternates: others, hasAttachments: current.hasAttachments, attachmentIds: current.attachmentIds });
  return getComposerDraft(scope);
}

// A suggestion is an explicit edit from the Bot panel, including when Home is already open.
export function appendComposerDraft(scope: string, ask: string) {
  const current = latestDraft(scope);
  const text = current?.text ? current.text + "\n" + ask : ask;
  if (!setComposerDraft(scope, { ...current, text })) throw new Error("追加后超出消息长度限制，已保留原草稿。");
}

// Keep the selected excerpt with the draft even when its composer is not mounted.
export function addComposerAnnotation(scope: string, annotation: Annotation) {
  if (!scope || !validAnnotation(annotation)) throw new Error("注释无效，请重新选择文本。");
  const current = latestDraft(scope);
  const annotations = [...(current?.annotations || [])];
  const index = annotations.findIndex(item => item.id === annotation.id);
  if (index < 0) annotations.push(annotation);
  else annotations[index] = annotation;
  setComposerDraft(scope, { ...current, annotations });
}

// Only discard images that are no longer referenced after reconciling any
// concurrent edits, including an alternate draft received from another window.
export function removeComposerAnnotations(scope: string, items: Annotation[]) {
  const current = latestDraft(scope);
  if (!current?.annotations) return [];
  const removed = new Map(items.map(item => [item.id, item]));
  const annotations = current.annotations.filter(item => !same(removed.get(item.id), item));
  if (annotations.length === current.annotations.length) return [];
  setComposerDraft(scope, { ...current, annotations });
  const retained = new Set(allAnnotations(getComposerDraft(scope)).map(item => item.imageId));
  const images = new Set(items.map(item => item.imageId).filter(id => id != null));
  return [...images].filter(id => !retained.has(id));
}

export function deleteComposerDraft(scope: DraftScope) {
  if (scope) store(scope, null);
}

// A first send can finish after the draft was reopened and edited. Acknowledge
// only what was submitted, moving unsent input to the newly created chat.
// Starting a goal submits no composer text or annotations.
export function finishComposerDraft(scope: string, chatId: string, sent: Partial<ComposerDraft>) {
  return acknowledgeDraft(scope, chatId, latestDraft(scope), sent);
}

function acknowledgeDraft(scope: string, chatId: string, current: StoredDraft, sent: Partial<ComposerDraft> | null | false | undefined) {
  if (!current) return latestDraft(chatId);
  const snapshot = activeInput(sent);
  const alternates = (current.alternates || []).filter(entry => !snapshot || !same(activeInput(entry), snapshot));
  const switched = alternates.length !== (current.alternates?.length || 0) && !same(activeInput(current), snapshot);
  let remaining: Partial<ComposerDraft> = { ...current, alternates, draftDigest: undefined };
  if (snapshot && !switched) {
    const submitted = new Map(snapshot.annotations?.map(item => [item.id, item]));
    const annotations = (current.annotations || []).filter(item => !same(submitted.get(item.id), item));
    const attachmentIds = current.attachmentIds?.filter(id => !snapshot.attachmentIds?.includes(id));
    const retainInput = (["text", "selected", "botMentions", "extensions", "slashMember"] as const).some(key =>
      !same(current[key], snapshot[key]));
    remaining = {
      ...(retainInput && current), alternates, annotations, attachmentIds, draftDigest: undefined,
      hasAttachments: !current.attachmentIds && current.hasAttachments && !snapshot.hasAttachments,
      ...pendingDraftSettings(current, snapshot),
    };
  }
  if (scope === chatId) setComposerDraft(chatId, remaining);
  else {
    // Store the successor before removing its source. A reload during the
    // move can safely deduplicate it. A failed write leaves the source intact.
    const clean = sanitizeEntry(remaining);
    const previous = latestDraft(chatId);
    const next = mergeDrafts(previous, clean);
    const changed = !same(previous, next);
    const durable = !clean || (!changed && !unsaved.has(chatId)) || store(chatId, next);
    store(scope, null, durable);
  }
  return getComposerDraft(chatId);
}

function pendingDraftSettings(current: ComposerDraft, confirmed: DraftSettings) {
  const settingsByBot: DraftSettings["settingsByBot"] = {};
  for (const [id, settings] of Object.entries(current.settingsByBot || {})) {
    const saved = confirmed.settingsByBot?.[id] || {};
    const pending = Object.fromEntries(Object.entries({...settings}).filter(([key, value]) => saved[key as keyof RunSettings] !== value));
    if (Object.keys(pending).length) settingsByBot[id] = pending;
  }
  const pausedGoals = Object.fromEntries(Object.entries(current.pausedGoals || {}).filter(([id, goal]) => confirmed.pausedGoals?.[id] !== goal));
  return { settingsByBot, pausedGoals };
}

// Applying preferences can involve several IPC calls. Preserve edits made
// meanwhile and keep any fields the backend has yet to accept.
export function confirmDraftSettings(scope: string, confirmed: DraftSettings) {
  const current = latestDraft(scope);
  if (!current) return;
  setComposerDraft(scope, { ...current, ...pendingDraftSettings(current, confirmed) });
  return getComposerDraft(scope);
}

// A reload may replace the IPC acknowledgement. Keep any different text or
// annotations for review in the saved chat, without sending them automatically.
export function recoverComposerDraft(scope: string, first: Pick<Message, "chatId"> & Partial<Message> & {hasAttachments?: boolean}) {
  const current = latestDraft(scope);
  if (!current || !first) return;
  // Legacy plain messages had no digest. Display text cannot prove which
  // screenshot, attachment, skill, goal or permission was submitted.
  const legacy = !first.draftDigest && !current.draftDigest && !current.annotations && !current.hasAttachments &&
    !first.hasAttachments && !first.attachments?.length && !current.botMentions && !current.slashMember && !isNonEmptyObject(current.extensions) &&
    !isNonEmptyObject(current.settingsByBot) && !isNonEmptyObject(current.pausedGoals) &&
    current.text.trim() === first.text && (!current.selected.length || same(current.selected, first.recipients));
  const sent = first.draftDigest
    ? [current, ...(current.alternates || [])].find(item => item.draftDigest === first.draftDigest)
    : legacy && current;
  acknowledgeDraft(scope, first.chatId, current, sent);
}

export function pruneComposerDrafts(validChatIds: Set<string>, validDraftKeys: Set<string>) {
  for (const scope of [...cache.keys()]) {
    if (scope.startsWith("home:")) continue;
    if (scope.startsWith("draft:")) {
      if (!validDraftKeys.has(scope) && !validChatIds.has(scope.slice(6))) dropUnusedDraft(scope);
      continue;
    }
    const parentId = scope.startsWith("panel-side/") ? scope.slice("panel-side/".length,scope.lastIndexOf("/")) : scope;
    if (!validChatIds.has(parentId)) dropUnusedDraft(scope);
  }
}

export function subscribeComposerAnnotations(scope: DraftScope, listener: Listener<Annotation[]>) {
  return subscribe(annotationSubscribers, scope, listener);
}

export function subscribeComposerDraft(scope: DraftScope, listener: Listener<StoredDraft>) {
  return subscribe(subscribers, scope, listener);
}

function subscribe<T>(collection: Subscribers<T>, scope: DraftScope, listener: Listener<T>) {
  if (!scope || typeof listener !== "function") return () => {};
  let set = collection.get(scope);
  if (!set) {
    set = new Set();
    collection.set(scope, set);
  }
  set.add(listener);
  return () => {
    const current = collection.get(scope);
    if (!current) return;
    current.delete(listener);
    if (!current.size) collection.delete(scope);
  };
}
