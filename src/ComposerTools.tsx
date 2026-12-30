import type { CommandResult, ContextUsage, Extension, Invoke, Participant, PickId, QuotaWindow, RendererState, RunSettings, ShowError, Translate } from "./model.ts";
import { Ring } from "./UsageRing";
import { QuotaMetricRow } from "./QuotaMetricRow";
import { onQuotaReset } from "./accountRailQuotas";
import { useLanguage } from "./preferences";
import React, {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Plus } from "lucide-react";
import { createPortal } from "react-dom";
import { accountLabel, errorText, Modal, Select } from "./ui";
import { NativeModelPicker, describeModel } from "./NativeModelPicker";
import { useModelCatalog } from "./useModelCatalog";
import { permissionModesForCatalog } from "../shared/permission-modes.mts";

import { AddMenu, ApprovalDetails, ApprovalMenu, permissionLabel, type AttachmentActions } from "./ComposerActionMenu";

import type { useComposerActions } from "./useComposerActions";
import type { ComposerDraft } from "./composerDrafts.ts";

export interface ComposerPopup {
  id: "add" | "permission" | "speed" | "cache" | "context" | "quota" | "model";
  pinned: boolean;
  botId?: string;
  skillsOnly?: boolean;
}
interface PopupControl {
  popup: ComposerPopup | null;
  setPopup: React.Dispatch<React.SetStateAction<ComposerPopup | null>>;
  children: React.ReactNode;
}
interface ToolPopoverProps extends PopupControl {
  id: ComposerPopup["id"];
  label: string;
  hint?: string;
  shortcut?: string;
  trigger: React.ReactNode;
  className?: string;
  inspect?: boolean;
  trailing?: boolean;
  alignToTrigger?: boolean;
  placement?: "control" | "composer" | "permission";
  disabled?: boolean;
}
interface QuotaRequest {
  key: string;
  loading?: boolean;
  value?: CommandResult<"refreshQuota">;
  error?: string;
}
interface ComposerToolsProps extends PopupControl, AttachmentActions {
  chatId?: string;
  bot?: Participant | null;
  modelShortcut: boolean;
  actionCatalog: ReturnType<typeof useComposerActions>;
  onInspect: PickId;
  state: RendererState;
  members: Participant[];
  isGroup: boolean;
  invoke: Invoke;
  draftSettings?: ComposerDraft["settingsByBot"];
  saveSettings: (botId: string, patch: RunSettings) => Promise<RunSettings | void>;
  busy: boolean;
  setError: ShowError;
  onNative: (bot: Participant, item: Extension, max: number, singleRecipient: boolean) => void;
  onGoal: (bot: Participant) => void;
  selectedExtensions: ComposerDraft["extensions"];
  filesDisabled: boolean;
}

