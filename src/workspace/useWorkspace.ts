import { accountProvider } from "../../shared/provider-accounts.mts";
import { useCallback, useEffect, useRef, useState } from "react";
import type { AppDialog, ChatDraft } from "../model";
import { composerScope, pruneComposerDrafts, recoverComposerDraft, savedDraftScopes } from "../composerDrafts";
import { settingsPages } from "../SettingsNavigation";
import { errorText } from "../ui";
import { bindDraft, draftPagesStore, readDrafts } from "./drafts";
import { accessiblePages, chatIdForPage, homeKey, normalizePage, reconcileTrail, scheduleCreatePages } from "./navigation";
import { createWorkspaceSync, emptyWorkspace, type ReadMode } from "./sync";

export const invoke = bindDraft();
const initialChat = window.boteam?.initialChatId;
export const navigationStorage = initialChat ? sessionStorage : localStorage;
const builtInPages = new Set(["home", "plugins", "schedules", "channels", "profile", ...settingsPages, ...scheduleCreatePages]);

function readMode(): ReadMode {
  const mode = sessionStorage.getItem("boteam:workspace-mode") ?? localStorage.getItem("boteam:workspace-mode");
  return mode === "v1" || mode === "compare" || mode === "views" ? mode : "scoped";
}
function interest(page: string) {
  return builtInPages.has(page) || /^(draft|schedule|bot-settings|home):/.test(page) ? null : chatIdForPage(page);
}

