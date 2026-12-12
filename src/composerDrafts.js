import { annotationMessage, validAnnotation } from "../shared/chat-annotations.mjs";

export const composerDraftStorageKey = "boteam:composer-inputs";

const maxStoredDrafts = 200;
const maxDraftTextLength = 200_000;

function isNonEmptyObject(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length > 0);
}

function sanitizeEntry(raw, includeAlternates = true) {
  if (!raw || typeof raw !== "object") return null;
  const text = typeof raw.text === "string" ? raw.text.slice(0, maxDraftTextLength) : "";
  const selected = Array.isArray(raw.selected)
    ? raw.selected.filter((id) => typeof id === "string" && id.length > 0).slice(0, 64)
    : [];
  const botMentions = Array.isArray(raw.botMentions) ? raw.botMentions.filter(item =>
    item && typeof item.id === "string" && typeof item.name === "string" && item.name.length &&
    Number.isSafeInteger(item.start) && item.start >= 0 && text.startsWith("@" + item.name, item.start)
  ).map(({ id, name, start }) => ({ id, name, start })) : [];
  const extensions =
    raw.extensions && typeof raw.extensions === "object" && !Array.isArray(raw.extensions)
      ? Object.fromEntries(
          Object.entries(raw.extensions)
            .filter(([, list]) => Array.isArray(list) && list.length > 0)
            .map(([botId, list]) => [
              botId,
              list.filter((item) => item && typeof item.id === "string" && typeof item.label === "string").slice(0, 32),
            ])
            .filter(([, list]) => list.length > 0),
        )
      : {};
  const slashMember = typeof raw.slashMember === "string" && raw.slashMember ? raw.slashMember : undefined;
  const annotations = Array.isArray(raw.annotations) ? raw.annotations.filter(validAnnotation) : [];
  const settingsByBot =
    raw.settingsByBot && typeof raw.settingsByBot === "object" && !Array.isArray(raw.settingsByBot)
      ? raw.settingsByBot
      : {};
  const pausedGoals =
    raw.pausedGoals && typeof raw.pausedGoals === "object" && !Array.isArray(raw.pausedGoals)
      ? raw.pausedGoals
      : {};
  const hasAttachments = Boolean(raw.hasAttachments);
  const alternates = includeAlternates && Array.isArray(raw.alternates)
    ? raw.alternates.map(entry => sanitizeEntry(entry, false)).filter(Boolean) : [];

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
  };
}

function loadFromStorage(fallback) {
  const map = new Map();
  try {
    const raw = localStorage.getItem(composerDraftStorageKey);
    if (!raw) return map;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return map;
    for (const [scope, entry] of Object.entries(parsed)) {
      if (typeof scope !== "string" || !scope) continue;
      const clean = sanitizeEntry(entry);
      if (clean) map.set(scope, clean);
    }
  } catch { return fallback || map; }
  return map;
}

let cache = loadFromStorage();
let persisted = true;
const subscribers = new Map();
const annotationSubscribers = new Map();

function notifyAnnotations(scope, before, after) {
  const listeners = annotationSubscribers.get(scope);
  if (!listeners?.size || JSON.stringify(before || []) === JSON.stringify(after || [])) return;
  for (const listener of listeners) listener(after || []);
}

function allAnnotations(entry) {
  return [entry, ...(entry?.alternates || [])].flatMap(item => item?.annotations || []);
}

function dropUnusedDraft(scope) {
  const entry = cache.get(scope);
  const annotations = allAnnotations(entry);
  cache.delete(scope);
  notifyAnnotations(scope, entry?.annotations, []);
  if (!annotations.some(item => item.imageId) || !globalThis.window?.boteam) return;
  const source = scope.startsWith("panel-side/") ? scope.slice("panel-side/".length, scope.lastIndexOf("/")) : scope;
  const retained = new Set([...cache.values()].flatMap(allAnnotations).map(item => item.imageId));
  for (const id of new Set(annotations.map(item => item.imageId).filter(Boolean))) {
    if (!retained.has(id)) void window.boteam.invoke("discardAnnotationImage", { scope: source, id }).catch(() => {});
  }
}

