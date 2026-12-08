import { validAnnotation } from "../shared/chat-annotations.mjs";

export const composerDraftStorageKey = "boteam:composer-inputs";

const maxStoredDrafts = 200;
const maxDraftTextLength = 200_000;

function isNonEmptyObject(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length > 0);
}

function sanitizeEntry(raw) {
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

  if (
    !text &&
    !selected.length &&
    !isNonEmptyObject(extensions) &&
    !annotations.length &&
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
    settingsByBot,
    pausedGoals,
    ...(hasAttachments && { hasAttachments: true }),
  };
}

function loadFromStorage() {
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
  } catch {}
  return map;
}

let cache = loadFromStorage();
const subscribers = new Map();
const annotationSubscribers = new Map();

function notifyAnnotations(scope, before, after) {
  const listeners = annotationSubscribers.get(scope);
  if (!listeners?.size || JSON.stringify(before || []) === JSON.stringify(after || [])) return;
  for (const listener of listeners) listener(after || []);
}

function dropUnusedDraft(scope) {
  const annotations = cache.get(scope)?.annotations;
  cache.delete(scope);
  notifyAnnotations(scope, annotations, []);
  if (!annotations?.some(item => item.imageId) || !globalThis.window?.boteam) return;
  const source = scope.startsWith("panel-side/") ? scope.slice("panel-side/".length, scope.lastIndexOf("/")) : scope;
  const retained = new Set([...cache.values()].flatMap(entry => entry.annotations?.map(item => item.imageId) || []));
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
  } catch {}
}

if (typeof window !== "undefined") {
  window.addEventListener("storage", (event) => {
    if (event.storageArea !== localStorage) return;
    if (event.key !== null && event.key !== composerDraftStorageKey) return;
    const previous = cache;
    cache = loadFromStorage();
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

export function hasComposerDraft(scope) {
  return Boolean(scope && cache.has(scope));
}

export function setComposerDraft(scope, value) {
  if (!scope) return;
  const clean = sanitizeEntry(value);
  const previous = cache.get(scope);
  const prevJson = JSON.stringify(previous || null);
  const nextJson = JSON.stringify(clean);
  if (prevJson === nextJson) return;
  cache.delete(scope);
  if (clean) cache.set(scope, clean);
  persistToStorage();
  notifyAnnotations(scope, previous?.annotations, clean?.annotations);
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