export function ToolPopover({
  id,
  popup,
  setPopup,
  label,
  hint,
  shortcut,
  trigger,
  className = "",
  children,
  inspect = false,
  trailing = false,
  alignToTrigger = false,
  placement = "control",
  disabled = false,
}: ToolPopoverProps) {
  const open = popup?.id === id;
  const slot = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const previousOpen = useRef(false);
  useLayoutEffect(() => {
    if (
      previousOpen.current &&
      !open &&
      placement !== "control" &&
      document.activeElement === document.body
    )
      button.current?.focus({ preventScroll: true });
    previousOpen.current = open;
  }, [open, placement]);
  const dialogId = useId();
  const [position, setPosition] = useState<React.CSSProperties>({});
  const close = () => setPopup(null);
  useLayoutEffect(() => {
    if (!open) return;
    const wrapper = slot.current?.closest(".composer-wrap");
    if (!wrapper || !button.current || !panel.current) return;
    const measure = () => {
      if (!slot.current || !button.current || !panel.current) return;
      const wrap = wrapper.getBoundingClientRect();
      // The small rings have a taller hit area than the visible icon.
      const icon = inspect && button.current.querySelector("svg");
      const anchor = (icon || button.current).getBoundingClientRect();
      const bounds =
        placement === "composer"
          ? slot.current.closest(".composer")?.getBoundingClientRect() ?? anchor
          : anchor;
      const below = window.innerHeight - bounds.bottom;
      const flip =
        bounds.top < (placement === "composer" ? 180 : 295) &&
        below > bounds.top;
      const gap = placement === "composer" ? 4 : 5;
      setPosition({
        ...(placement === "permission" && {
          left: Math.max(
            0,
            Math.min(anchor.left - wrap.left, wrap.width - 320),
          ),
        }),
        ...(inspect && {
          right: Math.max(0, Math.min(
            wrap.right - (anchor.left + anchor.width / 2) - panel.current.offsetWidth / 2,
            wrap.width - panel.current.offsetWidth,
          )),
        }),
        ...(alignToTrigger && {
          right: Math.max(
            0,
            Math.min(wrap.right - anchor.right, wrap.width - 255),
          ),
        }),
        ...(flip
          ? { top: bounds.bottom - wrap.top + gap, bottom: "auto" }
          : { bottom: wrap.bottom - bounds.top + gap }),
        maxHeight: Math.max(
          36,
          Math.min(
            placement === "composer" ? 320 : Infinity,
            (flip ? below : bounds.top) - 12,
          ),
        ),
      });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(wrapper);
    observer.observe(button.current);
    if (inspect) observer.observe(panel.current);
    window.addEventListener("resize", measure);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [open, alignToTrigger, inspect, placement]);
  useLayoutEffect(() => {
    if (
      !open ||
      !popup.botId ||
      panel.current?.contains(document.activeElement)
    )
      return;
    const control = panel.current?.querySelector<HTMLElement>(
      "[data-popover-focus], [data-command]:enabled, select:enabled",
    );
    (control || panel.current)?.focus({ preventScroll: true });
  }, [open, popup?.botId]);
  return (
    <div
      ref={slot}
      className={`composer-slot ${className}`}
      data-metric={inspect ? id : undefined}
      onBlur={(event) => {
        if (
          open &&
          event.relatedTarget &&
          !slot.current?.contains(event.relatedTarget)
        )
          close();
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape" && open) {
          event.stopPropagation();
          button.current?.focus();
          close();
        } else if (
          event.key === "ArrowDown" &&
          event.target === button.current
        ) {
          event.preventDefault();
          setPopup({ id, pinned: true });
          requestAnimationFrame(() => {
            const first =
              panel.current?.querySelector<HTMLElement>(
                "[data-popover-focus], [data-command]:enabled",
              ) ||
              panel.current?.querySelector<HTMLElement>("select:enabled, button:enabled");
            first?.focus();
          });
        }
      }}
    >
      <button
        type="button"
        className="composer-control"
        ref={button}
        aria-label={label}
        data-hint={inspect ? undefined : hint || label}
        aria-keyshortcuts={shortcut}
        aria-haspopup="dialog"
        aria-controls={open ? dialogId : undefined}
        aria-expanded={open}
        disabled={disabled}
        onClick={() =>
          setPopup(open && popup.pinned ? null : { id, pinned: true })
        }
      >
        {trigger}
      </button>
      {open && (
        <div
          ref={panel}
          tabIndex={-1}
          role="dialog"
          aria-label={label}
          id={dialogId}
          className={`composer-popover ${trailing ? "trailing" : ""}`}
          style={position}
        >
          {children}
        </div>
      )}
    </div>
  );
}

function SpeedGauge({ value }: {value: number | null}) {
  const known = value != null && Number.isFinite(value) && value >= 0;
  const pct = known && value > 0 ? Math.min(100, Math.max(8, (value / 120) * 100)) : 0;
  const angle = known ? -115 + pct * 2.3 : -35;
  const arcPath = "M 4.03 17.4 A 9.2 9.2 0 1 1 19.97 17.4";
  return (
    <svg className="usage-ring speed-gauge" viewBox="0 0 24 24" aria-hidden="true">
      <g fill="none" strokeWidth="2.8" strokeLinecap="round">
        <path className={`ring-track ${known ? "" : "unknown"}`} d={arcPath} />
        {known && pct > 0 && (
          <path
            className="ring-value"
            d={arcPath}
            pathLength="100"
            strokeDasharray={`${pct} 100`}
          />
        )}
      </g>
      <g transform={`rotate(${angle} 12 13.2)`}>
        <line
          className={`gauge-needle ${known ? "" : "unknown"}`}
          x1="12"
          y1="13.2"
          x2="12"
          y2="7.4"
          strokeWidth="2.1"
          strokeLinecap="round"
        />
      </g>
      <circle className={`gauge-hub ${known ? "" : "unknown"}`} cx="12" cy="13.2" r="1.5" />
    </svg>
  );
}

function CacheRing({ value }: {value: number | null}) {
  const known = value != null && Number.isFinite(value) && value >= 0;
  return (
    <svg className="usage-ring cache-ring" viewBox="0 0 24 24" aria-hidden="true">
      <g fill="none" strokeWidth="2.8" transform="rotate(-90 12 12)">
        <circle
          className={`ring-track ${known ? "" : "unknown"}`}
          cx="12"
          cy="12"
          r="9.5"
        />
        {known && value > 0 && (
          <circle
            className="ring-value"
            cx="12"
            cy="12"
            r="9.5"
            pathLength="100"
            strokeDasharray={`${Math.min(100, value)} 100`}
          />
        )}
      </g>
      <path
        className={`cache-glyph ${known ? "" : "unknown"}`}
        d="M12.7 7.6L9.6 12.2h2.5l-.8 4.2 3.1-4.6h-2.5z"
      />
    </svg>
  );
}

const number = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 1 });
const displayTime = (date: number | null | undefined, tr: Translate) => {
  if (date == null) return "";
  const time = new Date(date);
  return date != null && Number.isFinite(+time)
    ? time.toLocaleString(tr("zh-CN", "en"), {
        month: "numeric",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      })
    : "";
};
function contextPercent(usage: ContextUsage | null) {
  if (!usage || !Number.isFinite(usage.used) || usage.used < 0 ||
      !Number.isFinite(usage.limit) || usage.limit <= 0) return null;
  return (usage.used * 100) / usage.limit;
}

