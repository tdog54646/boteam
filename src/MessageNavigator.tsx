import { markerGroups, markerGroupSize, markerHeight, markerLimit } from "./history/markers";
import { usePanel } from "./workspace/useQuery";
import type { Invoke, Message, Timer } from "./model.ts";
import { hasKey } from "../shared/guards.mts";
import { useLanguage } from "./preferences";
import React, { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import "./message-navigator.css";

import type { PromptLocation } from "./turnModel.ts";
import type { RevealMessage } from "./history/useMessageHistory.ts";

interface NavigatorProps {
  invoke: Invoke;
  chatId?: string;
  revision: number;
  messages: Message[];
  entries: PromptLocation[];
  firstSlot: number;
  hasLater: boolean;
  reveal: RevealMessage;
  scrollRef: React.RefObject<HTMLDivElement | null>;
  onNavigate: (scroller: HTMLDivElement) => void;
}
interface RailTurn {id: string; prompt: string}
interface RailProps extends Omit<NavigatorProps, "entries"> { turns: string[]; local: Map<string, PromptLocation> }
interface MarkerProps {
  groups: {start:number; rows:RailTurn[]}[];
  windowed: boolean;
  active: number;
  first: number;
  last: number;
  target: number;
  preview: number;
  previewId: string;
  focusIndex: number;
}

const fanout = [1, 0.7, 0.4, 0.2];

function excerpt(text: string, limit: number) {
  const characters = [...text.trim().replace(/\s+/gu, " ").slice(0, limit * 2 + 2)];
  return characters.length <= limit ? characters.join("") : characters.slice(0, limit - 1).join("").trimEnd() + "…";
}

function turnAt(turns: string[], line: number, origin: number, firstSlot: number) {
  let low = 0;
  let high = turns.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    const turn = turns[middle];
    if (middle < firstSlot) { low = middle + 1; continue; }
    const node = turn && document.getElementById(`message-${turn}`);
    if (node && !node.closest('[hidden]') && node.getBoundingClientRect().top - origin <= line) low = middle + 1;
    else high = middle;
  }
  return Math.max(0, low - 1);
}

function revealMarker(list: HTMLElement, marker: Element) {
  const bounds = list.getBoundingClientRect();
  const row = marker.getBoundingClientRect();
  if (row.top < bounds.top) list.scrollTop += row.top - bounds.top;
  else if (row.bottom > bounds.bottom) list.scrollTop += row.bottom - bounds.bottom;
}

function markerAt(list: HTMLElement | null, index: number) {
  return list?.querySelector<HTMLButtonElement>(`button[data-turn="${index}"]`);
}

export function MessageNavigator({ entries, ...props }: NavigatorProps) {
  const {chatId,invoke,revision} = props;
  const index = usePanel(invoke,chatId ? {kind:"turns",chatId} : null,revision);
  const local = useMemo(()=>new Map(entries.map(row=>[row.id,row])),[entries]);
  const turns = useMemo(()=>index.data?.turns ?? [...local.keys()],[index.data,local]);
  const first = entries.find(e=>e.slot>=props.firstSlot);
  const firstSlot = first ? Math.max(0,turns.indexOf(first.id)) : 0;
  return turns.length > 1 && <TurnRail turns={turns} local={local} {...props} firstSlot={firstSlot} />;
}

