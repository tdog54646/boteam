import type { Account, Participant, PickId, SlashCommand } from "./model.ts";
import { useLanguage } from "./preferences";
import React, {
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  AlarmClock, Brain, CalendarClock, ChevronRight, CircleGauge, CircleHelp, GitFork, GitPullRequest,
  Globe, Lightbulb, ListChecks, ListCollapse, MessageCirclePlus, MessagesSquare, Network, Paperclip,
  Plug, ShieldCheck, SquarePen, Target, Terminal, Workflow, type LucideIcon,
} from "lucide-react";
import {
  identityLabel,
  ProviderIcon,
  providerName,
  Spinner,
} from "./ui";
import "./composer-slash.css";

import type { useComposerActions } from "./useComposerActions";

interface SlashQuery {
  match: RegExpExecArray | null;
  target?: Participant | null;
  actions: ReturnType<typeof useComposerActions>;
  text: string;
  textarea: React.RefObject<HTMLTextAreaElement | null>;
  enabled: boolean;
  onSubmit: () => void;
}
interface SlashMenuProps extends Pick<SlashQuery, "target"> {
  slash: ReturnType<typeof useComposerSlash>;
  members: Participant[];
  accounts: Account[];
  isGroup: boolean;
  onTarget: PickId;
  onChoose: (command: SlashCommand) => void;
}

const icons: Record<string, LucideIcon> = {
  compact: ListCollapse,
  context: CircleGauge,
  extension: Workflow,
  goal: Target,
  mcp: Paperclip,
  model: Brain,
  permission: ShieldCheck,
  plan: Lightbulb,
  prompt: MessagesSquare,
  quota: CircleGauge,
  review: GitPullRequest,
  skills: Plug,
  unavailable: CircleHelp,
};

const commandIcons: Record<string, LucideIcon> = {
  browser: Globe,
  fork: GitFork,
  btw: MessageCirclePlus,
  compact: ListCollapse,
  goal: AlarmClock,
  "grill-me": ListChecks,
  new: SquarePen,
  plan: Lightbulb,
  schedule: CalendarClock,
  teamwork: Network,
};

export { slashToken } from "./composer/input";

export function useComposerSlash({ match, target, actions, text, textarea, enabled, onSubmit }: SlashQuery) {
  const name = match?.[1] ?? "";
  const hasArguments = Boolean(match?.[2]);
  const args = match?.[3]?.trim() || "";
  const [hidden, setHidden] = useState(false);
  const [active, setActive] = useState(0);
  const listId = useId();
  const ready = Boolean(match && target && (actions.data || actions.error));
  const error = ready && !actions.data && actions.error;
  const commands = ready ? actions.data?.slashCommands || [] : [];
  const exact = commands.find(
    (c) => c.name.toLowerCase() === name.toLowerCase(),
  );
  const query = name.toLowerCase();
  const rows = commands.filter((c) =>
    [c.name, c.title, c.description].some((s) =>
      s?.toLowerCase().includes(query),
    ),
  );
  if (exact && rows[0] !== exact)
    rows.unshift(...rows.splice(rows.indexOf(exact), 1));
  const index = target
    ? Math.min(active, Math.max(0, rows.length - 1))
    : active;
  const open = Boolean(enabled && match && !hidden && (!hasArguments || !target || !ready || error));
  const pending = useRef<{text: string; botId: string; scope: string} | null>(null);
  const submit = useEffectEvent(onSubmit);
  useEffect(() => {
    const request = pending.current;
    if (!request) return;
    if (text !== request.text || target?.id !== request.botId || actions.scope !== request.scope || error) {
      pending.current = null;
    } else if (ready) {
      pending.current = null;
      submit();
    }
  }, [text, target?.id, actions.scope, ready, error]);
  function dismiss() {
    pending.current = null;
    setHidden(true);
  }
  useEffect(() => {
    if (!open) return;
    function outside(event: PointerEvent) {
      if (event.target !== textarea.current &&
          (!(event.target instanceof Element) || !event.target.closest(".slash-menu"))) dismiss();
    }
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open, textarea]);
  return {
    listId,
    match,
    name,
    args,
    hasArguments,
    ready,
    exact,
    rows,
    index,
    setActive,
    error,
    note: ready && (actions.error || actions.data?.note),
    retry: actions.retry,
    open,
    dismiss,
    waitForCatalog() {
      if (target && !ready && name) pending.current = { text, botId: target.id, scope: actions.scope };
      if (error) actions.retry?.();
    },
    cancelPending() { pending.current = null; },
    reveal() {
      setHidden(false);
      setActive(0);
    },
  };
}

