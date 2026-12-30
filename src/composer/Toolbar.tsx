import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { Dispatch, ReactNode, SetStateAction } from "react";
import type { ComposerPopup } from "../ComposerTools.tsx";
import type { Timer } from "../model.ts";

interface ToolbarProps {
  blocked: boolean;
  setPopup: Dispatch<SetStateAction<ComposerPopup | null>>;
  children: ReactNode;
}

function tool(target: EventTarget | null) {
  return target instanceof Element ? target.closest<HTMLElement>("button[data-hint], [data-metric]") : null;
}

// A single timer covers the whole row, including the gap between a metric
// and its interactive panel. Passive hints never take focus from the draft.
export function ComposerToolbar({ blocked, setPopup, children }: ToolbarProps) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const timer = useRef<Timer | undefined>(undefined);
  const hint = useRef<HTMLSpanElement>(null);
  const id = useId();
  function cancel() {
    clearTimeout(timer.current);
    setAnchor(null);
  }
  function dismiss() {
    cancel();
    setPopup(current => current?.pinned ? current : null);
  }
  function show(target: HTMLElement) {
    if (!target.isConnected) return;
    const metric = target.dataset.metric;
    if (metric === "speed" || metric === "cache" || metric === "context" || metric === "quota") {
      setPopup(current => current?.pinned ? current : { id: metric, pinned: false });
    } else {
      setAnchor(target);
    }
  }
  useEffect(() => {
    if (blocked) dismiss();
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") dismiss(); };
    window.addEventListener("blur", dismiss);
    document.addEventListener("keydown", escape, true);
    document.addEventListener("pointerdown", cancel, true);
    return () => {
      clearTimeout(timer.current);
      window.removeEventListener("blur", dismiss);
      document.removeEventListener("keydown", escape, true);
      document.removeEventListener("pointerdown", cancel, true);
    };
  }, [blocked, setPopup]);
  useLayoutEffect(() => {
    if (!anchor || !hint.current) return;
    anchor.setAttribute("aria-describedby", id);
    hint.current.showPopover();
    return () => anchor.removeAttribute("aria-describedby");
  }, [anchor, blocked, id]);

  const key = anchor?.getAttribute("aria-keyshortcuts");
  const shortcut = key === "Control+Shift+M" ? (/Mac/i.test(navigator.platform) ? "⌃⇧M" : "Ctrl+Shift+M") : key;
  return <div className="composer-tools"
    onPointerOver={event => {
      const target = tool(event.target);
      if (blocked || !target || event.buttons || event.pointerType === "touch" || target === tool(event.relatedTarget)) return;
      if (target.querySelector(".composer-popover")) return cancel();
      dismiss();
      timer.current = setTimeout(() => show(target), 220);
    }}
    onPointerOut={event => {
      const target = tool(event.target);
      if (!target || target === tool(event.relatedTarget)) return;
      cancel();
      if (!blocked && target.dataset.metric && !target.contains(document.activeElement))
        timer.current = setTimeout(dismiss, 180);
    }}
    onFocus={event => {
      cancel();
      if (blocked || !(event.target instanceof HTMLButtonElement)) return;
      const target = tool(event.target);
      if (target && (target.dataset.metric || event.target.matches(":focus-visible"))) {
        dismiss();
        show(target);
      }
    }}
    onBlur={cancel}
  >
    {children}
    {!blocked && anchor && <span ref={hint} role="tooltip" id={id} popover="manual" className="composer-hint">
      {anchor.dataset.hint || anchor.getAttribute("aria-label")}
      {shortcut && <kbd>{shortcut}</kbd>}
    </span>}
  </div>;
}