function TurnRail({ turns, local, messages, invoke, chatId, revision, scrollRef, onNavigate, firstSlot, hasLater, reveal }: RailProps) {
  const tr = useLanguage();
  const nav = useRef<HTMLElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const card = useRef<HTMLDivElement>(null);
  const previewId = useId();
  const timer = useRef<Timer | undefined>(undefined);
  const pointed = useRef(-1);
  const gesture = useRef<{id: number; index: number; target: number; dragged: boolean} | null>(null);
  const suppressClick = useRef(false);
  const flash = useRef<(() => void) | null>(null);
  const [{ active, first, last, visible }, setPosition] = useState({ active: 0, first: 0, last: 0, visible: false });
  const [target, setTarget] = useState(-1);
  const [preview, setPreview] = useState(-1);
  const [answer, setAnswer] = useState("");
  const [focusId, setFocusId] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const focusIndex = focusId == null ? -1 : turns.indexOf(focusId);
  const nextFocus = useRef<number | null>(null);
  const windowed = turns.length>markerLimit;
  const [top,setTop] = useState(0);
  const captured = gesture.current?.index ?? -1;
  const starts = useMemo(()=>markerGroups(turns.length,top,[active,focusIndex,captured]),
    [turns.length,top,active,focusIndex,captured]);
  const ids = useMemo(()=>starts.flatMap(i=>turns.slice(i,i+markerGroupSize)).filter(id=>!local.has(id)),
    [turns,starts,local]);
  const prompts = usePanel(invoke,chatId && ids.length ? {kind:"prompts",chatId,ids} : null,revision);
  const labels = useMemo(()=>new Map(prompts.data?.prompts.map(p=>[p.id,p.text])),[prompts.data]);
  const groups = useMemo(()=>starts.map(start=>({start,rows:turns.slice(start,start+markerGroupSize).map((id,index)=>{
    const text = local.get(id)?.text ?? labels.get(id);
    const prompt = text==null ? tr(`第 ${start+index+1} 条提问`,`Prompt ${start+index+1}`) :
      excerpt(text,120) || tr("图片或附件消息", "Image or attachment");
    return {id,prompt};
  })})),[turns,local,labels,starts,tr]);
  const show = useCallback((index: number, delay = 0) => {
    clearTimeout(timer.current);
    pointed.current = index;
    setTarget(index);
    setPreview(delay ? -1 : index);
    if (delay) timer.current = setTimeout(() => setPreview(index), delay);
  }, []);

  const shown = groups.find(g=>preview>=g.start && preview<g.start+g.rows.length)?.rows[preview%markerGroupSize];
  const replySlot = shown && local.get(shown.id)?.reply;
  const reply = replySlot == null ? null : messages[replySlot];
  const previewRow = usePanel(invoke,chatId && shown && !reply ? {kind:"preview",chatId,messageId:shown.id} : null,revision);

  useLayoutEffect(() => {
    const nodes = reply && document.getElementById(`message-${reply.id}`)?.querySelectorAll<HTMLElement>(".markdown");
    const text = nodes?.[nodes.length - 1]?.innerText;
    setAnswer(excerpt(text || reply?.text || previewRow.data?.text || "", 320));
  }, [reply,previewRow.data]);

  useLayoutEffect(() => {
    const scroller = scrollRef.current;
    const rail = nav.current;
    const content = scroller?.firstElementChild;
    if (!scroller || !content || !rail) return;
    let frame: number | undefined;
    const update = () => {
      frame = undefined;
      const bounds = scroller.getBoundingClientRect();
      const visible = content.getBoundingClientRect().left - bounds.left >= 48;
      if (!visible) {
        if (!rail.hidden) {
          const held = gesture.current;
          gesture.current = null;
          const marker = held && markerAt(list.current,held.index);
          if (held && marker?.hasPointerCapture(held.id)) marker.releasePointerCapture(held.id);
          suppressClick.current = Boolean(held);
          setDragging(false);
          show(-1);
        }
        setPosition(previous => previous.visible ? { ...previous, visible } : previous);
        return;
      }
      const origin = bounds.top;
      const height = scroller.clientHeight;
      const first = turnAt(turns, 0, origin, firstSlot);
      const last = turnAt(turns, height - 0.5, origin, firstSlot);
      const atBottom = !hasLater && scroller.scrollHeight - height - scroller.scrollTop <= 2;
      const active = atBottom ? turns.length - 1 : turnAt(turns, height * 0.25, origin, firstSlot);
      setPosition(previous => previous.visible && previous.active === active && previous.first === first && previous.last === last
        ? previous : { active, first, last, visible });
    }
    function schedule() {
      if (frame === undefined) frame = requestAnimationFrame(update);
    }
    const observer = new ResizeObserver(schedule);
    observer.observe(scroller);
    observer.observe(content);
    scroller.addEventListener("scroll", schedule, { passive: true });
    update();
    return () => {
      observer.disconnect();
      scroller.removeEventListener("scroll", schedule);
      if (frame !== undefined) cancelAnimationFrame(frame);
    };
  }, [scrollRef, turns, show, firstSlot, hasLater]);

  useLayoutEffect(() => {
    if (!visible || focusIndex >= 0 || gesture.current || !list.current) return;
    const marker = markerAt(list.current,active);
    if (marker) revealMarker(list.current, marker);
  }, [active, focusIndex, visible]);

  const positionPreview = useCallback(() => {
    const marker = markerAt(list.current,preview);
    if (!marker || !card.current || !nav.current) return;
    const bounds = nav.current.getBoundingClientRect();
    const row = marker.getBoundingClientRect();
    if (row.bottom <= bounds.top || row.top >= bounds.bottom) {
      show(-1);
      return;
    }
    const half = card.current.getBoundingClientRect().height / 2;
    const center = Math.max(half + 8, Math.min(row.top + row.height / 2, window.innerHeight - half - 8));
    card.current.style.top = `${Math.round(center - bounds.top)}px`;
  }, [preview, show]);

  useLayoutEffect(() => {
    if (preview < 0 || !card.current || !nav.current || !list.current) return;
    const observer = new ResizeObserver(positionPreview);
    observer.observe(nav.current);
    observer.observe(list.current);
    observer.observe(card.current);
    positionPreview();
    return () => observer.disconnect();
  }, [preview, answer, positionPreview]);

  useEffect(() => () => {
    clearTimeout(timer.current);
    flash.current?.();
  }, []);

  function jump(index: number) {
    const scroller = scrollRef.current;
    const turn = turns[index];
    if (!turn || !scroller) return;
    reveal(turn, message => positionMessage(scroller, message));
  }

  function positionMessage(scroller: HTMLDivElement, message: HTMLElement) {
    const top = scroller.scrollTop + message.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
    scroller.scrollTo({ top: top - 12, behavior: "instant" });
    onNavigate(scroller);
    flash.current?.();
    clearTimeout(timer.current);
    setPreview(-1);
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) {
      const clear = () => message.classList.remove("message-nav-static-flash");
      message.classList.add("message-nav-static-flash");
      const timeout = setTimeout(clear, 500);
      flash.current = () => {
        clearTimeout(timeout);
        clear();
      };
    } else {
      const tint = "color-mix(in srgb, #339cff 12%, transparent)";
      const animation = message.animate([
        { backgroundColor: tint, borderRadius: "8px" },
        { backgroundColor: tint, borderRadius: "8px", offset: 0.28, easing: "ease-out" },
        { backgroundColor: "transparent", borderRadius: "8px" },
      ], { duration: 900 });
      flash.current = () => animation.cancel();
    }
  }

  function markerIndex(node: EventTarget | null) {
    const marker = node instanceof Element ? node.closest<HTMLButtonElement>("button[data-turn]") : null;
    return marker?.parentElement === list.current ? Number(marker.dataset.turn) : -1;
  }

  function pointerDown(event: React.PointerEvent<HTMLDivElement>) {
    if (!event.isPrimary || event.button !== 0) return;
    const index = markerIndex(event.target);
    if (index < 0) return;
    event.preventDefault();
    const button = markerAt(list.current,index);
    if (!button) return;
    button.setPointerCapture(event.pointerId);
    gesture.current = { id: event.pointerId, index, target: -1, dragged: false };
    suppressClick.current = false;
    clearTimeout(timer.current);
    pointed.current = index;
    setTarget(index);
    setPreview(-1);
  }

  function pointMarker(event: React.PointerEvent<HTMLDivElement>) {
    if (!event.isPrimary || gesture.current || event.pointerType === "touch") return;
    const index = markerIndex(event.target);
    if (index === pointed.current) return;
    // The tick can grow under a stationary cursor after a keyboard jump.
    // Crossing a child of the same button must not steal the new preview.
    if (event.type === "pointerover" && index >= 0 && markerIndex(event.relatedTarget) === index) return;
    show(index, index < 0 ? 0 : 150);
  }

  function pointerMove(event: React.PointerEvent<HTMLDivElement>) {
    if (!event.isPrimary) return;
    const held = gesture.current;
    if (!held) return pointMarker(event);
    if (held.id !== event.pointerId) return;
    event.preventDefault();
    const index = markerIndex(document.elementFromPoint(event.clientX, event.clientY));
    if (index === held.index && !held.dragged) return;
    held.dragged = true;
    if (index < 0 || index === held.target) return;
    held.target = index;
    setDragging(true);
    jump(index);
    show(index);
  }

  function pointerEnd(event: React.PointerEvent<HTMLDivElement>) {
    const held = gesture.current;
    if (held?.id !== event.pointerId) return;
    suppressClick.current = held.dragged || event.type !== "pointerup";
    gesture.current = null;
    setDragging(false);
    show(-1);
  }

  function keyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    const index = markerIndex(event.target);
    if (index < 0) return;
    if (event.key === "Escape") {
      show(-1);
      return;
    }
    const offsets = { ArrowUp: index - 1, ArrowDown: index + 1, Home: 0, End: turns.length - 1 };
    if (!hasKey(offsets, event.key)) return;
    event.preventDefault();
    const next = Math.max(0, Math.min(offsets[event.key], turns.length - 1));
    const turn = turns[next];
    if (!turn || !list.current) return;
    nextFocus.current = next;
    setFocusId(turn);
    show(next);
  }

  useLayoutEffect(()=>{
    if (nextFocus.current==null || !list.current) return;
    const marker = markerAt(list.current,nextFocus.current);
    nextFocus.current = null;
    if (marker) {
      marker.focus({preventScroll:true});
      revealMarker(list.current,marker);
    }
  },[focusIndex,groups]);

  return (
    <nav className="message-nav" aria-label={tr("消息导航", "Message navigation")} ref={nav} hidden={!visible} data-dragging={dragging}>
      <div
        className="message-nav-list"
        data-previewing={target >= 0}
        ref={list}
        data-turn-count={turns.length}
        data-windowed={windowed || undefined}
        onPointerDown={pointerDown}
        onPointerOver={pointMarker}
        onPointerMove={pointerMove}
        onPointerLeave={() => { if (!gesture.current) show(-1); }}
        onPointerUp={pointerEnd}
        onPointerCancel={pointerEnd}
        onLostPointerCapture={pointerEnd}
        onKeyDown={keyDown}
        onFocus={event => {
          const index = markerIndex(event.target);
          const turn = turns[index];
          if (turn && event.target.matches(":focus-visible")) {
            setFocusId(turn);
            show(index);
          }
        }}
        onClick={event => {
          const index = markerIndex(event.target);
          if (index >= 0 && (event.detail === 0 || !suppressClick.current)) jump(index);
          suppressClick.current = false;
        }}
        onScroll={event=>{
          if (windowed) {
            const group = markerGroupSize * markerHeight;
            setTop(Math.floor(event.currentTarget.scrollTop / group) * markerGroupSize);
          }
          positionPreview();
        }}
        onBlur={event => {
          if (!list.current?.contains(event.relatedTarget)) {
            setFocusId(null);
            if (!gesture.current) show(-1);
          }
        }}
      >
        {windowed && <div aria-hidden="true" style={{height:turns.length * markerHeight}}/>}
        <Markers groups={groups} windowed={windowed} active={active} first={first} last={last} target={target}
          preview={preview} previewId={previewId} focusIndex={focusIndex} />
      </div>
      {shown && (
        <div className="message-nav-preview" id={previewId} role="tooltip" ref={card}>
          <strong>{shown.prompt}</strong>
          {answer && <p>{answer}</p>}
        </div>
      )}
    </nav>
  );
}

