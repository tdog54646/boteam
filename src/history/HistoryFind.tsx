import { useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, ChevronUp, List, Search, X } from "lucide-react";
import { useSearch } from "../workspace/useQuery";
import type { Invoke, Message } from "../model.ts";
import { textRange } from "../textRange";
import { IconButton } from "../ui";
import { useLanguage } from "../preferences";
import { messageMatches } from "../chatSearch";
import { shortcutFromEvent } from "../shortcuts";
import type { RevealMessage } from "./useMessageHistory";

interface Props {
  invoke: Invoke;
  chatId?: string;
  revision: number;
  messages: Message[];
  positions: number[];
  reveal: RevealMessage;
  stopFollowing: () => void;
  showAll?: () => void;
}
interface FindProps extends Props {
  requested: boolean;
  onOpened: () => void;
}

export function HistoryFind({requested, onOpened, ...props}: FindProps) {
  const [open, setOpen] = useState(false);
  const previous = useRef<HTMLElement | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const openFind = useEffectEvent(() => {
    if (input.current) { input.current.focus(); input.current.select(); }
    else {
      previous.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      setOpen(true);
    }
  });
  useEffect(() => {
    if (requested) { openFind(); onOpened(); }
  }, [requested, onOpened]);
  useEffect(() => {
    function find(event: KeyboardEvent) {
      if (event.defaultPrevented || shortcutFromEvent(event) !== "Mod+F" || event.repeat ||
          document.querySelector('[aria-modal="true"], dialog[open]')) return;
      if (event.target instanceof Element && event.target.closest(".workspace-panel, .wp-scroll, .xterm")) return;
      if (document.querySelector(".main[hidden]")) return;
      event.preventDefault();
      openFind();
    }
    // Document shortcuts, including a user-defined Mod+F, have priority.
    window.addEventListener("keydown", find);
    return () => window.removeEventListener("keydown", find);
  }, []);
  return open && <SearchBox {...props} input={input} close={() => {
    setOpen(false);
    previous.current?.focus({ preventScroll: true });
  }} />;
}

const highlightKey = "boteam-message-match";
function highlight(row: HTMLElement, term: string) {
  row.scrollIntoView({ block: "center" });
  const log = row.closest<HTMLElement>(".message-scroll");
  if (!log || !window.Highlight || !CSS.highlights) return;
  // Text may span inline Markdown elements. Never change the DOM or the
  // user's selection to indicate the hit. Fall back to the row for raw syntax.
  const body = row.querySelector(".user-bubble, .turn-final-answer") ?? row;
  const start = body.textContent.toLocaleLowerCase().indexOf(term);
  if (start < 0) return;
  const range = textRange(body, start, start + term.length);
  if (!range || range.toString().toLocaleLowerCase() !== term) return;
  CSS.highlights.set(highlightKey, new Highlight(range));
  const match = range.getBoundingClientRect();
  const frame = log.getBoundingClientRect();
  if (match.top < frame.top + 60 || match.bottom > frame.bottom) {
    log.scrollTop += match.top - frame.top - (frame.height - match.height) / 2;
  }
}

function SearchBox({ input, close, messages, positions, reveal, stopFollowing, showAll, invoke, chatId, revision }: Props & {
  input: React.RefObject<HTMLInputElement | null>; close: () => void;
}) {
  const tr = useLanguage();
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<{ id: string }>();
  const match = useMemo(messageMatches, []);
  const term = query.trim().toLocaleLowerCase();
  const remote = useSearch(invoke,chatId ? {scope:"chat",chatId,query:term} : null,revision);
  const results = useMemo(() => {
    if (chatId) return remote.data?.map(hit=>hit.messageId) ?? [];
    const ids: string[] = [];
    if (term) for (let i = positions.length - 1; i >= 0; i--) {
      const row = messages[positions[i]!];
      if (row && match(row, term)) ids.push(row.id);
    }
    return ids;
  }, [term, positions, messages, match, chatId, remote.data]);
  const index = selected ? Math.max(0, results.indexOf(selected.id)) : 0;
  const current = results[index];
  const show = useEffectEvent((id: string, ready: (row: HTMLElement) => void) => {
    stopFollowing();
    reveal(id, ready);
  });
  useLayoutEffect(() => {
    if (!current) return;
    let active = true, node: HTMLElement | undefined;
    show(current, row => {
      if (!active) return;
      node = row;
      row.dataset.historyMatch = "";
      highlight(row, term);
    });
    return () => {
      active = false;
      if (node) delete node.dataset.historyMatch;
      CSS.highlights?.delete(highlightKey);
    };
  }, [current, term, selected]);
  function step(by: number) {
    const id = results[(index + results.length + by) % results.length];
    if (id) setSelected({ id }); // Enter can re-reveal the only hit after a manual jump.
  }
  const label = tr("在对话中查找", "Find in conversation");
  return <div className="history-find" role="search" aria-label={label} onKeyDown={event => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Escape") close();
    else if (event.key === "Enter" && event.target === input.current) step(event.shiftKey ? -1 : 1);
    else return;
    event.preventDefault();
    event.stopPropagation();
  }}>
    <Search size={15} />
    <input type="search" ref={input} autoFocus aria-label={label} placeholder={label} value={query}
      onChange={event => { setQuery(event.target.value); setSelected(undefined); }} />
    <output aria-busy={remote.loading} title={remote.error}>{remote.error ? tr("查找失败","Search failed") : remote.loading ? "…" : term && (results.length ? (index + 1) + " / " + results.length : tr("未找到", "No results"))}</output>
    <IconButton label={tr("上一条匹配消息", "Previous matching message")} icon={ChevronUp} disabled={!current} onClick={() => step(1)} />
    <IconButton label={tr("下一条匹配消息", "Next matching message")} icon={ChevronDown} disabled={!current} onClick={() => step(-1)} />
    {showAll && <IconButton label={tr("显示全部消息", "Show all messages")} icon={List} onClick={showAll} />}
    <IconButton label={tr("关闭查找", "Close find")} icon={X} onClick={close} />
  </div>;
}