function metricValue(value: number | null | undefined, unit = "") {
  return value != null && Number.isFinite(value) ? number.format(value) + unit : "—";
}

function ContextDetails({ usage, exact }: { usage: ContextUsage | null; exact: boolean }) {
  const tr = useLanguage();
  const percent = contextPercent(usage);
  if (!usage || percent == null) return <p>{tr("暂无用量数据", "No usage data yet")}</p>;
  const rounded = Math.round(percent * 10) / 10;
  const used = metricValue(rounded, "%");
  const left = metricValue(Math.max(0, 100 - rounded), "%");
  const tokenCount = (value: number) => exact || value < 10_000 ? number.format(value) : Math.round(value / 1_000) + "k";
  const count = tokenCount(usage.used);
  const limit = tokenCount(usage.limit);
  return <>
    <p>{tr(`${used} 已用（剩余 ${left}）`, `${used} used (${left} left)`)}</p>
    <p>{tr(`已用 ${count} 标记，共 ${limit}`, `${count} of ${limit} tokens used`)}</p>
  </>;
}

function MetricRow({ label, value }: {label: string; value: React.ReactNode}) {
  return <div className="composer-metric-row"><span>{label}</span><strong>{value}</strong></div>;
}

function matchesMetricModel(modelId: string | null | undefined, metricModel: string | null | undefined) {
  if (!modelId || !metricModel) return true;
  const left = modelId.toLowerCase();
  const right = metricModel.toLowerCase();
  return left === right || left.startsWith(right) || right.startsWith(left);
}

function remaining(window: QuotaWindow | undefined) {
  return window && Number.isFinite(window.remainingPercent)
    ? window.remainingPercent
    : null;
}