export function useWorkspace() {
  const [state, setState] = useState(emptyWorkspace);
  const [ready, setReady] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [error, setError] = useState("");
  const [page, setPage] = useState(
    () => normalizePage(navigationStorage.getItem("boteam:page") || initialChat || "home"),
  );
  const [dialog, setDialog] = useState<AppDialog | null>(null);
  const [pickerProjectId, setPickerProjectId] = useState<string | null>(null);
  const botNavigation = useRef(0);
  const [drafts, setDrafts] = useState(readDrafts);
  const draftPages = useRef(drafts);
  const updateDraft = useCallback((key: string, draft: ChatDraft | null) => {
    const next = { ...draftPages.current };
    if (draft) next[key] = draft;
    else delete next[key];
    draftPages.current = next;
    setDrafts(next);
    try { draftPagesStore.write(key, draft); } catch {}
  }, []);
  const draftKey = page === "home" ? homeKey : page;
  const draft = Object.hasOwn(drafts, draftKey) ? drafts[draftKey] : undefined;
  const currentDraftId = useRef<string | undefined>(null);
  currentDraftId.current = draft?.id;
  const currentPage = useRef(page);
  currentPage.current = page;
  const trail = useRef([page]);
  const [position, setPosition] = useState(0);
  const historyPosition = useRef(0);
  useEffect(() => {
    function syncSelection(event: StorageEvent) {
      if (event.storageArea !== localStorage) return;
      if (draftPagesStore.matches(event.key)) {
        const next = readDrafts();
        draftPages.current = next;
        setDrafts(next);
      }
    }
    window.addEventListener("storage", syncSelection);
    return () => window.removeEventListener("storage", syncSelection);
  }, []);

  const [latest] = useState(() => createWorkspaceSync(invoke, (snapshot, before, complete) => {
    if (!complete) { setState(snapshot); return; }
    const savedIds = new Set(snapshot.chats.map(chat => chat.id));
    if (before === emptyWorkspace) {
      const lastPage = navigationStorage.getItem("boteam:page");
      if (lastPage && lastPage !== normalizePage(lastPage)) navigationStorage.setItem("boteam:page", normalizePage(lastPage));
      // A reload can interrupt navigation after the first message has committed.
      const sent = snapshot.view?.receipts ?? snapshot.messages.filter(m => m.id === m.chatId && m.author === "user");
      const firstMessages = new Map(sent.map(m => [m.chatId, m]));
      // A failed destination write can leave a durable source after the
      // page was already retired. Retry the move on the next launch.
      for (const scope of savedDraftScopes()) {
        const id = scope.slice("draft:".length);
        if (savedIds.has(id)) recoverComposerDraft(scope, firstMessages.get(id) || { chatId: id });
      }
      for (const [key, candidate] of Object.entries(draftPages.current)) {
        if (!savedIds.has(candidate.id)) continue;
        if (candidate.legacyHome)
          recoverComposerDraft(composerScope(null, candidate), firstMessages.get(candidate.id) || { chatId: candidate.id });
        updateDraft(key, null);
        if (currentPage.current === key || (currentPage.current === "home" && key === homeKey)) {
          trail.current = [candidate.id];
          currentPage.current = candidate.id;
          setPage(candidate.id);
          navigationStorage.setItem("boteam:page", candidate.id);
        }
      }
      const opened = snapshot.chats.find(chat => chat.id === chatIdForPage(currentPage.current));
      if (initialChat && opened?.unread) {
        invoke("setChatUnread", { chatId: opened.id, unread: false }).catch((e: unknown) => setError(errorText(e)));
      }
    }
    // Unsent drafts follow this device's account, including selections made in
    // a different window. Preserve the draft UUID, text, files and project.
    for (const [key, candidate] of Object.entries(draftPages.current)) {
      if (candidate.kind !== "agent" || !candidate.provider || savedIds.has(candidate.id)) continue;
      const provider = candidate.provider;
      const accountId = snapshot.agentSettings.providerAccounts?.selected[accountProvider(provider)] ??
        snapshot.accounts.find(a => a.provider === provider && a.identity === "native:" + provider)?.id;
      if (candidate.accountId !== accountId) updateDraft(key, { ...candidate, accountId });
    }
    const draftKeys = new Set(Object.keys(draftPages.current));
    pruneComposerDrafts(savedIds, new Set([...draftKeys, ...Object.values(draftPages.current).map(d => "draft:" + d.id)]));
    const accessible = accessiblePages(snapshot, builtInPages, draftKeys, savedIds);
    setDialog(current => (current?.type === "project" || current?.type === "projectAction") && current.id &&
      !snapshot.projects?.some(project => project.id === current.id) ? null : current);
    if (before.chats.some(c => !accessible.has(c.id)) || snapshot.chats.some(c => c.archived)) {
      setDialog(current => current && ["chatAction", "directory", "group"].includes(current.type)
        && (!current.id || !accessible.has(current.id)) ? null : current);
    }
    const { pages, index } = reconcileTrail(trail.current, historyPosition.current, accessible);
    if (pages !== trail.current) {
      trail.current = pages;
      historyPosition.current = index;
      setPosition(index);
      const page = pages[index] || "home";
      if (page !== currentPage.current) {
        currentPage.current = page;
        setPage(page);
        navigationStorage.setItem("boteam:page", page);
      }
    }
    setState(snapshot);
    setReady(true);
    setLoadError("");
  }, {
    mode: readMode(),
    chatId: interest(currentPage.current),
    draftChatIds: () => [...new Set([
      ...savedDraftScopes().map(scope => scope.slice("draft:".length)),
      ...Object.values(draftPages.current).map(draft => draft.id),
    ])],
    report: event => { if (event !== "stale") console.warn("workspace sync", event); },
  }));
  const { refresh } = latest;
  useEffect(() => {
    if (!window.boteam) {
      setLoadError("请从 BoTeam 桌面应用打开工作台。");
      return;
    }
    const fail = (e: unknown) => setError(errorText(e));
    const unsubscribe = window.boteam.subscribe(latest.listener(fail));
    refresh().catch((e: unknown) => setLoadError(errorText(e)));
    let zone = new Date().getTimezoneOffset();
    function check() {
      if (document.hidden || latest.mode === "v1" || !latest.current.view) return;
      const offset = new Date().getTimezoneOffset();
      const due = offset !== zone || Date.now() >= latest.current.view.refreshAt;
      zone = offset;
      latest.check(due ? "clock" : "resume").catch(fail);
    }
    // A dropped last notification must not require another write to recover.
    const timer = window.setInterval(check, 30_000);
    window.addEventListener("focus", check);
    document.addEventListener("visibilitychange", check);
    return () => {
      unsubscribe();
      latest.invalidate();
      clearInterval(timer);
      window.removeEventListener("focus", check);
      document.removeEventListener("visibilitychange", check);
    };
  }, [latest, refresh]);
  useEffect(() => {
    if (ready) latest.select(interest(page)).catch((e: unknown) => setError(errorText(e)));
  }, [ready, page, latest]);
  const deadline = state.view?.refreshAt;
  useEffect(() => {
    if (!deadline) return;
    const timer = setTimeout(() => latest.check("clock").catch((e: unknown) => setError(errorText(e))),
      Math.max(1, deadline - Date.now()));
    return () => clearTimeout(timer);
  }, [deadline, latest]);
  const visit = useCallback((id: string) => {
    botNavigation.current++;
    setPickerProjectId(null);
    currentPage.current = id;
    latest.select(interest(id)).catch((e: unknown) => setError(errorText(e)));
    setPage(id);
    navigationStorage.setItem("boteam:page", id);
    setDialog(null);
    const chatId = chatIdForPage(id);
    if (latest.current.chats.find(chat => chat.id === chatId)?.unread) {
      invoke("setChatUnread", { chatId, unread: false }).catch((e: unknown) => setError(errorText(e)));
    }
  }, [latest]);
  function move(direction: number) {
    const index = historyPosition.current + direction;
    const destination = trail.current[index];
    if (destination == null) return;
    historyPosition.current = index;
    setPosition(index);
    visit(destination);
  }
  const select = useCallback((destination: string) => {
    const id = normalizePage(destination);
    const index = historyPosition.current;
    if (trail.current[index] !== id) {
      trail.current = [...trail.current.slice(0, index + 1), id];
      historyPosition.current = trail.current.length - 1;
      setPosition(historyPosition.current);
    }
    visit(id);
  }, [visit]);
  useEffect(() => window.boteam?.onOpenChat?.(select), [select]);
  useEffect(() => window.boteam?.onImportBot?.(template => setDialog({ type: "bot", template, key: crypto.randomUUID() })), []);

  async function finishDraft(chatId: string) {
    try { await refresh(); } catch (e) { setError(errorText(e)); }
    const here = currentPage.current === page && currentDraftId.current === chatId;
    if (draftPages.current[draftKey]?.id === chatId) updateDraft(draftKey, null);
    // Back/forward should open the saved conversation in place of its draft.
    if (page !== "home") trail.current = trail.current.map(id => id === page ? chatId : id);
    if (here) {
      trail.current[historyPosition.current] = chatId;
      visit(chatId);
    }
  }
  const history = { back: position > 0, forward: position + 1 < trail.current.length, move };
  return {
    state, latest, ready, loadError, setLoadError, error, setError, refresh,
    page, currentPage, select, history, dialog, setDialog, botNavigation, pickerProjectId, setPickerProjectId,
    draft, draftKey, drafts, draftPages, currentDraftId, updateDraft, finishDraft,
  };
}
