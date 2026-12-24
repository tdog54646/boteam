import type { AccountRailProps, Quota, QuotaWindow, Timer, Translate } from "./model.ts";
import React, { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { isSystemAccount } from "../shared/auth-errors.mts";
import { usageDirectory } from "../shared/provider-usage.mts";
import { AccountRailList, railPadding, rowPitch } from "./AccountRailList";
import { accountRailQuotaReadings, onQuotaReset, subscribedRailAccounts } from "./accountRailQuotas";
import { ProfileAvatar } from "./ProfileAvatar";
import { useFanQuotas, useFanServices } from "./useFanQuotas";
import { usePreferences } from "./preferences";
import { accountLabel, providerName } from "./ui";
import "./account-usage-fan.css";

interface AccountWindow extends QuotaWindow {
  updated: number;
  model: string;
}
interface UsageFanProps extends AccountRailProps {
  user: string;
  menuOpen: boolean;
  onProfileClick: React.MouseEventHandler<HTMLButtonElement>;
  settingsButton: React.ReactNode;
}

function liveWindows(quotas: Quota[], now: number) {
  const accounts = new Map<string, Map<number, AccountWindow>>();
  let nextReset = Infinity;
  for (const reading of quotas) {
    for (const window of reading.windows) {
      if (window.resetsAt != null && window.resetsAt <= now) continue;
      if (!Number.isFinite(window.remainingPercent) || window.remainingPercent < 0 || window.remainingPercent > 100) continue;
      nextReset = Math.min(nextReset, window.resetsAt ?? Infinity);
      if (!accounts.has(reading.accountId)) accounts.set(reading.accountId, new Map());
      const periods = accounts.get(reading.accountId)!;
      const old = periods.get(window.minutes);
      // Prefer the shared account limit. If the CLI only exposes per-model limits,
      // surface the tightest known window and identify its model in the detail.
      const shared = !reading.model || reading.scope === "account" || window.shared === true;
      const updated = Date.parse(reading.updatedAt) || 0;
      const preferred = shared ? !old?.shared || updated > old.updated :
        !old?.shared && !!old && window.remainingPercent < old.remainingPercent;
      if (!old || preferred) {
        periods.set(window.minutes, { ...window, shared, updated, model: shared ? "" : reading.model });
      }
    }
  }
  return { accounts, nextReset };
}

interface FanRow {
  id: string;
  provider: string;
  label: string;
  name: string;
  subtitle: string;
  current?: boolean;
  values: (number|null)[];
  windows: (QuotaWindow & {model?:string})[];
  tokens?: number;
  balances?: string[];
}

function remainingLabel(minutes:number,t:Translate) {
  if (minutes === 43200) return t("每月剩余","Monthly remaining");
  if (minutes === 10080) return t("每周剩余","Weekly remaining");
  if (minutes === 1440) return t("每日剩余","Daily remaining");
  if (!minutes) return t("剩余额度","Remaining quota");
  return minutes%60 === 0 ? t(minutes/60+" 小时剩余",minutes/60+"-hour remaining") :
    t(minutes+" 分钟剩余",minutes+"-minute remaining");
}

function AccountDetail({ id, account, loading, x, y }: {id: string, account: FanRow, loading: boolean, x: number, y: number}) {
  const { t, language } = usePreferences();
  const {tokens,windows,balances} = account;
  const number = new Intl.NumberFormat(language, { maximumFractionDigits: 1 });
  const gemini = account.provider === "antigravity";
  const tip = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const node = tip.current!;
    function place() {
      node.style.top = Math.max(5, Math.min(y - node.offsetHeight / 2, window.innerHeight - node.offsetHeight - 5)) + "px";
    }
    place();
    const observer = new ResizeObserver(place);
    observer.observe(node);
    return () => observer.disconnect();
  }, [y]);
  return <div ref={tip} role="tooltip" id={id} className="account-fan-detail" style={{ left: x }}>
    <strong className="account-fan-name">{account.name}</strong>
    <small className="account-fan-provider">{account.subtitle}</small>
    <dl>
      {windows.length ? windows.map((w,i) => <div key={w.minutes+"/"+i} className="account-fan-metric">
        <dt>{remainingLabel(w.minutes,t)}
          {(gemini || w.group || w.model || w.label) && <small>{w.group || w.label || (gemini ? "Gemini" : w.model)}</small>}
        </dt>
        <dd>{number.format(w.remainingPercent)}%</dd>
      </div>) : !balances?.length && <div className="account-fan-metric"><dt>{gemini ? t("Gemini 剩余额度", "Gemini quota") : t("剩余额度", "Remaining quota")}</dt>
        <dd>{loading ? t("读取中…", "Loading…") : t("未知", "Unknown")}</dd></div>}
      {balances?.map((value,i)=><div key={i} className="account-fan-metric"><dt>{t("余额","Balance")}</dt><dd>{value}</dd></div>)}
      {tokens !== undefined && <div className="account-fan-metric account-fan-tokens"><dt>{t("今日 Token", "Today's tokens")}</dt>
        <dd>{number.format(tokens)}</dd></div>}
    </dl>
  </div>;
}

