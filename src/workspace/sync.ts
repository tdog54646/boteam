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
  return isRecord(value) && !("since" in value) && !("replies" in value) &&
    (!("revision" in value) || isCount(value.revision)) &&
    [value.chats, value.messages, value.tasks, value.sideChats, value.accounts, value.bots,
      value.groupReviews, value.channels, value.schedules, value.projects].every(Array.isArray);
}

// Serialize IPC reads per window. Only publish a validated batch or a full
// replacement. Navigation and draft recovery run on complete snapshots only.
export function createWorkspaceSync(invoke: Invoke, publish: Publish) {
  let current = emptyWorkspace;
  const refresh = queueRefresh(async incremental => {
    const previous = current;
    if (incremental && previous.revision >= 0) {
      const result = await invoke("snapshot", { since: previous.revision, sections: true });
      if (isSnapshot(result)) return replace(result);
      const next = applyWorkspaceUpdates(previous, result);
      if (next === previous) return previous;
      if (next) {
        if (next.chats !== previous.chats || next.groupReviews !== previous.groupReviews)
          next.delegation = delegationViews(next);
        publish(next, previous, false);
        return current = next;
      }
    }
    const snapshot = await invoke("snapshot");
    if (!isSnapshot(snapshot)) throw new Error("工作区数据不完整，请重新加载。");
    return replace(snapshot);
  });

  function replace(response: FullRead) {
    // Live text and tool events leave navigation and the turn index intact.
    const next = { ...emptyWorkspace, ...response, timeline: response.messages, taskTimeline: response.tasks,
      delegation: delegationViews(response) };
    publish(next, current, true);
    return current = next;
  }

  // contextBridge proxies the listener's return value, including resolved
  // promises. Returning refresh() here would copy the entire view back to preload.
  function listener(onError: (error: unknown) => void) {
    return (incremental: boolean): undefined => { void refresh(incremental).catch(onError); };
  }
  return { get current() { return current; }, refresh, listener };
}
