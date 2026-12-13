import { useLanguage } from "./preferences";
import { useEffect, useRef, useState } from "react";
import * as pdfjsLib from "pdfjs-dist/build/pdf.min.mjs";
import pdfWorkerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { IconButton, Notice, Spinner } from "./ui";
import { RegionCapture } from "./RegionCapture";

import type { PreviewSurface } from "./panels.ts";

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

export default function PdfPreview({ base64, zoom = 1, annotation, regionMode }: PreviewSurface & {base64: string}) {
  const tr = useLanguage();
  const [doc, setDoc] = useState<pdfjsLib.PDFDocumentProxy | null>(null);
  const [pageNumber, setPageNumber] = useState(1);
  const [error, setError] = useState<{message?: string, render?: boolean} | null>(null);
  const [loading, setLoading] = useState(true);
  const [rendered, setRendered] = useState<{doc: pdfjsLib.PDFDocumentProxy, pageNumber: number, zoom: number} | null>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const textLayerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let cancelled = false;
    let task: ReturnType<typeof pdfjsLib.getDocument> | undefined;
    setDoc(null);
    setRendered(null);
    setLoading(true);
    setError(null);
    setPageNumber(1);
    (async () => {
      try {
        task = pdfjsLib.getDocument({ data: Uint8Array.fromBase64(base64) });
        const loadedDoc = await task.promise;
        if (!cancelled) {
          setDoc(loadedDoc);
          setLoading(false);
        }
      } catch (err) {
        if (!cancelled) {
          setError({ message: err instanceof Error ? err.message : undefined });
          setLoading(false);
        }
      }
    })();
    return () => {
      cancelled = true;
      // The loading task owns the worker even before its document resolves.
      void task?.destroy().catch(() => {});
    };
  }, [base64]);

  useEffect(() => {
    const container = textLayerRef.current;
    if (!doc || !canvasRef.current || !container) return;
    setRendered(null);
    let cancelled = false;
    let renderTask: pdfjsLib.RenderTask | null = null;
    let textLayer: pdfjsLib.TextLayer | null = null;
    (async () => {
      try {
        const page = await doc.getPage(pageNumber);
        if (cancelled || !canvasRef.current) return;
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const baseViewport = page.getViewport({ scale: 1 });
        const fitScale = Math.min(1.25, 560 / Math.max(baseViewport.width, 1));
        const scale = fitScale * zoom;
        const viewport = page.getViewport({ scale: scale * dpr });
        const canvas = canvasRef.current;
        canvas.width = Math.floor(viewport.width);
        canvas.height = Math.floor(viewport.height);
        canvas.style.width = `${Math.floor(viewport.width / dpr)}px`;
        canvas.style.height = `${Math.floor(viewport.height / dpr)}px`;
        const ctx = canvas.getContext("2d");
        if (!ctx) throw new Error("Canvas is unavailable");
        renderTask = page.render({ canvas, canvasContext: ctx, viewport });
        await renderTask.promise;
        if (cancelled) return;
        setRendered({ doc, pageNumber, zoom });
        const textViewport = page.getViewport({ scale });
        container.style.setProperty("--total-scale-factor", String(scale * textViewport.userUnit));
        textLayer = new pdfjsLib.TextLayer({
          textContentSource: page.streamTextContent(),
          container,
          viewport: textViewport,
        });
        // A PDF with unextractable text can still display its rendered page.
        await textLayer.render().catch(() => {});
      } catch (err) {
        if (!cancelled && !(err instanceof Error && err.name === "RenderingCancelledException")) {
          setError({ render: true });
        }
      }
    })();
    return () => {
      cancelled = true;
      renderTask?.cancel?.();
      textLayer?.cancel();
      container.replaceChildren();
    };
  }, [doc, pageNumber, zoom]);

  if (loading) {
    return (
      <div className="wp-empty" role="status">
        <Spinner /> {tr("正在加载 PDF 预览…", "Loading PDF preview…")}
      </div>
    );
  }
  if (error) return <Notice>{error.message || (error.render
    ? tr("无法渲染当前 PDF 页面。", "Could not render this PDF page.")
    : tr("无法加载此 PDF 预览。", "Could not load the PDF preview."))}</Notice>;
  if (!doc) return null;
  const ready = doc === rendered?.doc && pageNumber === rendered.pageNumber && zoom === rendered.zoom;
  const pageId = annotation && `${annotation["data-annotation-source-id"]}:page:${pageNumber}`;
  const location = tr(`第 ${pageNumber} 页`, `Page ${pageNumber}`);

  return (
    <div className="fp-pdf-wrap">
      {doc.numPages > 1 && (
        <div className="fp-pdf-nav">
          <IconButton
            icon={ChevronLeft}
            label={tr("上一页", "Previous page")}
            disabled={pageNumber <= 1}
            onClick={() => setPageNumber((p) => Math.max(1, p - 1))}
          />
          <span>
            {tr("第", "Page")} {pageNumber} / {doc.numPages} {tr("页", " ")}
          </span>
          <IconButton
            icon={ChevronRight}
            label={tr("下一页", "Next page")}
            disabled={pageNumber >= doc.numPages}
            onClick={() => setPageNumber((p) => Math.min(doc.numPages, p + 1))}
          />
        </div>
      )}
      <div className="fp-pdf-stage">
        <div className="fp-pdf-page">
          <canvas ref={canvasRef} className="fp-pdf-canvas" {...annotation} data-annotation-region-source=""
            data-annotation-source-id={ready && pageId ? pageId + ":region" : undefined}
            data-annotation-locator={location} />
          <div className="fp-pdf-text" ref={textLayerRef} {...annotation}
            data-annotation-source-id={pageId} data-annotation-locator={location} />
          {ready && regionMode && <RegionCapture key={pageId} drawableRef={canvasRef} />}
        </div>
      </div>
    </div>
  );
}
