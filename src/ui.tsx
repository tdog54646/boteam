import type { Account, AccountIdentity, Labels, Participant } from "./model.ts";
import { agentCatalog } from "../shared/agent-catalog.mts";
import { useLanguage } from "./preferences";
import React, { useEffect, useRef } from "react";
import "../assets/providers/provider-icons.css";
import {
  Check,
  ChevronDown,
  CircleAlert,
  Command,
  LoaderCircle,
  X,
} from "lucide-react";

type ButtonIcon = React.ComponentType<{size: number, strokeWidth?: number}>;
interface ButtonProps extends React.ComponentProps<"button"> {
  icon?: ButtonIcon;
  busy?: boolean;
  variant?: string;
}
interface ModalProps extends React.PropsWithChildren {
  title: string;
  subtitle?: React.ReactNode;
  headerAction?: React.ReactNode;
  onClose: () => void;
  wide?: boolean;
  className?: string;
}
interface MemberListProps {
  bots: Participant[];
  accounts: Account[];
  selected: string[];
  setSelected: (ids: string[]) => void;
  multi?: boolean;
  autoFocusFirst?: boolean;
}

export const providers = Object.fromEntries(agentCatalog.map(agent => [agent.id, agent.label]));
export const managedProviders = Object.fromEntries(
  agentCatalog.filter(agent => agent.managedLogin).map(agent => [agent.id, agent.label]),
);
const iconAssets = import.meta.glob<string>("../assets/providers/*.{png,svg}", {
  eager: true,
  query: "?url",
  import: "default",
});
const providerIcons = new Map(Object.entries(iconAssets).map(([path, url]) => [
  path.split("/").at(-1)!.split(".")[0], url,
]));
const sharedProviderIcons = new Map([
  ["claude-agent-teams", "claude"],
  ["opencode2", "opencode"],
  ["qoder-cn", "qoder"],
]);
export const providerName = (provider?: string) =>
  providers[provider || ""] || provider || "原生工具";
export const identityLabel = (account?: AccountIdentity) =>
  (account?.email && [account.email,account.organization].filter(Boolean).join(" · ")) ||
  (account?.identity?.startsWith("agy-cloud:") && (account.organization || "Gemini API")) ||
  (account?.identity?.startsWith("profile:") && (account.organization || providerName(account.provider))) ||
  (account?.gatewayUrl && account.name) ||
  (account?.loginState === "native" && providerName(account.provider) + " CLI") ||
  (account?.identity?.startsWith("source:")
    ? "本机配置 · 身份待核实"
    : account?.identity) ||
  "身份待核实";
export const accountLabel = (account?: AccountIdentity) =>
  account?.note || identityLabel(account);
export const needsAntigravityBinding = (account?: AccountIdentity) =>
  account?.provider === "antigravity" &&
  account.status === "blocked" &&
  account.identity?.startsWith("source:");
export const errorText = (error: unknown) =>
  (error != null && typeof error === "object" && "message" in error && typeof error.message === "string" && error.message || String(error)).replace(
    /^Error invoking remote method '[^']+':\s*(Error:\s*)?/,
    "",
  );
const statusNames: Labels = {
  ready: ["可运行", "Ready"],
  login: ["需要登录", "Sign-in required"],
  missing: ["未安装", "Not installed"],
  blocked: ["执行受限", "Restricted"],
};

export function ShortcutSymbol({ size = 16, ...props }: React.SVGProps<SVGSVGElement> & {size?: number}) {
  return <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true" {...props}>
    <rect x="2.15" y="2.65" width="11.7" height="10.7" rx="2.3" stroke="currentColor" strokeWidth="1.35"/>
    <path d="M9.1 4.65 5.65 8.45h2.12l-.85 2.9 3.47-4.17H8.35l.75-2.53Z" fill="currentColor"/>
  </svg>;
}