function persistToStorage() {
  while (cache.size > maxStoredDrafts) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    dropUnusedDraft(oldest);
  }
  try {
    if (!cache.size) localStorage.removeItem(composerDraftStorageKey);
    else localStorage.setItem(composerDraftStorageKey, JSON.stringify(Object.fromEntries(cache)));
    persisted = true;
  } catch { persisted = false; }
}

function syncFromStorage() {
  const previous = cache;
  cache = loadFromStorage(previous);
  for (const scope of annotationSubscribers.keys()) {
    notifyAnnotations(scope, previous.get(scope)?.annotations, cache.get(scope)?.annotations);
  }
  for (const [scope, listeners] of subscribers.entries()) {
    const beforeJson = JSON.stringify(previous.get(scope) || null);
    const afterValue = cache.get(scope) || null;
    if (beforeJson !== JSON.stringify(afterValue)) {
      for (const fn of listeners) fn(afterValue);
    }
  }
}

if (typeof window !== "undefined") {
  window.addEventListener("storage", (event) => {
    if (event.storageArea !== localStorage) return;
    if (event.key !== null && event.key !== composerDraftStorageKey) return;
    syncFromStorage();
  });
}

export function composerScope(chat, draft) {
  if (chat) return chat.id;
  if (draft) return draft.legacyHome ? "home:" + draft.members[0] : "draft:" + draft.id;
  return null;
}

export function getComposerDraft(scope) {
  return scope ? cache.get(scope) : undefined;
}

// An IPC reply or startup snapshot can beat another window's storage event.
function latestDraft(scope) {
  if (persisted) syncFromStorage();
  return getComposerDraft(scope);
}

export function hasComposerDraft(scope) {
  return Boolean(scope && cache.has(scope));
}

export function setComposerDraft(scope, value) {
  if (!scope) return;
  const previous = cache.get(scope);
  const clean = sanitizeEntry(value && { alternates: previous?.alternates, ...value });
  const prevJson = JSON.stringify(previous || null);
  const nextJson = JSON.stringify(clean);
  if (prevJson === nextJson) return;
  cache.delete(scope);
  if (clean) cache.set(scope, clean);
  persistToStorage();
  notifyAnnotations(scope, previous?.annotations, clean?.annotations);
}

// Keep different recipients and annotations separate. Files belong to the chat
// and remain visible whichever text draft is active.
export function switchComposerDraft(scope) {
  const current = latestDraft(scope);
  if (!current?.alternates?.length) return current;
  const [next, ...others] = current.alternates;
  const active = sanitizeEntry({ ...current, hasAttachments: false }, false);
  if (active) others.push(active);
  setComposerDraft(scope, { ...next, alternates: others, hasAttachments: current.hasAttachments });
  return getComposerDraft(scope);
}

// A suggestion is an explicit edit from the Bot panel, including when Home is already open.
export function appendComposerDraft(scope, ask) {
  const current = getComposerDraft(scope);
  const text = current?.text ? current.text + "\n" + ask : ask;
  setComposerDraft(scope, { ...current, text });
  for (const listener of subscribers.get(scope) || []) listener(getComposerDraft(scope));
}

// Keep the selected excerpt with the draft even when its composer is not mounted.
export function addComposerAnnotation(scope, annotation) {
  if (!scope || !validAnnotation(annotation)) throw new Error("注释无效，请重新选择文本。");
  const current = getComposerDraft(scope);
  const annotations = [...(current?.annotations || [])];
  const index = annotations.findIndex(item => item.id === annotation.id);
  if (index < 0) annotations.push(annotation);
  else annotations[index] = annotation;
  setComposerDraft(scope, { ...current, annotations });
  for (const listener of subscribers.get(scope) || []) listener(getComposerDraft(scope));
}

