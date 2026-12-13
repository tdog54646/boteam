import type { Annotation, Region } from "./model.ts";
import React, { useEffect, useRef, useState } from "react";
import { useLanguage } from "./preferences";

type Drawable = HTMLCanvasElement | HTMLImageElement;
type Point = Pick<Region, "x" | "y">;
export interface SelectedRegion {
  source: Drawable;
  imageDataUrl: string;
  annotation: Omit<Annotation, "id"> & {region: Region};
}
declare global {
  interface DocumentEventMap { "boteam:region-selected": CustomEvent<SelectedRegion> }
}

function pointerPosition(event: React.PointerEvent, bounds: DOMRect) {
  const unit = (value: number) => Math.min(1, Math.max(0, value));
  return { x: unit((event.clientX - bounds.left) / bounds.width), y: unit((event.clientY - bounds.top) / bounds.height) };
}

function rectangle(a: Point, b: Point) {
  return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), width: Math.abs(b.x - a.x), height: Math.abs(b.y - a.y) };
}

function cropDrawable(source: Drawable, region: Region) {
  const width = source instanceof HTMLImageElement ? source.naturalWidth : source.width;
  const height = source instanceof HTMLImageElement ? source.naturalHeight : source.height;
  if (!width || !height) throw new Error("Empty image");
  const x = Math.floor(region.x * width), y = Math.floor(region.y * height);
  const w = Math.max(1, Math.ceil((region.x + region.width) * width) - x);
  const h = Math.max(1, Math.ceil((region.y + region.height) * height) - y);
  const canvas = document.createElement("canvas");
  const scale = Math.min(1, 2048 / Math.max(w, h));
  canvas.width = Math.max(1, Math.round(w * scale));
  canvas.height = Math.max(1, Math.round(h * scale));
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Canvas is unavailable");
  context.drawImage(source, x, y, w, h, 0, 0, canvas.width, canvas.height);
  const png = canvas.toDataURL("image/png");
  if (png.length < 4 * 1024 * 1024 * 4 / 3) return png;
  context.globalCompositeOperation = "destination-over";
  context.fillStyle = "white";
  context.fillRect(0, 0, canvas.width, canvas.height);
  return canvas.toDataURL("image/jpeg", 0.92);
}

export function RegionCapture({ drawableRef }: {drawableRef: React.RefObject<Drawable | null>}) {
  const tr = useLanguage();
  const drag = useRef<{id: number, start: Point} | null>(null);
  const [region, setRegion] = useState<Region | null>(null);
  const [error, setError] = useState("");
  function reset() {
    drag.current = null;
    setRegion(null);
  }
  useEffect(() => {
    function escape(event: KeyboardEvent) { if (event.key === "Escape") reset(); }
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, []);

  return <div className="fp-region-layer"
    onPointerDown={event => {
      if (!event.isPrimary || event.button !== 0 || !drawableRef.current) return;
      event.preventDefault();
      document.getSelection()?.removeAllRanges();
      event.currentTarget.setPointerCapture(event.pointerId);
      drag.current = { id: event.pointerId, start: pointerPosition(event, drawableRef.current.getBoundingClientRect()) };
      setError("");
      setRegion(null);
    }}
    onPointerMove={event => {
      if (drag.current?.id !== event.pointerId || !drawableRef.current) return;
      setRegion(rectangle(drag.current.start, pointerPosition(event, drawableRef.current.getBoundingClientRect())));
    }}
    onLostPointerCapture={reset}
    onPointerCancel={reset}
    onPointerUp={event => {
      const source = drawableRef.current;
      if (drag.current?.id !== event.pointerId || !source) return;
      const bounds = source.getBoundingClientRect();
      const selected = rectangle(drag.current.start, pointerPosition(event, bounds));
      reset();
      if (selected.width * bounds.width < 4 || selected.height * bounds.height < 4) return;
      try {
        const imageDataUrl = cropDrawable(source, selected);
        const label = source instanceof HTMLCanvasElement ? tr("PDF 页面选区", "PDF page region") : tr("图片选区", "Image region");
        document.dispatchEvent(new CustomEvent<SelectedRegion>("boteam:region-selected", { detail: {
          source, imageDataUrl, annotation: {
            text: label, source: source.dataset.annotationSource || "", sourceId: source.dataset.annotationSourceId,
            locator: source.dataset.annotationLocator || "", region: selected,
          },
        } }));
      } catch {
        setError(tr("无法截取这个区域，请重新打开预览后再试。", "Could not capture this area. Reopen the preview and try again."));
      }
    }}>
    {region && <span className="fp-region-drag" style={{
      left: `${region.x * 100}%`, top: `${region.y * 100}%`,
      width: `${region.width * 100}%`, height: `${region.height * 100}%`,
    }} />}
    {error && <span role="alert" className="fp-region-error">{error}</span>}
  </div>;
}