export function ComposerTools({
  chatId,
  bot,
  modelShortcut,
  actionCatalog,
  onInspect,
  state,
  members,
  isGroup,
  invoke,
  draftSettings,
  saveSettings,
  popup,
  setPopup,
  busy,
  setError,
  children,
  onFiles,
  onDispatch,
  onPlugins,
  onNewDrawing,
  onSnippet,
  onSketch,
  onEditor,
  onNative,
  onGoal,
  selectedExtensions,
  filesDisabled,
}: ComposerToolsProps) {
  const tr = useLanguage();
  const account = state.accounts.find((a) => a.id === bot?.accountId);
  const { catalog, loading, refresh } = useModelCatalog(account, invoke, { refreshOnEntry: true });
  const [pending, setPending] = useState<{botId: string; patch: RunSettings} | null>(null);
  const saveSeq = useRef(0);
  const stored = (bot && draftSettings?.[bot.id]) || state.composerSettings?.find(
    (s) => s.chatId === chatId && s.botId === bot?.id,
  );
  useEffect(() => {
    if (
      pending &&
      pending.botId === bot?.id &&
      Object.entries({...pending.patch}).every(
        ([field, value]) => (stored?.[field as keyof RunSettings] ?? null) === value,
      )
    ) {
      setPending(null);
    }
  }, [pending, stored, bot?.id]);
  const settings =
    pending && pending.botId === bot?.id
      ? { ...stored, ...pending.patch }
      : stored || {};
  const model = settings.model ?? bot?.model ?? "";
  const effort = settings.effort ?? bot?.effort ?? "";
  const { modelId, modelLabel, effortLabel, maximum, levels } = describeModel(
    catalog,
    model,
    effort,
    account?.provider, tr,
  );
  const permission = settings.permission ?? actionCatalog.inheritedPermission;
  const providerModes = state.permissionModes?.[account?.provider || ""] || [
    "default",
  ];
  const [detail, setDetail] = useState<"permissions" | null>(null);
  const actions = actionCatalog.data;
  const codex = account?.provider === "codex";
  const modes = permissionModesForCatalog(providerModes, actions ?? (account?.status === "ready" ? null : {}), permission);
  const menuModes = codex
    ? [
        "default",
        "auto-review",
        "full",
        ...(permission === "native" || permission === "ask" ? [permission] : []),
        ...(permission === "read-only" ? ["read-only"] : []),
      ].filter((mode) => modes.includes(mode))
    : modes;
  const lastUsage = (state.contextUsage || []).find(
    (r) => r.chatId === chatId && r.botId === bot?.id,
  );
  const usage = modelId && lastUsage?.model === modelId ? lastUsage : null;
  const lastMetrics = (state.tokenMetrics || []).find(
    (r) => r.chatId === chatId && r.botId === bot?.id,
  );
  const metrics =
    lastMetrics && matchesMetricModel(modelId, lastMetrics.model) ? lastMetrics : null;
  const [quotaRequest, setQuotaRequest] = useState<QuotaRequest | null>(null);
  const [lastReset, setLastReset] = useState(0);
  // The quota IPC reads the persisted chat settings, including during an optimistic edit.
  const storedModel = (stored?.model ?? bot?.model) || catalog?.defaultModel;
  const quotaBotId = bot?.id;
  const draftModel = draftSettings ? storedModel || "" : undefined;
  const requestKey = JSON.stringify([
    account?.id,
    account?.bindingRevision,
    account?.identity,
    account?.source,
    account?.bin,
    account?.status,
    chatId,
    quotaBotId,
    storedModel,
    draftModel,
    lastReset,
  ]);
  const inspectingQuota = popup?.id === "quota";
  const lastRequest = useRef<{key: string; time: number} | null>(null);
  useEffect(() => {
    if (!quotaBotId || account?.status !== "ready") return;
    const same = lastRequest.current?.key === requestKey;
    if (
      same &&
      (!inspectingQuota || Date.now() - (lastRequest.current?.time || 0) < 1000)
    )
      return;
    const request = { key: requestKey, time: Date.now() };
    lastRequest.current = request;
    setQuotaRequest((last) => ({
      key: requestKey,
      loading: true,
      value: last?.key === requestKey ? last.value : null,
    }));
    invoke("refreshQuota", { ...(chatId && { chatId }), botId: quotaBotId,
      ...(draftModel !== undefined && { draftModel }) })
      .then((value) => {
        if (lastRequest.current === request)
          setQuotaRequest({ key: requestKey, value });
      })
      .catch((e: unknown) => {
        if (lastRequest.current === request)
          setQuotaRequest({ key: requestKey, error: errorText(e) });
      });
  }, [requestKey, inspectingQuota, invoke, quotaBotId, account?.status, chatId, draftModel]);
  const result = quotaRequest?.key === requestKey ? quotaRequest.value : null;
  const now = Date.now();
  const live = (w: QuotaWindow) => w.resetsAt == null || w.resetsAt > now;
  const quotas = [...(state.quotas || []), result].filter(
    (r) => r != null,
  ).filter(
    (r) => r.accountId === account?.id && r.windows.some(live),
  );
  const quotaModel = modelId || result?.model;
  const quota =
    quotas.find((r) => r.scope === "model" && r.model === quotaModel) ||
    quotas.find((r) => r.scope === "account");
  const windows = (quota?.windows || []).filter(live);
  const nextReset = Math.min(...windows.map((w) => w.resetsAt ?? Infinity));
  useEffect(() => onQuotaReset(nextReset, setLastReset), [nextReset]);
  const week = windows.find((w) => w.minutes === 10080);
  const short = windows.find((w) => w.minutes === 300);
  const ringValues = [week, short].filter(Boolean).map(remaining);
  if (!bot) return children;
  const groupPicker = isGroup && (
    <label className="inspect-member">
      <span>{tr("群成员", "Group members")}</span>
      <Select
        aria-label={tr("查看群成员设置与用量", "View member settings and usage")}
        value={bot.id}
        disabled={busy}
        onChange={e => onInspect(e.target.value)}
      >
        {members.map((m) => (
          <option value={m.id} key={m.id}>
            {m.name} ·{" "}
            {accountLabel(state.accounts.find((a) => a.id === m.accountId))}
          </option>
        ))}
      </Select>
    </label>
  );
  const shared = { popup, setPopup };
  async function save(values: RunSettings, closeAfter = true) {
    if (busy || !bot) return;
    const seq = ++saveSeq.current;
    const previous = pending;
    const nextPatch = {
      ...(previous?.botId === bot.id ? previous.patch : {}),
      ...values,
    };
    if (providerModes.includes("plan")) {
      if (values.planMode !== undefined) {
        nextPatch.permission = values.planMode ? "plan" : "default";
        nextPatch.planMode = Boolean(values.planMode);
      } else if (values.permission !== undefined) {
        nextPatch.planMode = values.permission === "plan";
      }
    }
    setPending({ botId: bot.id, patch: nextPatch });
    if (closeAfter) setPopup(null);
    setError("");
    try {
      await saveSettings(bot.id, values);
    } catch (e) {
      if (saveSeq.current === seq) {
        setPending(previous);
        setError(errorText(e));
      }
    }
  }
  return (
    <>
      <ToolPopover
        {...shared}
        id="add"
        label={tr("添加文件或内容", "Add files or content")}
        hint={tr("添加文件等内容", "Add files and more")}
        shortcut="@"
        placement="composer"
        className="add-tool"
        trigger={<Plus size={19} strokeWidth={1.8} />}
        disabled={filesDisabled}
      >
        <AddMenu
          skillsOnly={popup?.skillsOnly}
          memberPicker={groupPicker}
          actions={actions}
          loading={actionCatalog.pending && !actions}
          loadError={actionCatalog.error || actions?.note}
          retry={actionCatalog.retry}
          onFiles={onFiles}
          onNewDrawing={onNewDrawing}
          onPlugins={onPlugins}
          onDispatch={onDispatch}
          onSnippet={onSnippet}
          onSketch={onSketch}
          onEditor={onEditor}
          onGoal={() => {
            setPopup(null);
            onGoal(bot);
          }}
          planActive={Boolean(settings.planMode || permission === "plan")}
          onPlan={() =>
            save({ planMode: !(settings.planMode || permission === "plan") })
          }
          selected={selectedExtensions[bot.id] || []}
          onNative={(item) => {
            onNative(
              bot,
              item,
              actions?.maxExtensions ?? (account?.provider === "codex" ? 32 : 1),
              Boolean(popup?.skillsOnly),
            );
            setPopup(null);
          }}
        />
      </ToolPopover>
      <ToolPopover
        {...shared}
        id="permission"
        label={tr("更改权限", "Change permissions")}
        placement="permission"
        className={`permission-tool mode-${permission}`}
        trigger={permissionLabel(permission, account?.provider, tr)}
      >
        <ApprovalMenu
          modes={actionCatalog.hasPermissionDefault ? ["inherit", ...menuModes] : menuModes}
          provider={account?.provider}
          value={actionCatalog.hasPermissionDefault && settings.permission == null ? "inherit" : permission}
          busy={busy}
          memberPicker={groupPicker}
          onChoose={(mode) => save({ permission: mode === "inherit" ? null : mode })}
          catalogError={actionCatalog.error || actions?.note}
          retry={actionCatalog.retry}
          onLearn={() => {
            setPopup(null);
            setDetail("permissions");
          }}
        />
      </ToolPopover>
      {detail === "permissions" &&
        createPortal(
          <Modal title={tr("操作批准", "Approval mode")} onClose={() => setDetail(null)}>
            <ApprovalDetails
              modes={modes}
              provider={account?.provider}
              busy={busy}
              onReadOnly={
                codex && modes.includes("read-only")
                  ? async () => {
                      await save({ permission: "read-only" });
                      setDetail(null);
                    }
                  : null
              }
            />
          </Modal>,
          document.body,
        )}
      {children}
      <div className="composer-trailing">
        <ToolPopover
          {...shared}
          id="speed"
          label={tr("Token 输出速度", "Token output speed")}
          inspect
          trailing
          className="ring-tool speed-tool"
          trigger={<SpeedGauge value={metrics?.tokensPerSecond ?? null} />}
        >
          <h3>{tr("Token 输出速度", "Token output speed")}</h3>
          {groupPicker}
          <MetricRow label={tr("本轮速度", "Turn speed")} value={metricValue(metrics?.tokensPerSecond, " tok/s")} />
          <MetricRow label={tr("会话均速", "Chat average")} value={metricValue(lastMetrics?.sessionTokensPerSecond, " tok/s")} />
        </ToolPopover>
        <ToolPopover
          {...shared}
          id="cache"
          label={tr("缓存命中率", "Cache hit rate")}
          inspect
          trailing
          className="ring-tool cache-tool"
          trigger={<CacheRing value={metrics?.cacheHitPercent ?? null} />}
        >
          <h3>{tr("缓存命中率", "Cache hit rate")}</h3>
          {groupPicker}
          <MetricRow label={tr("本轮命中率", "Turn hit rate")} value={metricValue(metrics?.cacheHitPercent, "%")} />
          <MetricRow label={tr("会话累计", "Chat total")} value={metricValue(lastMetrics?.sessionCacheHitPercent, "%")} />
        </ToolPopover>
        <ToolPopover
          {...shared}
          id="context"
          label={tr("上下文使用情况", "Context usage")}
          inspect
          trailing
          className="ring-tool"
          trigger={<Ring values={[contextPercent(usage)]} />}
        >
          <h3>{tr("背景信息窗口：", "Context window:")}</h3>
          {groupPicker}
          <ContextDetails usage={usage} exact={!!popup?.pinned} />
        </ToolPopover>
        <ToolPopover
          {...shared}
          id="quota"
          label={tr("模型剩余额度", "Remaining model quota")}
          inspect
          trailing
          className="ring-tool quota-tool"
          trigger={<Ring values={ringValues.length ? ringValues : [null]} />}
        >
          <h3>{tr("模型剩余额度", "Remaining model quota")}</h3>
          {groupPicker}
          {([[tr("5 小时", "5 hours"), short], [tr("每周", "Weekly"), week]] as const).map(([label, period]) => {
            const percent = remaining(period);
            const formatted = metricValue(percent, "%");
            const resetTime = displayTime(period?.resetsAt, tr);
            return (
              <QuotaMetricRow key={label} label={label}
                value={percent == null ? "—" : tr(`剩余 ${formatted}`, `${formatted} remaining`)}
                resetLabel={resetTime ? tr(`重置于 ${resetTime}`, `Resets at ${resetTime}`) : null}
              />
            );
          })}
          {!windows.length && quotaRequest?.key === requestKey && quotaRequest.loading && (
            <p role="status">{tr("正在读取额度…", "Loading quota…")}</p>
          )}
          {!windows.length && quotaRequest?.key === requestKey && quotaRequest.error && (
            <p role="status" title={quotaRequest.error}>{tr("额度读取失败", "Couldn’t read quota")}</p>
          )}
        </ToolPopover>
        <ToolPopover
          {...shared}
          id="model"
          label={tr("更换模型和思考强度", "Change model and reasoning effort")}
          hint={levels.length || effortLabel ? tr("选择推理强度", "Select reasoning effort") : tr("选择模型", "Select model")}
          shortcut={modelShortcut ? "Control+Shift+M" : undefined}
          trailing
          alignToTrigger
          className="model-tool"
          trigger={
            <>
              {isGroup && <span className="target-name">{bot.name} · </span>}
              <span className="model-name">{modelLabel}</span>
              {effortLabel && (
                <span className="effort-name" data-maximum={maximum || undefined}>{effortLabel}</span>
              )}
            </>
          }
        >
          {groupPicker}
          <NativeModelPicker
            key={bot.id}
            provider={account?.provider}
            model={model}
            effort={effort}
            catalog={catalog}
            loading={loading}
            busy={busy}
            refresh={refresh}
            onChange={(patch) => save(patch, false)}
            onReset={() => save({ model: null, effort: null }, false)}
            resetDisabled={settings.model == null && settings.effort == null}
          />
        </ToolPopover>
      </div>
    </>
  );
}