export function deleteComposerDraft(scope) {
  if (!scope || !cache.has(scope)) return;
  const previous = cache.get(scope);
  cache.delete(scope);
  persistToStorage();
  notifyAnnotations(scope, previous?.annotations, null);
}

// A first send can finish after the draft was reopened and edited. Acknowledge
// only what was submitted, moving unsent input to the newly created chat.
// Starting a goal submits no composer text or annotations.
export function finishComposerDraft(scope, chatId, sent) {
  return acknowledgeDraft(scope, chatId, latestDraft(scope), sent);
}

function acknowledgeDraft(scope, chatId, current, sent) {
  if (!current) return getComposerDraft(chatId);
  const snapshot = sanitizeEntry(sent);
  const submitted = new Map(snapshot?.annotations?.map(item => [item.id, JSON.stringify(item)]));
  const annotations = (current.annotations || []).filter(item => submitted.get(item.id) !== JSON.stringify(item));
  const retainInput = !snapshot || current.text !== snapshot.text ||
    ["selected", "botMentions", "extensions", "slashMember", "settingsByBot", "pausedGoals"].some(key =>
      JSON.stringify(current[key]) !== JSON.stringify(snapshot[key]));
  const remaining = retainInput
    ? { ...current, annotations, settingsByBot: {}, pausedGoals: {}, hasAttachments: false }
    : { annotations };
  if (scope === chatId) setComposerDraft(chatId, remaining);
  else {
    // Persist the move in one localStorage write so a reload can't lose input.
    const clean = sanitizeEntry(remaining);
    const previous = getComposerDraft(chatId);
    cache.delete(scope);
    if (clean && !previous) cache.set(chatId, clean);
    else if (clean) {
      const alternates = previous.alternates || [];
      const serialized = JSON.stringify(clean);
      const known = [sanitizeEntry(previous, false), ...alternates].some(item => JSON.stringify(item) === serialized);
      if (!known) cache.set(chatId, { ...previous, alternates: [...alternates, clean] });
    }
    persistToStorage();
    notifyAnnotations(scope, current.annotations, null);
    const next = getComposerDraft(chatId);
    notifyAnnotations(chatId, previous?.annotations, next?.annotations);
    if (next !== previous) for (const listener of subscribers.get(chatId) || []) listener(next);
  }
  return getComposerDraft(chatId);
}

// A reload may replace the IPC acknowledgement. Keep any different text or
// annotations for review in the saved chat, without sending them automatically.
export function recoverComposerDraft(scope, first) {
  const current = latestDraft(scope);
  if (!current || !first) return;
  const picked = new Set([...current.selected, ...(current.botMentions || []).map(item => item.id)]);
  if (current.slashMember) picked.add(current.slashMember);
  const matches = annotationMessage(current.text, current.annotations || []) === first.text &&
    (!picked.size || (picked.size === first.recipients?.length && first.recipients.every(id => picked.has(id))));
  acknowledgeDraft(scope, first.chatId, current, matches ? current : undefined);
}

export function pruneComposerDrafts(validChatIds, validDraftKeys) {
  let changed = false;
  for (const scope of [...cache.keys()]) {
    if (scope.startsWith("home:")) continue;
    if (scope.startsWith("draft:")) {
      if (!validDraftKeys.has(scope)) {
        dropUnusedDraft(scope);
        changed = true;
      }
      continue;
    }
    const parentId = scope.startsWith("panel-side/") ? scope.slice("panel-side/".length,scope.lastIndexOf("/")) : scope;
    if (!validChatIds.has(parentId)) {
      dropUnusedDraft(scope);
      changed = true;
    }
  }
  if (changed) persistToStorage();
}

export function subscribeComposerAnnotations(scope, listener) {
  return subscribe(annotationSubscribers, scope, listener);
}

export function subscribeComposerDraft(scope, listener) {
  return subscribe(subscribers, scope, listener);
}

function subscribe(collection, scope, listener) {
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
