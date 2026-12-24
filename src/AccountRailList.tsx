import React, { useCallback, useLayoutEffect, useRef } from "react";
import { UsageIcon } from "./provider-accounts/UsageIcon";
import { Ring } from "./UsageRing";

interface AccountRailListProps {
  rows: {id: string, current?: boolean, label: string, provider: string, values: (number | null)[]}[];
  language: string;
  inspected?: string;
  onInspect: (button: HTMLButtonElement | null, pointer?: boolean) => void;
  onRange: (first: number, last: number) => void;
  onReturn: () => void;
  detailId: string;
}

export const rowPitch = 48;
export const railPadding = 8;

export function AccountRailList({ rows, language, inspected, onInspect, onRange, onReturn, detailId }: AccountRailListProps) {
  const list = useRef<HTMLDivElement>(null);
  const reportRange = useCallback(() => {
    const node = list.current;
    if (!node) return;
    // The first account sits at the bottom next to the avatar.
    const offset = Math.max(0, -node.scrollTop);
    const first = Math.floor(offset / rowPitch);
    const last = Math.min(rows.length - 1, Math.ceil((offset + node.clientHeight - railPadding) / rowPitch) - 1);
    onRange(first, Math.max(first, last));
  }, [rows.length, onRange]);
  useLayoutEffect(() => {
    const observer = new ResizeObserver(reportRange);
    if (list.current) observer.observe(list.current);
    return () => observer.disconnect();
  }, [reportRange]);
  function keyboard(event: React.KeyboardEvent<HTMLDivElement>) {
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    const nodes = [...event.currentTarget.querySelectorAll("button")];
    const index = nodes.findIndex(node => node === event.target);
    const next = event.key === "Home" ? 0 : event.key === "End" ? nodes.length - 1 :
      index + (event.key === "ArrowUp" ? 1 : -1);
    event.preventDefault();
    if (next < 0) onReturn();
    else nodes[Math.min(next, nodes.length - 1)]?.focus();
  }
  return <div className="account-usage-fan" ref={list} role="group" aria-label={language === "en" ? "Account usage" : "账号用量"}
    onKeyDown={keyboard} onScroll={event => {
      reportRange();
      const current = event.currentTarget.querySelector<HTMLButtonElement>(".account-fan-item:hover, .account-fan-item:focus-visible");
      const bounds = current?.getBoundingClientRect();
      const viewport = event.currentTarget.getBoundingClientRect();
      onInspect(bounds && bounds.bottom > viewport.top && bounds.top < viewport.bottom ? current : null);
    }}>
    {rows.map(row => <button type="button" key={row.id} data-account-id={row.id} data-current={row.current || undefined}
      className="account-fan-item quota-tool" aria-label={row.label}
      data-inspected={row.id === inspected || undefined} aria-describedby={row.id === inspected ? detailId : undefined}
      onFocus={e => onInspect(e.currentTarget)} onPointerEnter={e => onInspect(e.currentTarget, true)}
      onClick={e => onInspect(e.currentTarget)}>
      <Ring values={row.values} aroundMark/>
      <UsageIcon icon={row.provider}/>
    </button>)}
  </div>;
}
