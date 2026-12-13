import type { Annotation, ShowError } from "./model.ts";
import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ArrowUp } from "lucide-react";
import { validAnnotation } from "../shared/chat-annotations.mts";
import { addComposerAnnotation, getComposerDraft, subscribeComposerAnnotations } from "./composerDrafts";
import { useLanguage } from "./preferences";
import "./selection-actions.css";

import type { SelectedRegion } from "./RegionCapture";
import type { ShowPanel } from "./panels.ts";
import { errorText } from "./ui";

interface SelectionAnchor {
  source: HTMLElement;
  range?: Range | null;
  annotation: Omit<Annotation, "id">;
  imageDataUrl?: string;
}
interface SavedAnchor extends SelectionAnchor { annotation: Annotation }
interface Marker extends SavedAnchor { index: number }

const sourceSelector = "[data-annotation-source]";
const overlaySelector = "[data-selection-overlay]";
const highlightName = "boteam-annotations";
const elementOf = (node: Node | null) => node instanceof Element ? node : node?.parentElement;

function readSelection() {
  const selection = document.getSelection();
  if (!selection?.rangeCount || selection.isCollapsed) return null;
  const range = selection.getRangeAt(0);
  const start = elementOf(range.startContainer);
  const end = elementOf(range.endContainer);
  const source = start?.closest<HTMLElement>(sourceSelector);
  if (!start || !end || !source || end.closest(sourceSelector) !== source || !source.checkVisibility() ||
      start.closest("input, textarea, [contenteditable=true]") || end.closest("input, textarea, [contenteditable=true]")) return null;
  const text = selection.toString();
  if (!text.trim()) return null;
  const prefix = document.createRange();
  prefix.selectNodeContents(source);
  prefix.setEnd(range.startContainer, range.startOffset);
  const startOffset = prefix.toString().length;
  const startLocation = start.closest<HTMLElement>("[data-annotation-locator]")?.dataset.annotationLocator;
  const endLocation = end.closest<HTMLElement>("[data-annotation-locator]")?.dataset.annotationLocator;
  const locator = [...new Set([startLocation, endLocation].filter(Boolean))].join(" – ");
  return {
    range: range.cloneRange(), source,
    annotation: { text, source: source.dataset.annotationSource || "", sourceId: source.dataset.annotationSourceId,
      locator, startOffset, endOffset: startOffset + range.toString().length },
  };
}

// Restore draft highlights only if the original slice still matches the saved excerpt.
function restoreRange(source: HTMLElement, annotation: Annotation) {
  const { startOffset, endOffset } = annotation;
  if (startOffset == null || endOffset == null || !Number.isSafeInteger(startOffset) || !(endOffset > startOffset)) return null;
  const walker = document.createTreeWalker(source, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  let offset = 0, started = false;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const next = offset + (node.nodeValue?.length ?? 0);
    if (!started && next > startOffset) {
      range.setStart(node, startOffset - offset);
      started = true;
    }
    if (started && next >= endOffset) {
      range.setEnd(node, endOffset - offset);
      const compact = (text: string) => text.replace(/\s+/g, "");
      return compact(range.toString()) === compact(annotation.text || "") ? range : null;
    }
    offset = next;
  }
  return null;
}

function visibleAnchor({ range, source, annotation }: SelectionAnchor) {
  if (!source.isConnected || !source.checkVisibility()) return null;
  const clip = source.closest(".wp-scroll, .message-scroll")?.getBoundingClientRect();
  const top = Math.max(0, clip?.top ?? 0), bottom = Math.min(innerHeight, clip?.bottom ?? innerHeight);
  const left = Math.max(0, clip?.left ?? 0), right = Math.min(innerWidth, clip?.right ?? innerWidth);
  let rects: DOMRect[] | DOMRectList;
  if (annotation.region) {
    const box = source.getBoundingClientRect();
    const { x, y, width, height } = annotation.region;
    rects = [new DOMRect(box.left + x * box.width, box.top + y * box.height, width * box.width, height * box.height)];
  } else {
    if (!range) return null;
    rects = range.getClientRects();
  }
  for (const rect of rects) {
    const x = Math.max(left, rect.left), y = Math.max(top, rect.top);
    const w = Math.min(right, rect.right) - x, h = Math.min(bottom, rect.bottom) - y;
    if (w > 0 && h > 0) return new DOMRect(x, y, w, h);
  }
  return null;
}

