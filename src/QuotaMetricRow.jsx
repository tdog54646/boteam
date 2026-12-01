import React, { useId } from "react";
import "./quota-metric-row.css";

const rowSelector = ".quota-metric-row";

function showReset(row, panel) {
  const tip = row?.querySelector(".quota-reset-tip");
  if (tip) {
    // Native hint popovers are mutually exclusive and escape ancestor clipping.
    if (!tip.matches(":popover-open")) tip.showPopover();
  } else {
    panel?.querySelector(".quota-reset-tip:popover-open")?.hidePopover();
  }
}

export function QuotaMetricRow({ label, value, resetLabel }) {
  const id = useId();
  const anchor = "--quota-reset-" + id.replace(/[^\w-]/g, "");
  function panel(row) { return row.closest(".composer-popover") || row.parentElement; }
  function show(event) { showReset(event.currentTarget, panel(event.currentTarget)); }
  function pointer(event) {
    if (event.pointerType !== "touch") show(event);
  }
  function restore(event, selector) {
    const group = panel(event.currentTarget);
    showReset(group.querySelector(rowSelector + selector), group);
  }
  function moveFocus(event) {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const rows = [...panel(event.currentTarget).querySelectorAll(rowSelector + '[tabindex="0"]')];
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