export function ComposerSlashMenu({
  slash,
  members,
  accounts,
  target,
  isGroup,
  onTarget,
  onChoose,
}: SlashMenuProps) {
  const tr = useLanguage();
  const box = useRef<HTMLDivElement>(null);
  const [placement, setPlacement] = useState<React.CSSProperties>({});
  useLayoutEffect(() => {
    const wrap = box.current?.closest(".composer-wrap");
    if (!wrap) return;
    const composer = wrap.querySelector(".composer");
    if (!composer) return;
    const area = wrap.closest(".home, .conversation");
    const measure = () => {
      const anchor = composer.getBoundingClientRect();
      const bounds = wrap.getBoundingClientRect();
      const visible = area?.getBoundingClientRect();
      const above = anchor.top - Math.max(0, visible?.top ?? 0);
      const below = Math.min(innerHeight, visible?.bottom ?? innerHeight) - anchor.bottom;
      const flip = above < 155 && below > above;
      setPlacement({
        ...(flip
          ? { top: anchor.bottom - bounds.top + 4 }
          : { bottom: bounds.bottom - anchor.top + 4 }),
        maxHeight: Math.min(
          320,
          Math.max(40, (flip ? below : above) - 12),
        ),
      });
    }
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(composer);
    if (area) observer.observe(area);
    area?.addEventListener("scroll", measure);
    window.addEventListener("resize", measure);
    return () => {
      observer.disconnect();
      area?.removeEventListener("scroll", measure);
      window.removeEventListener("resize", measure);
    };
  }, []);
  useLayoutEffect(() => {
    const nearest = { block: "nearest", container: "nearest" } as const;
    box.current
      ?.querySelector('[aria-selected="true"]')
      ?.scrollIntoView(nearest);
  }, [slash.index, slash.name, target?.id]);
  const accountFor = (bot: Participant) => accounts.find((a) => a.id === bot.accountId);
  const memberLabel = (bot: Participant) => {
    const a = accountFor(bot);
    return [bot.name, providerName(a?.provider), a?.note, identityLabel(a)]
      .filter(Boolean)
      .join(" · ");
  };
  const message = slash.note ||
    (!slash.ready
      ? tr("正在读取原生命令…", "Loading CLI commands…")
      : slash.rows.length
        ? ""
        : slash.name ? tr("没有匹配的命令", "No matching commands") : tr("当前原生工具未提供快捷命令", "This CLI did not provide any shortcuts"));
  return (
    <div
      ref={box}
      className="slash-menu"
      style={placement}
      aria-label={tr("原生快捷命令", "CLI shortcuts")}
    >
      {isGroup && target && (
        <label className="slash-member-select">
          <ProviderIcon provider={accountFor(target)?.provider} size="small" />
          <select
            aria-label={tr("命令接收人", "Command recipient")}
            value={target.id}
            onChange={(e) => onTarget(e.target.value)}
          >
            {members.map((bot) => (
              <option key={bot.id} value={bot.id}>
                {memberLabel(bot)}
              </option>
            ))}
          </select>
        </label>
      )}
      {!target && <div className="slash-caption">{tr("选择执行命令的群成员", "Choose a group member to run the command")}</div>}
      <div
        role="listbox"
        aria-label={target ? tr("快捷命令", "Shortcuts") : tr("命令接收人", "Command recipient")}
        id={slash.listId}
      >
        {!target &&
          members.map((bot, i) => (
            <button
              type="button"
              role="option"
              tabIndex={-1}
              id={slash.listId + "-" + i}
              key={bot.id}
              className="slash-row"
              aria-selected={i === slash.index}
              onMouseDown={(e) => e.preventDefault()}
              onMouseMove={() => slash.setActive(i)}
              onClick={() => onTarget(bot.id)}
            >
              <ProviderIcon provider={accountFor(bot)?.provider} size="small" />
              <span>{bot.name}</span>
              <small>{memberLabel(bot).slice(bot.name.length + 3)}</small>
              <ChevronRight size={13} />
            </button>
          ))}
        {target &&
          slash.rows.map((command, i) => {
            const Icon =
              commandIcons[command.name] || icons[command.action] || Terminal;
            return (
              <button
                type="button"
                role="option"
                tabIndex={-1}
                id={slash.listId + "-" + i}
                key={command.name}
                className="slash-row"
                aria-selected={i === slash.index}
                aria-disabled={command.action === "unavailable" || undefined}
                title={["/" + command.name, command.description, command.reason]
                  .filter(Boolean)
                  .join(" · ")}
                onMouseDown={(e) => e.preventDefault()}
                onMouseMove={() => slash.setActive(i)}
                onClick={() => onChoose(command)}
              >
                <Icon size={15} strokeWidth={1.7} />
                <span>{command.title || command.name}</span>
                <small>{command.reason || command.description}</small>
                {command.title && command.title !== command.name && (
                  <kbd>/{command.name}</kbd>
                )}
              </button>
            );
          })}
      </div>
      {target && message && (
        <div className="slash-status" role="status">
          {!slash.ready && <Spinner size={13} />}
          {message}
          {slash.note && slash.retry && (
            <button type="button" onClick={slash.retry}>
              {tr("重试", "Retry")}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