// Only the preview needs the live reply. Keep keyboard and pointer controls
// mounted when a new text chunk doesn't change any marker.
const Markers = React.memo(function Markers({ groups, windowed, active, first, last, target, preview, previewId, focusIndex }: MarkerProps) {
  return groups.map(({start,rows}) => {
    const end = start + rows.length;
    const local = (index: number, margin = 0) => index >= start - margin && index < end + margin ? index : -1;
    const visible = last >= start && first < end;
    return <MarkerGroup key={start} start={start} turns={rows} windowed={windowed} active={local(active)}
      first={visible ? Math.max(first, start) : -1} last={visible ? Math.min(last, end - 1) : -1}
      focusIndex={local(focusIndex < 0 ? active : focusIndex)} target={local(target, fanout.length - 1)}
      preview={local(preview)} previewId={previewId} />;
  });
});

const MarkerGroup = React.memo(function MarkerGroup({
  start, turns, windowed, active, first, last, target, preview, previewId, focusIndex,
}: Omit<MarkerProps,"groups"> & { start: number; turns:RailTurn[] }) {
  return turns.map((turn, offset) => {
    const index = start + offset;
    return <button
      type="button"
      className="message-nav-marker"
      key={turn.id}
      data-turn={index}
      data-in-view={index >= first && index <= last}
      data-target={target === index}
      aria-label={turn.prompt}
      aria-current={active === index ? "location" : undefined}
      aria-describedby={preview === index ? previewId : undefined}
      tabIndex={index === focusIndex ? 0 : -1}
      style={{ ...(windowed && {top:4 + index * markerHeight}), "--marker-progress": target < 0 ? 0 : fanout[Math.abs(index - target)] || 0 } as React.CSSProperties}
    >
      <span className="message-nav-tick" aria-hidden="true" />
    </button>;
  });
});
