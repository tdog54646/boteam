import React, { useId } from "react";
import "./quota-metric-row.css";

const rowSelector = ".quota-metric-row";

function showReset(row: Element | null, panel: Element | null) {
  const tip = row?.querySelector<HTMLElement>(".quota-reset-tip");
  if (tip) {
    // Native hint popovers are mutually exclusive and escape ancestor clipping.
    if (!tip.matches(":popover-open")) tip.showPopover();
  } else {
    panel?.querySelector<HTMLElement>(".quota-reset-tip:popover-open")?.hidePopover();
  }
}

export function QuotaMetricRow({ label, value, resetLabel }: {label: string; value: string; resetLabel?: string | null}) {
  const id = useId();
  const anchor = "--quota-reset-" + id.replace(/[^\w-]/g, "");
  function panel(row: HTMLElement) { return row.closest(".composer-popover") || row.parentElement; }
  function show(event: React.SyntheticEvent<HTMLDivElement>) { showReset(event.currentTarget, panel(event.currentTarget)); }
  function pointer(event: React.PointerEvent<HTMLDivElement>) {
    if (event.pointerType !== "touch") show(event);
  }
  function restore(event: React.SyntheticEvent<HTMLDivElement>, selector: string) {
    const group = panel(event.currentTarget);
    if (group) showReset(group.querySelector(rowSelector + selector), group);
  }
  function moveFocus(event: React.KeyboardEvent<HTMLDivElement>) {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const group = panel(event.currentTarget);
    if (!group) return;
    const rows = [...group.querySelectorAll<HTMLElement>(rowSelector + '[tabindex="0"]')];
    const next = rows.indexOf(event.currentTarget) + (event.key === "ArrowDown" ? 1 : -1);
    if (!rows[next]) return;
    event.preventDefault();
    rows[next].focus();
  }
  return <div className="composer-metric-row quota-metric-row" role={resetLabel ? "group" : undefined}
    aria-label={resetLabel ? label + " " + value : undefined} aria-describedby={resetLabel ? id : undefined}
    tabIndex={resetLabel ? 0 : undefined} data-popover-focus={resetLabel ? true : undefined}
    style={resetLabel ? { anchorName: anchor } : undefined}
    onPointerEnter={pointer} onPointerMove={pointer} onPointerLeave={e => restore(e, ":focus-visible")}
    onFocus={show} onBlur={e => restore(e, ":hover")} onClick={show} onKeyDown={moveFocus}>
    <span>{label}</span><strong>{value}</strong>
    {resetLabel && <span id={id} role="tooltip" popover="hint" className="quota-reset-tip" style={{ positionAnchor: anchor }}>
      <span>{resetLabel}</span>
    </span>}
  </div>;
}
