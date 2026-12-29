import { validRequestPreview } from "../../shared/request-preview.mts";
import { sameVersion, validId } from "../../shared/view-guards.mts";
import { isCount, isRecord } from "../../shared/guards.mts";
import type {
  BotPreview,
  HistoryPage,
  ViewActivity,
  ViewRequest,
  ViewReset,
  ViewResult,
  WorkspaceDirectory,
} from "../../shared/contracts/workspace-views.mts";
import { applyReplyUpdates, type WorkspaceData } from "../../shared/workspace-updates.mts";
import { applySections } from "../../shared/workspace-sections.mts";
import { delegationViews } from "../botDelegationViews.ts";
import type { Message, RendererState, Task, WorkspaceSnapshot } from "../model.ts";

function uniqueRows(rows: { id: string }[]) {
  return (
    Array.isArray(rows) &&
    rows.every(row => isRecord(row) && typeof row.id === "string" && row.id.length) &&
    new Set(rows.map(row => row.id)).size === rows.length
  );
}
function validDirectory(data: WorkspaceDirectory) {
  return (
    isRecord(data) &&
    !["view", "revision", "messages", "tasks", "timeline", "taskTimeline", "sideChats", "replies", "since"].some(
      key => key in data
    ) &&
    typeof data.onboarded === "boolean" &&
    (data.pluginRevision === undefined || (Number.isSafeInteger(data.pluginRevision) && data.pluginRevision >= 0)) &&
    typeof data.desktopNotificationsSupported === "boolean" &&
    [data.chats, data.accounts, data.bots, data.projects].every(uniqueRows) &&
    data.chats.every(chat => Array.isArray(chat.members) && chat.members.every(validId)) &&
    [
      data.groupReviews,
      data.botDelegations,
      data.channels,
      data.schedules,
      data.quotas,
      data.composerSettings,
      data.chatSections,
      data.nativeThreads,
      data.contextUsage,
      data.tokenMetrics,
      data.chatAgentPermissions,
      data.botPermissionDefaults,
      data.projectPermissionDefaults,
    ].every(rows => Array.isArray(rows) && rows.every(isRecord)) &&
    [
      data.agentSettings,
      data.notifications,
      data.agentVersions,
      data.agentUpdates,
      data.agentPermissionDefaults,
      data.permissionModes,
    ].every(isRecord)
  );
}
function validPreviews(rows: BotPreview[]) {
  return (
    uniqueRows(rows) &&
    rows.every(
      row =>
        typeof row.chatId === "string" &&
        typeof row.botId === "string" &&
        typeof row.text === "string" &&
        row.text.length <= 180
    )
  );
}
function validSummary(data: Pick<ViewActivity, "tasks" | "usage" | "previews" | "sideRequests">) {
  return (
    isRecord(data) &&
    uniqueRows(data.tasks) &&
    data.tasks.every(
      t =>
        typeof t.chatId === "string" &&
        typeof t.botId === "string" &&
        ["queued", "running", "approval", "quota"].includes(t.status) &&
        (t.request === undefined || (t.status === "approval" && validRequestPreview(t.request)))
    ) &&
    (data.sideRequests === undefined || (uniqueRows(data.sideRequests) && data.sideRequests.every(t =>
      typeof t.chatId === "string" && typeof t.botId === "string" && t.status === "approval" &&
      t.side === true && validRequestPreview(t.request) && t.request.preview === ""))) &&
    validPreviews(data.previews) &&
    Array.isArray(data.usage) &&
    data.usage.every(
      row =>
        Array.isArray(row) &&
        typeof row[0] === "string" &&
        isRecord(row[1]) &&
        [row[1].today, row[1].week, row[1].month].every(Number.isFinite)
    )
  );
}
export function validMessages(rows: Message[], chatId: string | null) {
  return (
    uniqueRows(rows) &&
    rows.every(
      m =>
        m.chatId === chatId &&
        typeof m.author === "string" &&
        typeof m.text === "string" &&
        Array.isArray(m.recipients) &&
        Array.isArray(m.attachments)
    )
  );
}
export function validTasks(rows: Task[], chatId: string | null) {
  return (
    uniqueRows(rows) &&
    rows.every(
      t =>
        t.chatId === chatId &&
        validId(t.messageId) &&
        validId(t.botId) &&
        typeof t.status === "string" &&
        Array.isArray(t.events)
    )
  );
}
export function validPage(page: HistoryPage, chatId: string | null) {
  return (
    isRecord(page) &&
    !!chatId &&
    page.chatId === chatId &&
    validMessages(page.messages, chatId) &&
    validMessages(page.related, chatId) &&
    validTasks(page.tasks, chatId) &&
    Array.isArray(page.answered) &&
    page.answered.every(id => typeof id === "string") &&
    [page.before, page.after].every(cursor => cursor === null || (typeof cursor === "string" && !!cursor))
  );
}

