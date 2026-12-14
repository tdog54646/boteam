import type { ReadReason, ViewRequest } from "../../shared/contracts/workspace-views.mts";
import { validDraftChatIds } from "../../shared/view-guards.mts";
import { applyView, validFallback } from "./viewState.ts";
import { isCount, isRecord } from "../../shared/guards.mts";
import { applyWorkspaceUpdates, queueRefresh, type WorkspaceData } from "../../shared/workspace-updates.mts";
import { delegationViews } from "../botDelegationViews.ts";
import type { Invoke, RendererState, WorkspaceSnapshot } from "../model.ts";

export const emptyWorkspace: RendererState = {
  revision: -1,
  onboarded: false,
  sideChats: [],
  quotas: [],
  botDelegations: [],
  groupReviews: [],
  composerSettings: [],
  botPermissionDefaults: [],
  projectPermissionDefaults: [],
  agentPermissionDefaults: {},
  chatAgentPermissions: [],
  permissionModes: {},
  contextUsage: [],
  tokenMetrics: [],
  channels: [],
  schedules: [],
  nativeThreads: [],
  agentSettings: { openMode: "chat", permission: "full", autoFallback: "native", defaultAgent: null, agents: {} },
  agentVersions: {},
  agentUpdates: {},
  notifications: {},
  desktopNotificationsSupported: false,
  delegation: delegationViews({}),
  timeline: [],
  taskTimeline: [],
  accounts: [],
  bots: [],
  chats: [],
  chatSections: [],
  projects: [],
  messages: [],
  tasks: [],
};

type Publish = (state: RendererState, previous: RendererState, complete: boolean) => void;

// A malformed batch must not look like an empty snapshot and prune saved drafts.
type FullRead = WorkspaceSnapshot | WorkspaceData;
function isSnapshot(value: unknown): value is FullRead {
  return (
    isRecord(value) &&
    !("view" in value) &&
    !("since" in value) &&
    !("replies" in value) &&
    (!("revision" in value) || isCount(value.revision)) &&
    [
      value.chats,
      value.messages,
      value.tasks,
      value.sideChats,
      value.accounts,
      value.bots,
      value.groupReviews,
      value.channels,
      value.schedules,
      value.projects,
    ].every(Array.isArray)
  );
}

export type ReadMode = "v1" | "views" | "compare" | "scoped";
interface Options {
  mode: ReadMode;
  chatId: string | null;
  draftChatIds?: () => string[];
  report?: (event: "fallback" | "mismatch" | "merge" | "stale") => void;
}

// One active IPC read and one coalesced follow-up. A new selection supersedes
// even a late response for the same chat after an A → B → A switch.
export function createWorkspaceSync(invoke: Invoke, publish: Publish, options?: Options) {
  let current = emptyWorkspace,
    mode = options?.mode ?? "v1";
  let chatId = options?.chatId ?? null,
    generation = 0,
    requestId = 0;
  let reason: ReadReason | undefined;
  let failedSelection = false;
  const refresh = queueRefresh(async (incremental): Promise<RendererState> => {
    const ticket = generation,
      previous = current;
    const intent = reason;
    reason = undefined;
    function stale() {
      if (ticket === generation) return false;
      options?.report?.("stale");
      return true;
    }
    function replace(response: FullRead) {
      if (stale()) return current;
      const next = {
        ...emptyWorkspace,
        ...response,
        timeline: response.messages,
        taskTimeline: response.tasks,
        delegation: delegationViews(response),
      };
      publish(next, previous, true);
      return (current = next);
    }
    function verified(response: unknown) {
      if (!isSnapshot(response)) throw new Error("工作区数据不完整，请重新加载。");
      return response;
    }
    async function fallback() {
      let raw;
      try {
        raw = await invoke("snapshot");
      } catch (error) {
        if (stale()) return current;
        throw error;
      }
      if (stale()) return current;
      const response = verified(raw);
      if (!validFallback(response)) throw new Error("工作区数据不完整，请重新加载。");
      if ("revision" in response && response.revision < previous.revision) throw new Error("工作区数据过期，请重新加载。");
      mode = "v1";
      options?.report?.("fallback");
      return replace(response);
    }
    if (mode !== "v1") {
      const baseline = previous.view?.version;
      const since =
        incremental && mode === "scoped" && baseline?.chatId === chatId && baseline.generation === ticket
          ? baseline
          : undefined;
      const draftChatIds = previous === emptyWorkspace ? options?.draftChatIds?.() : undefined;
      // Never truncate the list. A partial receipt lookup cannot authorize
      // retiring the other drafts after a crash.
      if (draftChatIds && !validDraftChatIds(draftChatIds)) return fallback();
      for (const retry of [false, true]) {
        const request: ViewRequest = {
          chatId,
          generation: ticket,
          requestId: ++requestId,
          reason: retry ? "merge" : (intent ?? (previous === emptyWorkspace ? "initial" : "manual")),
          ...(since && !retry && { since }),
          ...(draftChatIds && { draftChatIds }),
        };
        let result;
        try {
          result = await invoke("readViews", request);
        } catch (error) {
          if (stale()) return current;
          if (error instanceof Error && /不支持的工作台操作|unknown (?:command|method).*readViews/i.test(error.message))
            return fallback();
          throw error;
        }
        if (stale()) return current;
        const next = applyView(previous, request, result);
        if (!next) {
          options?.report?.("merge");
          continue;
        }
        if (mode === "compare") {
          const [full, { matchesSnapshot }] = await Promise.all([invoke("snapshot"), import("./compare.ts")]);
          if (stale()) return current;
          if (!isSnapshot(full) || !validFallback(full)) throw new Error("对照快照不完整。");
          if (!matchesSnapshot(next, full, draftChatIds)) {
            options?.report?.("mismatch");
            mode = "v1";
            return replace(full);
          }
        }
        if (next !== previous) publish(next, previous, result.kind !== "delta");
        failedSelection = false;
        return (current = next);
      }
      return fallback();
    }
    if (incremental && previous.revision >= 0) {
      const result = await invoke("snapshot", { since: previous.revision, sections: true });
      if (stale()) return current;
      if (isSnapshot(result)) return replace(result);
      const next = applyWorkspaceUpdates(previous, result);
      if (next === previous) return previous;
      if (next) {
        if (next.chats !== previous.chats || next.groupReviews !== previous.groupReviews)
          next.delegation = delegationViews(next);
        publish(next, previous, false);
        return (current = next);
      }
    }
    return replace(verified(await invoke("snapshot")));
  });

  function select(id: string | null) {
    if (mode === "v1" || (chatId === id && !failedSelection)) return Promise.resolve(current);
    const ticket = ++generation;
    chatId = id;
    failedSelection = false;
    reason = "selection";
    return refresh().catch((error: unknown) => {
      if (ticket === generation) failedSelection = true;
      throw error;
    });
  }
  function check(why: "clock" | "resume") {
    reason = why;
    return refresh(why === "resume");
  }

  // Never return the workspace promise through the context bridge.
  function listener(onError: (error: unknown) => void) {
    return (incremental: boolean): undefined => {
      void refresh(incremental).catch(onError);
    };
  }
  return {
    get current() {
      return current;
    },
    get mode() {
      return mode;
    },
    refresh,
    listener,
    select,
    check,
    invalidate() {
      generation++;
    },
  };
}
