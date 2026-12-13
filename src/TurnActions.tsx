import type { Task } from "./model.ts";
import React, { useId, useState } from "react";
import { ChartNoAxesColumnIncreasing, Split } from "lucide-react";
import { useLanguage } from "./preferences";

const missing = "—";
const tokenCount = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });
const seconds = (ms?: number) => ms != null && Number.isFinite(ms) && ms >= 0 ? (ms / 1000).toFixed(1) + "s" : missing;

function TurnPopover({ label, icon: Icon, tooltip = false, children }: {label: string, icon: import("lucide-react").LucideIcon, tooltip?: boolean, children: React.ReactNode}) {
  const id = useId();
  const [open, setOpen] = useState(false);
  return <div className="turn-action">
    <button type="button" className="codex-action-icon" interestfor={id}
      aria-label={label} aria-describedby={tooltip ? id : undefined} aria-controls={tooltip ? undefined : id}>
      <Icon size={14} aria-hidden="true" />
    </button>
    <div id={id} popover="hint" role={tooltip ? "tooltip" : "group"} aria-label={label}
      onBeforeToggle={event => setOpen(event.nativeEvent.newState === "open")}
      className={`turn-popover ${tooltip ? "turn-stats" : "turn-fork"}`}>
      {open && children}
    </div>
  </div>;
}

function TurnStatistics({ task, title }: {task?: Task | null, title: string}) {
  const tr = useLanguage();
  const stats = task?.turnStats || {};
  const elapsedMs = Date.parse(task?.completedAt || "") - Date.parse(task?.startedAt || "");
  const { inputTokens, outputTokens, cacheHitPercent, costUsd } = stats;
  let tokens = missing;
  if (Number.isFinite(inputTokens) || Number.isFinite(outputTokens)) {
    const count = (value?: number) => value != null && Number.isFinite(value) ? tokenCount.format(value) : missing;
    tokens = `${count(inputTokens)} ↑ · ${count(outputTokens)} ↓`;
  } else if (task?.totalTokens != null && Number.isFinite(task.totalTokens)) {
    const total = tokenCount.format(task.totalTokens);
    tokens = tr("共 " + total, total + " total");
  }
  const rows = [
    ["Model", stats.model || task?.runSettings?.model || missing],
    ["Elapsed", seconds(elapsedMs)],
    ["Model time", seconds(stats.modelTimeMs)],
    ["TTFT", seconds(stats.ttftMs)],
    ["Steps", stats.steps ?? missing],
    ["Tokens", tokens],
    ["Cache", Number.isFinite(cacheHitPercent) ? cacheHitPercent + "%" : missing],
    ["Cost", costUsd != null && Number.isFinite(costUsd) ? "$" + costUsd.toFixed(3) : missing],
  ];
  return <>
    <strong>{title}</strong>
    <dl>{rows.map(([label, value]) => <div key={label}>
      <dt>{label}</dt><dd className={label === "Cache" && (cacheHitPercent ?? 0) > 0 ? "has-cache" : undefined}>{value}</dd>
    </div>)}</dl>
  </>;
}

export function TurnActions({ task, onFork }: {task?: Task | null, onFork?: (newWorktree: boolean) => void}) {
  const tr = useLanguage();
  const statsLabel = tr("回合统计", "Turn statistics");
  function branch(event: React.MouseEvent<HTMLButtonElement>, newWorktree: boolean) {
    event.currentTarget.closest<HTMLElement>("[popover]")?.hidePopover();
    onFork?.(newWorktree);
  }
  return <>
    {onFork && <TurnPopover label={tr("从此回合分叉", "Fork from this turn")} icon={Split}>
      <button type="button" onClick={event => branch(event, false)}>{tr("在同一工作树中创建聊天分支", "Branch in this worktree")}</button>
      <button type="button" onClick={event => branch(event, true)}>{tr("在新工作树中创建聊天分支", "Branch in a new worktree")}</button>
    </TurnPopover>}
    <TurnPopover label={statsLabel} icon={ChartNoAxesColumnIncreasing} tooltip>
      <TurnStatistics task={task} title={statsLabel} />
    </TurnPopover>
  </>;
}