// Active work may be outside the current history page. Every live entry
// must still have its actionable task. A summary cannot silently retire one.
function matchesLive(tasks: Task[], activity: Pick<ViewActivity, "tasks">, chatId: string | null) {
  const expected = new Map(activity.tasks.filter(t => t.chatId === chatId && t.status !== "quota").map(t => [t.id, t]));
  for (const task of tasks) {
    if (!["queued", "approval", "running"].includes(task.status)) continue;
    const other = expected.get(task.id);
    if (!other || other.botId !== task.botId || other.status !== task.status) return false;
    expected.delete(task.id);
  }
  return !expected.size;
}

function reset(result: ViewReset, previous: RendererState, request: ViewRequest): RendererState | null {
  const { page, directory, activity, receipts, delegations, refreshAt, sideChats, version } = result;
  const { chatId, revision } = version;
  const { live, ...summary } = activity;
  const requested = new Set(request.draftChatIds);
  if (
    !isRecord(live) ||
    !validMessages(live.messages, chatId) ||
    !validTasks(live.tasks, chatId) ||
    !uniqueRows(activity.agents) ||
    !activity.agents.every(t => t.chatId === chatId && Array.isArray(t.events)) ||
    !Array.isArray(receipts) ||
    !receipts.every(
      r =>
        isRecord(r) &&
        typeof r.chatId === "string" &&
        requested.has(r.chatId) &&
        ("draftDigest" in r
          ? typeof r.draftDigest === "string" && /^[a-f0-9]{64}$/.test(r.draftDigest)
          : typeof r.text === "string" && Array.isArray(r.recipients) && typeof r.hasAttachments === "boolean")
    )
  )
    return null;
  if (new Set(receipts.map(row => row.chatId)).size !== receipts.length) return null;
  if (
    directory.chats.some(chat => chat.id === chatId)
      ? !page || !validPage(page, chatId) || page.after !== null
      : page !== null
  )
    return null;
  const main = page?.messages ?? [],
    jobs = page?.tasks ?? [];
  const ids = new Set(main.map(m => m.id)),
    taskIds = new Set(jobs.map(t => t.id));
  if (main.length === 0 && (jobs.length || page?.before || page?.related.length || page?.answered.length)) return null;
  if (live.messages.some(m => ids.has(m.id)) || live.tasks.some(t => taskIds.has(t.id))) return null;
  const pins = live.messages;
  const messages = pins.length ? [...pins, ...main] : main;
  const tasks = live.tasks.length ? [...live.tasks, ...jobs] : jobs;
  if (!matchesLive(tasks, activity, chatId)) return null;
  return {
    ...directory,
    revision,
    sideChats,
    messages,
    tasks,
    timeline: messages,
    taskTimeline: tasks,
    delegation: delegationViews(directory, delegations),
    view: {
      version,
      refreshAt,
      receipts,
      activity: summary,
      delegations,
      sideVersion: (previous.view?.sideVersion ?? 0) + 1,
      historyVersion: (previous.view?.historyVersion ?? 0) + 1,
      page: page && {
        chatId: page.chatId,
        before: page.before,
        after: page.after,
        related: page.related,
        answered: page.answered,
        pinned: pins.length,
        firstId: main[0]?.id,
        lastId: main.at(-1)?.id,
      },
    },
  };
}