function useAnnotationMarkers(annotations: Annotation[]) {
  const [markers, setMarkers] = useState<(Marker & {rect: DOMRect})[]>([]);
  useLayoutEffect(() => {
    if (!annotations.length) { setMarkers([]); return; }
    let frame = 0, dirty = true, anchors: Marker[] = [];
    function render() {
      frame = 0;
      if (dirty) {
        dirty = false;
        const sources = new Map<string | undefined, HTMLElement>();
        for (const el of document.querySelectorAll<HTMLElement>("[data-annotation-source-id]")) {
          if (el.checkVisibility()) sources.set(el.dataset.annotationSourceId, el);
        }
        anchors = [];
        for (const [index, annotation] of annotations.entries()) {
          const source = sources.get(annotation.sourceId);
          if (!source) continue;
          const range = annotation.region ? null : restoreRange(source, annotation);
          if (range || annotation.region) anchors.push({ annotation, index, source, range });
        }
        if (window.Highlight && CSS.highlights) {
          CSS.highlights.set(highlightName, new Highlight(...anchors.map(a => a.range).filter(range => range != null)));
        }
      }
      setMarkers(anchors.flatMap(anchor => {
        const rect = visibleAnchor(anchor);
        return rect ? [{ ...anchor, rect }] : [];
      }));
    }
    const schedule = () => { if (!frame) frame = requestAnimationFrame(render); };
    // The popup and numbered markers are portals outside #root.
    const observer = new MutationObserver(() => { dirty = true; schedule(); });
    const app = document.querySelector("#root");
    if (!app) return;
    observer.observe(app, { subtree: true, childList: true, characterData: true, attributes: true,
      attributeFilter: ["hidden", "data-annotation-source-id"] });
    const resize = new ResizeObserver(schedule);
    resize.observe(app);
    for (const pane of app.querySelectorAll(".main, .workspace-panel")) resize.observe(pane);
    document.addEventListener("scroll", schedule, true);
    window.addEventListener("resize", schedule);
    render();
    return () => {
      observer.disconnect(); resize.disconnect(); cancelAnimationFrame(frame);
      document.removeEventListener("scroll", schedule, true);
      window.removeEventListener("resize", schedule);
      CSS.highlights?.delete(highlightName);
    };
  }, [annotations]);
  return markers;
}