export function Brand() {
  return (
    <span className="brand">
      <span className="brand-mark" aria-hidden="true">
        <i />
        <i />
        <i />
      </span>
      BoTeam
    </span>
  );
}
export function ProviderIcon({ provider, size = "normal" }: {provider?: string, size?: string}) {
  const src = providerIcons.get(sharedProviderIcons.get(provider || "") ?? provider ?? "");
  return (
    <span className={`provider-icon ${provider || "unknown"} ${size}`} aria-hidden="true">
      {src ? <img src={src} alt="" draggable={false} /> : <Command />}
    </span>
  );
}
export function Status({ status, label }: {status: string, label?: string}) {
  const tr = useLanguage();
  return (
    <span className={`status ${status || "unknown"}`}>
      <i />
      {label || tr(...(statusNames[status] || ["待核实", "Unverified"]))}
    </span>
  );
}
export function Spinner({ size = 15 }) {
  return <LoaderCircle size={size} className="spin" aria-hidden="true" />;
}
export function Button({
  children,
  icon: Icon,
  busy = false,
  variant = "secondary",
  className = "",
  ...props
}: ButtonProps) {
  return (
    <button
      type="button"
      {...props}
      disabled={props.disabled || busy}
      className={`btn ${variant} ${className}`}
    >
      {busy ? <Spinner /> : Icon && <Icon size={15} />} {children}
    </button>
  );
}
export function IconButton({ label, icon: Icon, ...props }: React.ComponentProps<"button"> & {label: string, icon: ButtonIcon}) {
  return (
    <button
      type="button"
      {...props}
      className={`icon-btn ${props.className || ""}`}
      title={label}
      aria-label={label}
    >
      <Icon size={17} strokeWidth={1.7} />
    </button>
  );
}
export function Notice({ children }: React.PropsWithChildren) {
  return children ? (
    <div className="notice" role="alert">
      <CircleAlert size={16} />
      <span>{children}</span>
    </div>
  ) : null;
}
export function Modal({ title, subtitle, headerAction, children, onClose, wide = false, className = "" }: ModalProps) {
  const tr = useLanguage();
  const ref = useRef<HTMLElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    const previous = document.activeElement;
    const node = ref.current!;
    const selector =
      'button:enabled, input:enabled, select:enabled, textarea:enabled, [tabindex="0"]';
    (
      node.querySelector<HTMLElement>("[data-autofocus]") || node.querySelector<HTMLElement>(selector)
    )?.focus();
    function onKey(event: KeyboardEvent) {
      if (event.key === "Escape") {
        event.stopPropagation();
        closeRef.current();
      }
      if (event.key === "Tab") {
        const items = [...node.querySelectorAll<HTMLElement>(selector)].filter(
          (el) => el.offsetParent !== null,
        );
        const first = items[0], last = items.at(-1);
        if (!first || !last) return;
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last.focus();
        }
        if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first.focus();
        }
      }
    }
    function onLostFocusKey(event: KeyboardEvent) {
      // A step may replace the focused submit button while this dialog stays mounted.
      if (event.target !== document.body || [...document.querySelectorAll('[aria-modal="true"]')].at(-1) !== node) return;
      if (event.key === "Escape") onKey(event);
      else if (event.key === "Tab") {
        event.preventDefault();
        const items = [...node.querySelectorAll<HTMLElement>(selector)].filter(el=>el.offsetParent !== null);
        (event.shiftKey ? items.at(-1) : items[0])?.focus();
      }
    }
    node.addEventListener("keydown", onKey);
    document.addEventListener("keydown", onLostFocusKey);
    return () => {
      node.removeEventListener("keydown", onKey);
      document.removeEventListener("keydown", onLostFocusKey);
      if (previous instanceof HTMLElement) previous.focus();
    };
  }, []);
  return (
    <div
      className="modal-veil"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <section
        className={`modal ${wide ? "wide" : ""} ${className}`.trim()}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        ref={ref}
      >
        <header className="modal-header">
          <div>
            <h2>{title}</h2>
            {subtitle && <p>{subtitle}</p>}
          </div>
          {headerAction}
          <IconButton icon={X} label={tr("关闭", "Close")} onClick={onClose} />
        </header>
        {children}
      </section>
    </div>
  );
}
export function Field({ label, children, hint }: React.PropsWithChildren<{label: React.ReactNode, hint?: React.ReactNode}>) {
  return (
    <div className="field">
      <label>
        <span className="field-label">{label}</span>
        {children}
      </label>
      {hint && <span className="field-hint">{hint}</span>}
    </div>
  );
}
export function Select({ children, ...props }: React.ComponentProps<"select">) {
  return (
    <span className="select-wrap">
      <select {...props}>{children}</select>
      <ChevronDown size={15} />
    </span>
  );
}
export function MemberList({
  bots,
  accounts,
  selected,
  setSelected,
  multi = true,
  autoFocusFirst = false,
}: MemberListProps) {
  return (
    <div className="member-list">
      {bots.map((bot, index) => {
        const account = accounts.find((x) => x.id === bot.accountId);
        const active = selected.includes(bot.id);
        return (
          <button
            key={bot.id}
            type="button"
            data-autofocus={(autoFocusFirst && index === 0) || undefined}
            aria-pressed={active}
            className={`member-row ${active ? "selected" : ""}`}
            onClick={() =>
              setSelected(
                multi
                  ? active
                    ? selected.filter((id) => id !== bot.id)
                    : [...selected, bot.id]
                  : [bot.id],
              )
            }
          >
            <ProviderIcon provider={bot.provider || account?.provider} />
            <span className="row-copy">
              <strong>{bot.name}</strong>
              <small>
                {providerName(bot.provider || account?.provider)} · {bot.computer || accountLabel(account)}
                {account?.note ? ` · ${identityLabel(account)}` : ""}
              </small>
            </span>
            <span
              className={`custom-check ${multi ? "" : "radio"} ${active ? "checked" : ""}`}
            >
              {active && <Check size={12} />}
            </span>
          </button>
        );
      })}
    </div>
  );
}

// A new Suspense fallback can hold a locally loaded panel for another 300 ms.
// Publish each view as soon as the import resolves and reuse it on later opens.
export function lazyView<Key extends string, Module extends Record<Key, React.JSXElementConstructor<never>>>(
  load: () => Promise<Module>,
  name: Key,
) {
  type Props = Module[Key] extends React.JSXElementConstructor<infer P> ? P & object : never;
  type Result = { View?: React.ComponentType<Props>, error?: string };
  let cached: Result | undefined;
  let pending: Promise<Result> | undefined;
  function preload() {
    return pending ??= load().then(module => {
      if (!module[name]) throw new Error(`Missing view ${name}`);
      cached = { View: module[name] as React.ComponentType<Props> };
      return cached;
    }).catch((reason: unknown) => {
      pending = undefined;
      return { error: errorText(reason) || name };
    });
  }
  function DeferredView(props: Props) {
    const tr = useLanguage();
    const [{ View, error }, setResult] = React.useState<Result>(() => cached || {});
    useEffect(() => {
      if (View || error) return;
      let current = true;
      preload().then(result => { if (current) setResult(result); });
      return () => { current = false; };
    }, [View, error]);
    if (View) return <View {...props} />;
    if (error) return <Notice>{error} <Button onClick={() => setResult({})}>{tr("重试", "Try again")}</Button></Notice>;
    return <div className="startup"><Spinner /></div>;
  }
  DeferredView.preload = preload;
  return DeferredView;
}