// Build the next state without modifying the last published view. A missing
// piece, wrong baseline, or malformed patch requests a new scoped baseline.
export function applyView(previous: RendererState, request: ViewRequest, result: ViewResult): RendererState | null {
  if (!isRecord(result) || result.schema !== 1 || result.requestId !== request.requestId || !isRecord(result.version))
    return null;
  const { version } = result,
    prior = previous.view;
  if (
    !isCount(version.revision) ||
    typeof version.epoch !== "string" ||
    !version.epoch ||
    version.generation !== request.generation ||
    version.chatId !== request.chatId ||
    (prior?.version.epoch === version.epoch && version.revision < prior.version.revision)
  )
    return null;
  if (
    result.kind !== "reset" &&
    (!prior ||
      !request.since ||
      !isRecord(result.since) ||
      version.generation !== prior.version.generation ||
      version.chatId !== prior.version.chatId ||
      !sameVersion(prior.version, result.since) ||
      !sameVersion(request.since, result.since) ||
      version.epoch !== prior.version.epoch)
  )
    return null;
  if (result.kind === "reset" || result.kind === "summary") {
    const { directory, sideChats, activity, delegations, refreshAt } = result;
    if (
      !validDirectory(directory) ||
      !isCount(refreshAt) ||
      !Array.isArray(sideChats) ||
      !sideChats.every(
        s =>
          isRecord(s) &&
          s.parentId === version.chatId &&
          [s.chatId, s.botId, s.accountId].every(id => typeof id === "string" && id.length > 0) &&
          Array.isArray(s.messages) &&
          !s.messages.length &&
          Array.isArray(s.tasks) &&
          !s.tasks.length
      ) ||
      !validSummary(activity) ||
      !isRecord(delegations) ||
      !uniqueRows(delegations.tasks) ||
      !uniqueRows(delegations.messages)
    )
      return null;
    if (result.kind === "reset") return reset(result, previous, request);
    if (
      !prior ||
      !!prior.page !== directory.chats.some(c => c.id === version.chatId) ||
      "agents" in activity ||
      "live" in activity ||
      !matchesLive(previous.tasks, activity, version.chatId)
    )
      return null;
    return {
      ...previous,
      ...directory,
      sideChats,
      revision: version.revision,
      delegation: delegationViews(directory, delegations),
      view: {
        ...prior,
        version,
        refreshAt,
        delegations,
        sideVersion: prior.sideVersion + 1,
        activity: { ...prior.activity, ...activity },
      },
    };
  }
  if (
    result.kind !== "delta" ||
    !prior ||
    !Array.isArray(result.replies) ||
    !Array.isArray(result.sections) ||
    (result.invalidateHistory !== undefined && typeof result.invalidateHistory !== "boolean") ||
    (result.invalidateSide !== undefined && typeof result.invalidateSide !== "boolean") ||
    (result.previews !== undefined && !validPreviews(result.previews))
  )
    return null;
  const next = applyReplyUpdates(previous, {
    since: result.since.revision,
    revision: version.revision,
    replies: result.replies,
  });
  if (!next) return null;
  if (next === previous)
    return result.sections.length || result.previews || result.invalidateHistory || result.invalidateSide ? null : previous;
  if (!applySections(next, result.sections)) return null;
  if (next.chats !== previous.chats || next.groupReviews !== previous.groupReviews)
    next.delegation = delegationViews(next, prior.delegations);
  next.view = {
    ...prior,
    version,
    sideVersion: prior.sideVersion + Number(!!result.invalidateSide),
    historyVersion: prior.historyVersion + Number(!!result.invalidateHistory),
    activity: result.previews ? { ...prior.activity, previews: result.previews } : prior.activity,
  };
  return next;
}

// The fallback, unlike an incremental reply, may retire drafts. Validate
// its directory and identifiers before switching protocols for this window.
export function validFallback(snapshot: WorkspaceSnapshot | WorkspaceData) {
  const { messages, tasks, sideChats, ...rest } = snapshot;
  const { revision: _, ...directory } = { agentUpdates: {}, agentVersions: {}, revision: 0, ...rest };
  return (
    validDirectory(directory) &&
    uniqueRows(messages) &&
    uniqueRows(tasks) &&
    messages.every(
      m =>
        typeof m.chatId === "string" &&
        typeof m.author === "string" &&
        typeof m.text === "string" &&
        Array.isArray(m.recipients) &&
        Array.isArray(m.attachments)
    ) &&
    tasks.every(t => typeof t.chatId === "string" && typeof t.status === "string" && Array.isArray(t.events)) &&
    sideChats.every(
      s => isRecord(s) && typeof s.chatId === "string" && validMessages(s.messages, s.chatId) && validTasks(s.tasks, s.chatId)
    )
  );
}