export function SelectionActions({ scope, canAsk, onAsk, onError }: {scope: string, canAsk: boolean, onAsk: ShowPanel, onError: ShowError}) {
  const tr = useLanguage();
  const [annotations, setAnnotations] = useState(() => getComposerDraft(scope)?.annotations || []);
  const [selection, setSelection] = useState<SelectionAnchor | null>(null);
  const [editing, setEditing] = useState<SavedAnchor | null>(null);
  const [position, setPosition] = useState<{rect: DOMRect, left: number, top: number} | null>(null);
  const popup = useRef<HTMLDivElement>(null);
  const editor = useRef<HTMLTextAreaElement>(null);
  const regionSelection = useRef<SelectedRegion | null>(null);
  const capture = useRef<SelectionAnchor | null>(null);
  const [saving, setSaving] = useState(false);
  const markers = useAnnotationMarkers(annotations);
  const active = editing || selection;

  useLayoutEffect(() => () => { capture.current = null; }, []);
  useEffect(() => subscribeComposerAnnotations(scope, setAnnotations), [scope]);
  useEffect(() => {
    let frame = 0, dragging = false;
    function read() {
      if (editing || dragging || regionSelection.current || popup.current?.contains(document.activeElement)) return;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => { if (!regionSelection.current) setSelection(readSelection()); });
    }
    function down(event: PointerEvent) {
      if (event.target instanceof Element && event.target.closest(overlaySelector)) return;
      dragging = true;
      regionSelection.current = null;
      setEditing(null); setSelection(null);
    }
    function up(event: PointerEvent) {
      dragging = false;
      if (!(event.target instanceof Element && event.target.closest(overlaySelector))) read();
    }
    function region(event: CustomEvent<SelectedRegion>) {
      const detail = event.detail;
      if (!detail?.source?.matches("[data-annotation-region-source]") || !detail.source.isConnected) return;
      cancelAnimationFrame(frame);
      regionSelection.current = detail;
      setEditing(null);
      setSelection(detail);
    }
    function key(event: KeyboardEvent) {
      if (event.key === "Escape" && (editing || popup.current)) {
        event.preventDefault(); event.stopPropagation();
        regionSelection.current = null;
        setEditing(null); setSelection(null);
        document.getSelection()?.removeAllRanges();
      } else if (event.key === "Tab" && !editing && popup.current && !popup.current.contains(document.activeElement)) {
        event.preventDefault();
        popup.current.querySelector("button")?.focus();
      }
    }
    document.addEventListener("boteam:region-selected", region);
    document.addEventListener("pointerdown", down);
    document.addEventListener("pointerup", up);
    document.addEventListener("selectionchange", read);
    document.addEventListener("keydown", key, true);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener("boteam:region-selected", region);
      document.removeEventListener("pointerdown", down);
      document.removeEventListener("pointerup", up);
      document.removeEventListener("selectionchange", read);
      document.removeEventListener("keydown", key, true);
    };
  }, [editing]);
  useLayoutEffect(() => {
    if (!active || !popup.current) return;
    function place() {
      if (!active || !popup.current) return;
      const rect = visibleAnchor(active);
      if (!rect) { regionSelection.current = null; setSelection(null); setEditing(null); return; }
      const box = popup.current.getBoundingClientRect();
      setPosition({ rect, left: Math.max(8, Math.min(rect.left, innerWidth - box.width - 8)),
        top: rect.top >= box.height + 8 ? rect.top - box.height - 5 : Math.min(innerHeight - box.height - 5, rect.bottom + 5) });
    }
    place();
    const resize = new ResizeObserver(place);
    resize.observe(popup.current); resize.observe(active.source);
    document.addEventListener("scroll", place, true);
    window.addEventListener("resize", place);
    return () => { resize.disconnect(); document.removeEventListener("scroll", place, true); window.removeEventListener("resize", place); };
  }, [active]);
  const editingId = editing?.annotation.id;
  useEffect(() => { if (editingId) editor.current?.focus(); }, [editingId]);
  const current = editing && annotations.find(item => item.id === editingId);
  useEffect(() => { if (editingId && !current) setEditing(null); }, [current, editingId]);

  async function choose(askInSideChat: boolean) {
    if (capture.current || !selection) return;
    const { source, range } = selection;
    const annotation: Annotation = { ...selection.annotation, id: crypto.randomUUID(), comment: "" };
    let stagedId: string | null | undefined;
    try {
      if (annotation.region && selection.imageDataUrl) {
        capture.current = selection;
        setSaving(true);
        const image = await window.boteam.invoke("stageAnnotationImage", { scope, dataUrl: selection.imageDataUrl });
        stagedId = image.id;
        if (capture.current !== selection || regionSelection.current !== selection) return;
        annotation.imageId = stagedId;
      }
      if (!validAnnotation(annotation)) {
        throw new Error(tr("所选内容过长或无法定位，请缩小选区后重试。", "Could not add this selection. Try a smaller area."));
      }
      if (askInSideChat) {
        onAsk({ type: "sidechat", selection: annotation,
          botId: source.closest<HTMLElement>("[data-annotation-bot-id]")?.dataset.annotationBotId });
      } else {
        addComposerAnnotation(scope, annotation);
        setEditing({ source, range, annotation });
      }
      stagedId = null;
      regionSelection.current = null;
      setSelection(null);
      document.getSelection()?.removeAllRanges();
    } catch (error) { onError(errorText(error)); }
    finally {
      if (stagedId) void window.boteam.invoke("discardAnnotationImage", {scope, id:stagedId}).catch(() => {});
      capture.current = null;
      setSaving(false);
    }
  }
  function finish() {
    setEditing(null); setSelection(null);
    document.querySelector<HTMLTextAreaElement>(".composer > textarea")?.focus();
  }
  return createPortal(<>
    {markers.map(marker => <React.Fragment key={marker.annotation.id}>
      {marker.annotation.region && <RegionOutline rect={marker.rect}/>}
      <button type="button" data-selection-overlay="" className="selection-marker"
        style={{ left: Math.min(innerWidth - 25, marker.rect.right - 4), top: Math.max(2, marker.rect.top - 17) }}
        aria-label={tr(`原文注释 ${marker.index + 1}`, `Source annotation ${marker.index + 1}`)}
        title={marker.annotation.comment || marker.annotation.source}
        onClick={() => { regionSelection.current = null; setSelection(null); setEditing(marker); }}>{marker.index + 1}</button>
    </React.Fragment>)}
    {selection?.annotation.region && position && <RegionOutline rect={position.rect}/>}
    {active && <div data-selection-overlay="" className="selection-popup" ref={popup}
      style={position ? {left:position.left,top:position.top} : { visibility: "hidden" }}
      onBlur={event => {
        if (!editing && event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) {
          regionSelection.current = null;
          setSelection(null);
        }
      }}>
      {editing ? <form className="selection-comment" onSubmit={event => { event.preventDefault(); finish(); }}>
        <textarea rows={1} ref={editor} aria-label={tr("可选评论", "Optional comment")}
          placeholder={tr("添加可选评论…", "Add an optional comment…")} value={current?.comment || ""} maxLength={200000}
          onChange={event => { if (current) addComposerAnnotation(scope, { ...current, comment: event.target.value }); }}
          onKeyDown={event => { if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229) {
            event.preventDefault(); finish();
          } }}/>
        <button type="submit" aria-label={tr("完成注释", "Finish annotation")}><ArrowUp size={15}/></button>
      </form> : <div role="group" aria-label={selection?.annotation.region ? tr("所选区域操作", "Selected region actions") : tr("所选文本操作", "Selected text actions")} className="selection-options"
        onMouseDown={event => event.preventDefault()}>
        <button type="button" disabled={saving} onClick={() => choose(false)}>{tr("添加到对话", "Add to chat")}</button>
        {canAsk && <button type="button" disabled={saving} onClick={() => choose(true)}>{tr("在侧边聊天中提问", "Ask in side chat")}</button>}
      </div>}
    </div>}
  </>, document.body);
}


function RegionOutline({ rect }: {rect: DOMRect}) {
  return <span aria-hidden="true" className="selection-region-outline"
    style={{ left: rect.left, top: rect.top, width: rect.width, height: rect.height }}/>;
}