export function AccountUsageFan({ providerAccounts, accounts: bindings = [], quotas = [], accountTokenUsage, invoke, user, menuOpen, onProfileClick, settingsButton }: UsageFanProps) {
  const { t, language } = usePreferences();
  const bottom = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const slot = useRef<HTMLDivElement>(null);
  const hoverTimer = useRef<Timer | undefined>(undefined);
  const detailTimer = useRef<Timer | undefined>(undefined);
  const detailId = useId();
  const [open, setOpen] = useState(false);
  const [inspection, setInspection] = useState<{id: string, y: number} | null>(null);
  const [range, setRange] = useState<[number, number]>([0, 5]);
  const [now, setNow] = useState(Date.now);
  const [lastReset, setLastReset] = useState(0);
  const [layout, setLayout] = useState({ right: 0, available: 0 });
  const accounts = useMemo(() => subscribedRailAccounts(bindings, now), [bindings, now]);
  const reports = useFanServices(open && !menuOpen && !!providerAccounts, invoke);
  const services = useMemo(() => reports.filter(r => r.updatedAt && r.updatedAt+300_000>now &&
    (r.balances?.length || r.windows.some(w=>!w.resetsAt || w.resetsAt>now))),[reports,now]);
  const visible = open && !menuOpen && accounts.length + services.length > 0;

  function clearInspection() {
    clearTimeout(detailTimer.current);
    setInspection(null);
  }
  const close = useCallback(() => {
    clearTimeout(hoverTimer.current);
    clearInspection();
    setOpen(false);
  }, []);
  function show() {
    clearTimeout(hoverTimer.current);
    if (menuOpen) return;
    if (!open && getComputedStyle(slot.current!).visibility === "hidden") {
      if (slot.current?.firstElementChild) slot.current.firstElementChild.scrollTop = 0;
    }
    if (!open) setNow(Date.now());
    setOpen(true);
  }
  function enterAvatar(event: React.PointerEvent) {
    clearTimeout(hoverTimer.current);
    clearInspection();
    if (event.pointerType === "touch" || menuOpen) return;
    // A quick pass skips the reveal. Re-entering mid-collapse reverses it immediately.
    if (getComputedStyle(slot.current!).visibility === "visible") show();
    else hoverTimer.current = setTimeout(show, 85);
  }
  function leave() {
    clearTimeout(hoverTimer.current);
    clearTimeout(detailTimer.current);
    hoverTimer.current = setTimeout(() => {
      if (!bottom.current?.matches(":hover") && !bottom.current?.querySelector(".account-usage-hub :focus-visible")) close();
    }, 150);
  }
  const inspect = useCallback((button: HTMLButtonElement | null, pointer = false) => {
    clearTimeout(detailTimer.current);
    if (!button) { setInspection(null); return; }
    const reveal = () => {
      if (!button.isConnected || !button.dataset.accountId || slot.current?.inert) return;
      const rect = button.getBoundingClientRect();
      setInspection({ id: button.dataset.accountId, y: rect.top + rect.height / 2 });
    };
    if (pointer) detailTimer.current = setTimeout(reveal, 80);
    else reveal();
  }, []);
  const onRange = useCallback((first: number, last: number) => {
    setRange(old => old[0] === first && old[1] === last ? old : [first, last]);
  }, []);

  useLayoutEffect(() => {
    const nav = bottom.current?.closest("nav");
    if (!nav) return;
    const measure = () => {
      const topLinks = nav.querySelectorAll(":scope > .workspace-destination");
      const lastLink = topLinks[topLinks.length - 1];
      const gear = bottom.current?.querySelector<HTMLElement>(".workspace-destination");
      if (!lastLink || !gear || !trigger.current) return;
      const available = Math.max(0, trigger.current.getBoundingClientRect().top - lastLink.getBoundingClientRect().bottom - gear.offsetHeight - 16);
      const right = nav.getBoundingClientRect().right;
      setLayout(old => old.available === available && old.right === right ? old : { available, right });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(nav);
    return () => observer.disconnect();
  }, []);
  useEffect(() => () => {
    clearTimeout(hoverTimer.current);
    clearTimeout(detailTimer.current);
  }, []);
  useEffect(() => {
    if (!visible) return;
    function outside(event: PointerEvent) {
      if (!(event.target instanceof Node) || !bottom.current?.contains(event.target)) close();
    }
    function escape(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      if (bottom.current?.contains(document.activeElement)) {
        trigger.current?.focus({ preventScroll: true });
        event.stopPropagation();
      }
      close();
    }
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("keydown", escape, true);
    window.addEventListener("blur", close);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("keydown", escape, true);
      window.removeEventListener("blur", close);
    };
  }, [visible, close]);

  const { accounts: readings, nextReset, selected } = useMemo(() => {
    const selected = accountRailQuotaReadings(accounts, quotas, now);
    return { ...liveWindows(selected, now), selected };
  }, [accounts, quotas, now]);
  const nextChange = Math.min(nextReset, ...accounts.map(account => account.nextExpiry),
    ...services.flatMap(r => [r.updatedAt! + 300_000,...r.windows.map(w => w.resetsAt && w.resetsAt>now ? w.resetsAt : Infinity)]));
  useEffect(() => {
    if (!visible) return;
    return onQuotaReset(nextChange, deadline => {
      setNow(Date.now());
      setLastReset(deadline);
    });
  }, [nextChange, visible]);
  const selectedAccounts = providerAccounts?.selected;
  const queue = accounts.slice(range[0], range[1] + 1)
    .filter(a => a.provider !== "claude" || providerAccounts?.claudeUsage !== false);
  const pending = useFanQuotas(visible, queue, selected, invoke, lastReset);
  const active = useMemo(() => new Set(bindings.filter(account => {
    const id = selectedAccounts?.[account.provider];
    return id ? account.id === id : isSystemAccount(account);
  }).map(account=>account.id)),[bindings,selectedAccounts]);
  const rows = useMemo(() => {
    const rows:FanRow[] = accounts.map(account => {
      const periods = readings.get(account.id);
      const values = [43200, 10080, 300].map(minutes => periods?.get(minutes)?.remainingPercent).filter((value): value is number => Number.isFinite(value));
      const current = account.bindingIds.some(id=>active.has(id));
      return { id: account.id, current, label: [accountLabel(account), account.note && account.email, providerName(account.provider), account.plan, current && t("当前使用","Current")].filter(Boolean).join(" · "),
        name:accountLabel(account), subtitle:[providerName(account.provider), account.plan, account.note && account.email].filter(Boolean).join(" · "),
        windows:[...(periods?.values() || [])].sort((a,b)=>b.minutes-a.minutes),
        tokens:account.bindingIds.reduce((total,id)=>total+(accountTokenUsage?.get(id)?.today ?? 0),0),
        provider: account.provider, values: values.length ? values : [null] };
    });
    for (const info of services) {
      const item = usageDirectory.find(entry => entry.id === info.provider);
      if (!item) continue;
      const windows = info.windows.filter(w => !w.resetsAt || w.resetsAt > now)
        .map(w => ({...w,remainingPercent:100-w.used})).sort((a,b)=>b.minutes-a.minutes);
      const name = info.login || item.name;
      const subtitle = [info.login && item.name, info.workspace, info.plan, t("仅用量","Usage only")].filter(Boolean).join(" · ");
      rows.push({id:"usage:"+info.provider, provider:item.icon, name, subtitle, label:name+" · "+subtitle,
        windows, balances:info.balances, values:windows.length ? windows.slice(0,3).map(w=>w.remainingPercent) : [null]});
    }
    return rows;
  }, [accounts, readings, active, t, services, accountTokenUsage, now]);

  const account = visible && inspection ? rows.find(a => a.id === inspection.id) : undefined;
  const height = rows.length ? Math.min(railPadding + rows.length * rowPitch, layout.available) : 0;
  return <div className="workspace-navigation-bottom" ref={bottom} data-accounts-open={visible || undefined}
    style={{ "--account-height": height + "px", "--account-duration": Math.round(Math.min(330, 175 + height * .32)) + "ms" }}
    onPointerEnter={() => clearTimeout(hoverTimer.current)} onPointerLeave={leave}
    onClickCapture={e => { if (e.target instanceof Element && e.target.closest(".workspace-destination")) close(); }}
    onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) close(); }}>
    {settingsButton}
    <div className="account-usage-hub">
      <button ref={trigger} type="button" className="user-menu-trigger" aria-label={user}
        aria-haspopup="menu" aria-expanded={menuOpen} onPointerEnter={enterAvatar}
        onPointerLeave={() => { if (!open) clearTimeout(hoverTimer.current); }}
        onFocus={e => { clearInspection(); if (e.currentTarget.matches(":focus-visible")) show(); }}
        onKeyDown={e => {
          if (!rows.length || menuOpen || !["ArrowUp", "ArrowRight"].includes(e.key)) return;
          e.preventDefault();
          show();
          requestAnimationFrame(() => slot.current?.querySelector("button")?.focus({ preventScroll: true }));
        }}
        onClick={e => { close(); onProfileClick(e); }}>
        <ProfileAvatar/>
      </button>
      <div ref={slot} className="account-rail-slot" inert={!visible} aria-hidden={!visible}>
        <AccountRailList rows={rows} language={language} inspected={account?.id} onInspect={inspect} onRange={onRange}
          onReturn={() => trigger.current?.focus()} detailId={detailId}/>
      </div>
      {account && inspection && <>
        <span aria-hidden="true" className="account-detail-crossing" style={{ left: layout.right, width: 4, top: inspection.y - 20, height: 40 }}/>
        <AccountDetail id={detailId} account={account}
          loading={pending.has(account.id)} x={layout.right + 4} y={inspection.y}/>
      </>}
    </div>
  </div>;
}
