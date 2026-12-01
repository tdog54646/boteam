import React, { useLayoutEffect, useRef } from "react";
import { ProviderIcon } from "./ui";
import { Ring } from "./UsageRing";

export const rowPitch = 48;
export const railPadding = 8;

export function AccountRailList({ rows, language, inspected, onInspect, onRange, onReturn, detailId }) {
  const list = useRef(null);
  function reportRange() {
    const node = list.current;
    // The first account sits at the bottom next to the avatar.
    const offset = Math.max(0, -node.scrollTop);
    const first = Math.floor(offset / rowPitch);
    const last = Math.min(rows.length - 1, Math.ceil((offset + node.clientHeight - railPadding) / rowPitch) - 1);
    onRange(first, Math.max(first, last));
  }
  useLayoutEffect(() => {
    const observer = new ResizeObserver(reportRange);
    observer.observe(list.current);
    return () => observer.disconnect();
  }, [rows.length, onRange]);
  function keyboard(event) {
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    const nodes = [...list.current.children];
    const index = nodes.indexOf(event.target);
    const next = event.key === "Home" ? 0 : event.key === "End" ? nodes.length - 1 :
      index + (event.key === "ArrowUp" ? 1 : -1);
    event.preventDefault();
    if (next < 0) onReturn();
    else nodes[Math.min(next, nodes.length - 1)].focus();
  }
  return <div className="account-usage-fan" ref={list} role="group" aria-label={language === "en" ? "Account usage" : "账号用量"}
    onKeyDown={keyboard} onScroll={() => {
      reportRange();
      const current = list.current.querySelector(".account-fan-item:hover, .account-fan-item:focus-visible");
      const bounds = current?.getBoundingClientRect();
      const viewport = list.current.getBoundingClientRect();
      onInspect(bounds && bounds.bottom > viewport.top && bounds.top < viewport.bottom ? current : null);
    }}>
    {rows.map(row => <button type="button" key={row.id} data-account-id={row.id}
      className="account-fan-item quota-tool" aria-label={row.label}
      data-inspected={row.id === inspected || undefined} aria-describedby={row.id === inspected ? detailId : undefined}
      onFocus={e => onInspect(e.currentTarget)} onPointerEnter={e => onInspect(e.currentTarget, true)}
      onClick={e => onInspect(e.currentTarget)}>
      <Ring values={row.values} aroundMark/>
      <ProviderIcon provider={row.provider}/>
    </button>)}
  </div>;
}
