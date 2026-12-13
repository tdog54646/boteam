import type { FileReference, MarkdownLinks, PickId } from "./model.ts";
import { useLanguage } from "./preferences";
import React, { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  FolderOpen,
  Minus,
  Pencil,
  Plus,
  RefreshCw,
  Scan,
} from "lucide-react";
import { PREVIEW_CSP } from "../shared/preview-csp.mts";
import { formatByteLimit } from "../shared/file-preview-rules.mts";
import { highlightCodeLine, MarkdownContent } from "./MarkdownContent";
import { Button, IconButton, Notice, Spinner } from "./ui";
import { RegionCapture } from "./RegionCapture";
import "./file-preview.css";

import type { DocumentBlock, DocumentRun, FilePreview, Sheet, Slide } from "../shared/panel-commands.mts";
import type { PreviewSurface, ViewMode } from "./panels.ts";

import { isRecord } from "../shared/guards.mts";

type MaybeFile = FilePreview | null | undefined;
type Annotated = Pick<PreviewSurface, "annotation">;
type TextProps = Annotated & Partial<MarkdownLinks> & {content: string};
interface LineSelection extends Pick<FileReference, "line" | "endLine"> { scrollTrigger?: number }
interface CodeProps extends Annotated, LineSelection {
  content: string | null;
  language: string;
  locatorPrefix?: string;
}
interface PreviewProps extends Partial<MarkdownLinks>, LineSelection {
  file: FilePreview;
  sourceId?: string;
  sourceLabel?: string;
  sourceBotId?: string;
  regionMode?: boolean;
  viewMode?: ViewMode;
  zoom?: number;
  onReveal?: () => void;
}
interface ToolbarProps {
  file?: FilePreview | null;
  viewMode: ViewMode;
  setViewMode: (mode: ViewMode) => void;
  zoom: number;
  setZoom: React.Dispatch<React.SetStateAction<number>>;
  regionMode: boolean;
  setRegionMode: React.Dispatch<React.SetStateAction<boolean>>;
  canEdit?: boolean;
  onEdit?: () => void;
  onReload?: () => void;
  onReveal?: () => void;
}
const headingTags = ["h1", "h2", "h3", "h4", "h5", "h6"] as const;
interface FlowNode {id: string, label: string}

function record(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

const PdfPreview = lazy(() => import("./PdfPreview"));

const ANSI_ESCAPE_RE = /\u001b\[[0-9;]*m/g;

function columnLabel(index: number) {
  let n = index + 1;
  let out = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

export function canTogglePreviewSource(file: MaybeFile) {
  if (!file || file.oversize) return false;
  if (file.content == null) return false;
  return ["markdown", "html", "svg", "ipynb", "tex", "mermaid", "json", "spreadsheet"].includes(
    file.previewKind,
  );
}

export function canZoomPreview(file: MaybeFile, viewMode: ViewMode) {
  if (!file || file.oversize) return false;
  if (file.previewKind === "image" && file.src) return true;
  if (file.previewKind === "pdf" && file.base64) return true;
  if (file.previewKind === "svg" && file.svgSrc && viewMode === "preview") return true;
  return false;
}

const HTML_SANDBOX_SHIM = `<script>(function(){function m(){var d=Object.create(null);return{get length(){return Object.keys(d).length},key:function(i){var k=Object.keys(d);return i>=0&&i<k.length?k[i]:null},getItem:function(k){k=String(k);return Object.prototype.hasOwnProperty.call(d,k)?d[k]:null},setItem:function(k,v){d[String(k)]=String(v)},removeItem:function(k){delete d[String(k)]},clear:function(){d=Object.create(null)}};}["localStorage","sessionStorage"].forEach(function(n){try{var s=window[n];s.getItem("__bt");}catch(_){try{Object.defineProperty(window,n,{configurable:true,enumerable:true,value:m()});}catch(__){}}});["pushState","replaceState"].forEach(function(fn){try{var orig=history[fn];if(typeof orig==="function"){history[fn]=function(){try{return orig.apply(this,arguments);}catch(_){}};}}catch(_){}});function cp(t){try{var a=document.createElement("textarea");a.value=String(t==null?"":t);a.setAttribute("readonly","");a.style.cssText="position:fixed;top:-9999px;left:-9999px;opacity:0;pointer-events:none;";(document.body||document.documentElement).appendChild(a);a.focus();a.select();var ok=document.execCommand("copy");a.remove();return Boolean(ok);}catch(_){return false;}}try{var c=navigator.clipboard,w=c&&typeof c.writeText==="function"?c.writeText.bind(c):null,wt=function(t){if(cp(t))return Promise.resolve();return w?w(t):Promise.reject(new Error("Clipboard unavailable"));};if(c){try{Object.defineProperty(c,"writeText",{configurable:true,writable:true,value:wt});}catch(_){Object.defineProperty(navigator,"clipboard",{configurable:true,value:{writeText:wt}});}}else{Object.defineProperty(navigator,"clipboard",{configurable:true,value:{writeText:wt}});}}catch(_){}document.addEventListener("click",function(e){var a=e.target&&e.target.closest?e.target.closest("a[href]"):null;if(!a)return;var h=(a.getAttribute("href")||"").trim();if(/^(?:https?:|mailto:|tel:|\\/\\/)/i.test(h)){e.preventDefault();}},true);})();</script>`;

export function injectHtmlSandboxCsp(rawHtml: string) {
  const cspMeta = `<meta http-equiv="Content-Security-Policy" content="${PREVIEW_CSP}">`;
  const baseStyle =
    "<style>:root{color-scheme:light dark;}body{margin:16px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC',sans-serif;}</style>";
  if (/<head[\s>]/i.test(rawHtml)) {
    return rawHtml.replace(/<head([^>]*)>/i, (_, attrs: string = "") => `<head${attrs}>${cspMeta}${HTML_SANDBOX_SHIM}`);
  }
  if (/<html[\s>]/i.test(rawHtml)) {
    return rawHtml.replace(
      /<html([^>]*)>/i,
      (_, attrs: string = "") => `<html${attrs}><head><meta charset="utf-8">${cspMeta}${HTML_SANDBOX_SHIM}${baseStyle}</head>`,
    );
  }
  return `<!doctype html><html><head><meta charset="utf-8">${cspMeta}${HTML_SANDBOX_SHIM}${baseStyle}</head><body>${rawHtml}</body></html>`;
}

function CodeSourceViewer({ content, language, line, endLine, scrollTrigger, annotation, locatorPrefix = "" }: CodeProps) {
  const tr = useLanguage();
  const targetRef = useRef<HTMLDivElement>(null);
  const lines = useMemo(() => {
    const raw = String(content ?? "");
    if (!raw) return [""];
    const normalized = raw.replace(/\r\n/g, "\n");
    return normalized.endsWith("\n") ? normalized.slice(0, -1).split("\n") : normalized.split("\n");
  }, [content]);

  const startTarget = line != null && Number.isInteger(line) && line > 0 ? line : null;
  const endTarget =
    startTarget != null
      ? endLine != null && Number.isInteger(endLine) && endLine >= startTarget
        ? endLine
        : startTarget
      : null;

  useEffect(() => {
    if (startTarget != null && targetRef.current) {
      targetRef.current.scrollIntoView({ block: "center", behavior: "smooth" });
    }
  }, [startTarget, endTarget, scrollTrigger]);

  const enableSyntax = lines.length <= 4000;

  return (
    <div className="fp-code-wrap" role="region" aria-label={tr("代码与文本视图", "Code and text view")}>
      <div className="fp-code-table" {...annotation}>
        {lines.map((lineText, idx) => {
          const lineNo = idx + 1;
          const highlighted = startTarget != null && endTarget != null && lineNo >= startTarget && lineNo <= endTarget;
          return (
            <div
              key={lineNo}
              ref={lineNo === startTarget ? targetRef : undefined}
              data-line={lineNo}
              data-annotation-locator={`${locatorPrefix}L${lineNo}`}
              className={`fp-code-line ${highlighted ? "is-target" : ""}`}
            >
              <span className="fp-line-no" aria-hidden="true" data-row-number={lineNo} />
              <span className="fp-line-code">
                {enableSyntax ? highlightCodeLine(lineText, language || "text") : lineText}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function HtmlSandboxPreview({ html }: {html: string}) {
  const tr = useLanguage();
  const preparedHtml = useMemo(() => injectHtmlSandboxCsp(html || ""), [html]);
  const [preview, setPreview] = useState<{html: string, url?: string} | null>(null);
  useEffect(() => {
    let closed = false, url: string | undefined;
    function release() {
      if (url) window.boteam.invoke("releaseHtmlPreview", { url }).catch(() => {});
    }
    async function stage() {
      try {
        const link = await window.boteam?.invoke("stageHtmlPreview", { html: preparedHtml });
        if (typeof link === "string" && link.startsWith("boteam-preview://")) url = link;
      } catch { /* Use the sandboxed inline document when staging is unavailable. */ }
      if (closed) release();
      else setPreview({ html: preparedHtml, url });
    }
    void stage();
    return () => {
      closed = true;
      release();
    };
  }, [preparedHtml]);

  return (
    <div className="fp-html-wrap">
      {preview?.html === preparedHtml && (
        <iframe
          className="fp-html-frame"
          title={tr("HTML 预览", "HTML preview")}
          sandbox="allow-scripts"
          src={preview.url}
          srcDoc={preview.url ? undefined : preparedHtml}
        />
      )}
    </div>
  );
}

function ImageStagePreview({ src, alt, zoom = 1, annotation, regionMode }: PreviewSurface & {src: string, alt: string}) {
  const tr = useLanguage();
  const pct = Math.round(zoom * 100);
  const imageRef = useRef<HTMLImageElement>(null);
  return (
    <div className="fp-image-stage">
      <div className="fp-image-box" style={zoom !== 1 ? { width: `${pct}%`, maxWidth: "none" } : undefined}>
        <img
          ref={imageRef}
          className="fp-image wp-image"
          alt={alt || tr("图片预览", "Image preview")}
          src={src}
          style={zoom !== 1 ? { width: "100%" } : undefined}
          {...annotation} data-annotation-region-source=""
          data-annotation-source-id={annotation && annotation["data-annotation-source-id"] + ":region"}
        />
        {regionMode && <RegionCapture key={annotation?.["data-annotation-source-id"]} drawableRef={imageRef} />}
      </div>
    </div>
  );
}

function SpreadsheetPreview({ structured, annotation }: Annotated & {structured: {sheets: Sheet[]}}) {
  const tr = useLanguage();
  const sheets = structured?.sheets || [];
  const [sheetIdx, setSheetIdx] = useState(0);
  useEffect(() => {
    setSheetIdx(0);
  }, [structured]);

  const active = sheets[Math.min(sheetIdx, sheets.length - 1)] ?? sheets[0];
  if (!active) return <p className="wp-empty">{tr("表格内容为空。", "This sheet is empty.")}</p>;
  const colCount = Math.max(active.colCount || 0, 1);
  const cols = Array.from({ length: colCount }, (_, idx) => columnLabel(idx));

  return (
    <div className="fp-sheet-container">
      <div className="fp-sheet-scroll">
        <table className="fp-sheet-table">
          <thead>
            <tr>
              <th className="fp-sheet-corner" aria-label={tr("行号", "Row number")}>#</th>
              {cols.map((label) => (
                <th key={label}>{label}</th>
              ))}
            </tr>
          </thead>
          <tbody {...(active.rows.length ? annotation : undefined)}
            data-annotation-source-id={annotation && `${annotation["data-annotation-source-id"]}:sheet:${active.name}`}>
            {active.rows.length ? (
              active.rows.map((row, rIdx) => {
                const rowNumber = active.rowNumbers?.[rIdx] ?? rIdx + 1;
                return (
                  <tr key={rIdx}>
                    <td className="fp-sheet-rownum" aria-label={String(rowNumber)} data-row-number={rowNumber} />
                    {cols.map((col, cIdx) => (
                      <td key={col} data-annotation-locator={`${active.name}!${col}${rowNumber}`}>{row[cIdx] ?? ""}</td>
                    ))}
                  </tr>
                );
              })
            ) : (
              <tr>
                <td className="fp-sheet-rownum">1</td>
                <td colSpan={colCount} className="fp-sheet-empty">
                  {tr("（工作表为空）", "(Empty sheet)")}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      <div className="fp-sheet-footer">
        {sheets.length > 1 && (
          <div className="fp-sheet-tabs" role="tablist" aria-label={tr("工作表切换", "Switch sheet")}>
            {sheets.map((s, idx) => (
              <button
                key={`${s.name}-${idx}`}
                type="button"
                role="tab"
                aria-selected={idx === sheetIdx}
                className={`fp-sheet-tab ${idx === sheetIdx ? "active" : ""}`}
                onClick={() => setSheetIdx(idx)}
              >
                {s.name}
              </button>
            ))}
          </div>
        )}
        <span className="fp-sheet-meta">
          {tr("共", "Total")} {active.totalRows ?? active.rows.length} {tr("行 ·", " rows ·")} {active.colCount || 0} {tr("列", " columns")}
          {active.truncatedRows ? tr("（仅预览前 1,000 行）", "(Showing the first 1,000 rows)") : ""}
        </span>
      </div>
    </div>
  );
}

function renderDocxRun(run: DocumentRun, idx: number, onOpenUrl?: PickId) {
  let node: React.ReactNode = run.text;
  if (run.code) node = <code key={`c-${idx}`}>{node}</code>;
  if (run.bold) node = <strong key={`b-${idx}`}>{node}</strong>;
  if (run.italic) node = <em key={`i-${idx}`}>{node}</em>;
  if (run.underline) node = <u key={`u-${idx}`}>{node}</u>;
  if (run.strike) node = <del key={`s-${idx}`}>{node}</del>;
  if (run.href) {
    return (
      <a
        key={idx}
        href={run.href}
        className="md-ext-link"
        onClick={(e) => {
          e.preventDefault();
          if (run.href) onOpenUrl?.(run.href);
        }}
      >
        {node}
      </a>
    );
  }
  return <React.Fragment key={idx}>{node}</React.Fragment>;
}

function DocxDocumentPreview({ structured, onOpenUrl, annotation }: Annotated & {structured: {blocks: DocumentBlock[]}, onOpenUrl?: PickId}) {
  const tr = useLanguage();
  const blocks = structured?.blocks || [];
  if (!blocks.length) return <p className="wp-empty">{tr("文档正文为空。", "This document has no text.")}</p>;

  return (
    <div className="fp-doc-stage">
      <article className="fp-doc-page" {...annotation}>
        {blocks.map((block, idx) => {
          if (block.type === "table") {
            return (
              <div className="md-table-wrap" key={idx} data-annotation-locator={`§${idx + 1}`}>
                <table className="fp-doc-table">
                  <tbody>
                    {block.rows.map((row, rIdx) => (
                      <tr key={rIdx}>
                        {row.map((cell, cIdx) => {
                          const CellTag = rIdx === 0 ? "th" : "td";
                          return (
                            <CellTag key={cIdx} colSpan={cell.colSpan || undefined}>
                              {cell.text}
                            </CellTag>
                          );
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            );
          }

          const alignStyle: React.CSSProperties | undefined =
            block.align === "center" || block.align === "right"
              ? { textAlign: block.align }
              : undefined;
          const content = (
            <>
              {block.runs?.map((r, rIdx) => renderDocxRun(r, rIdx, onOpenUrl))}
              {block.images?.map((src, imgIdx) => (
                <img key={`img-${imgIdx}`} className="fp-doc-img" src={src} alt="" />
              ))}
            </>
          );

          const HeadingTag = block.level && headingTags[block.level - 1];
          if (HeadingTag) {
            return (
              <HeadingTag key={idx} style={alignStyle} data-annotation-locator={`§${idx + 1}`}>
                {content}
              </HeadingTag>
            );
          }
          if (block.list) {
            return (
              <div
                key={idx}
                className="fp-doc-listitem"
                data-annotation-locator={`§${idx + 1}`}
                style={{ paddingLeft: `${18 + (block.listLevel || 0) * 18}px`, ...alignStyle }}
              >
                <span className="fp-doc-bullet" aria-hidden="true">•</span>
                <div>{content}</div>
              </div>
            );
          }
          return (
            <p key={idx} style={alignStyle} data-annotation-locator={`§${idx + 1}`}>
              {content}
            </p>
          );
        })}
      </article>
    </div>
  );
}

function PptxSlidesPreview({ structured, annotation }: Annotated & {structured: {slides: Slide[]}}) {
  const tr = useLanguage();
  const slides = structured?.slides || [];
  const [activeSlide, setActiveSlide] = useState(0);
  useEffect(() => {
    setActiveSlide(0);
  }, [structured]);

  const current = slides[Math.min(activeSlide, slides.length - 1)] ?? slides[0];
  if (!current) return <p className="wp-empty">{tr("演示文稿中未找到幻灯片。", "No slides found in this presentation.")}</p>;

  return (
    <div className="fp-pptx-stage">
      <div className="fp-pptx-bar">
        <IconButton
          icon={ChevronLeft}
          label={tr("上一张幻灯片", "Previous slide")}
          disabled={activeSlide <= 0}
          onClick={() => setActiveSlide((v) => Math.max(0, v - 1))}
        />
        <span className="fp-pptx-counter">
          {tr("幻灯片", "Slide")} {current.number} / {slides.length}
        </span>
        <IconButton
          icon={ChevronRight}
          label={tr("下一张幻灯片", "Next slide")}
          disabled={activeSlide >= slides.length - 1}
          onClick={() => setActiveSlide((v) => Math.min(slides.length - 1, v + 1))}
        />
      </div>

      <section className="fp-slide-card" {...annotation}
        data-annotation-source-id={annotation && `${annotation["data-annotation-source-id"]}:slide:${current.number}`}
        data-annotation-locator={tr(`幻灯片 ${current.number}`, `Slide ${current.number}`)}
        aria-label={tr(`幻灯片 ${current.number}`, `Slide ${current.number}`)}>
        <header className="fp-slide-head">
          <span className="fp-slide-badge">{current.number}</span>
          <h2>{current.title}</h2>
        </header>
        <div className="fp-slide-body">
          {current.items?.length > 0 && (
            <ul className="fp-slide-list">
              {current.items.map((item, idx) => (
                <li key={idx} style={{ marginLeft: `${(item.level || 0) * 18}px` }}>
                  {item.text}
                </li>
              ))}
            </ul>
          )}
          {current.tables?.map((rows, tIdx) => (
            <div className="md-table-wrap" key={tIdx}>
              <table className="fp-doc-table">
                <tbody>
                  {rows.map((row, rIdx) => (
                    <tr key={rIdx}>
                      {row.map((cell, cIdx) => {
                        const Tag = rIdx === 0 ? "th" : "td";
                        return <Tag key={cIdx}>{cell}</Tag>;
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ))}
          {!!current.images?.length && (
            <div className="fp-slide-images">
              {current.images.map((src, iIdx) => (
                <img key={iIdx} src={src} alt="" />
              ))}
            </div>
          )}
        </div>
      </section>

      {slides.length > 1 && (
        <div className="fp-slide-strip" role="tablist" aria-label={tr("幻灯片列表", "Slides")}>
          {slides.map((s, idx) => (
            <button
              key={s.number}
              type="button"
              role="tab"
              aria-selected={idx === activeSlide}
              className={`fp-slide-pill ${idx === activeSlide ? "active" : ""}`}
              onClick={() => setActiveSlide(idx)}
            >
              <span>{s.number}</span>
              <small>{s.title}</small>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function joinNotebookSource(source: unknown) {
  if (Array.isArray(source)) return source.join("");
  return typeof source === "string" ? source : "";
}

function NotebookPreview({ content, onOpenFile, onOpenUrl, annotation }: TextProps) {
  const tr = useLanguage();
  const parsed = useMemo(() => {
    try {
      const nb = record(JSON.parse(content || "{}"));
      const metadata = record(nb.metadata);
      const lang = record(metadata.kernelspec).language || record(metadata.language_info).name || "python";
      const cells = Array.isArray(nb.cells) ? nb.cells.map(record) : [];
      return { cells, language: String(lang).toLowerCase() };
    } catch (err) {
      return { error: (err instanceof Error && err.message) || tr("无法解析 Notebook JSON。", "Could not read notebook JSON.") };
    }
  }, [content, tr]);

  if ("error" in parsed) return <Notice>{parsed.error}</Notice>;
  if (!parsed.cells.length) return <p className="wp-empty">{tr("Notebook 不包含任何单元格。", "The notebook has no cells.")}</p>;

  return (
    <div className="fp-ipynb-wrap" {...annotation}>
      {parsed.cells.map((cell, idx) => {
        const src = joinNotebookSource(cell.source);
        const locator = tr(`单元格 ${idx + 1}`, `Cell ${idx + 1}`);
        if (cell.cell_type === "markdown") {
          return (
            <div className="fp-nb-cell fp-nb-markdown" key={idx} data-annotation-locator={locator}>
              <MarkdownContent text={src} onOpenFile={onOpenFile} onOpenUrl={onOpenUrl} />
            </div>
          );
        }
        const execLabel = cell.execution_count != null ? `In [${cell.execution_count}]:` : "In [ ]:";
        const outputs = Array.isArray(cell.outputs) ? cell.outputs.map(record) : [];
        return (
          <div className="fp-nb-cell fp-nb-code" key={idx} data-annotation-locator={locator}>
            <div className="fp-nb-prompt">{execLabel}</div>
            <CodeSourceViewer content={src} language={parsed.language} locatorPrefix={`${locator} · `} />
            {outputs.length > 0 && (
              <div className="fp-nb-outputs">
                {outputs.map((out, oIdx) => {
                  if (out.output_type === "stream") {
                    return (
                      <pre key={oIdx} className="fp-nb-stream">
                        {joinNotebookSource(out.text)}
                      </pre>
                    );
                  }
                  if (out.output_type === "error") {
                    const tb = (Array.isArray(out.traceback) ? out.traceback : [])
                      .join("\n")
                      .replace(ANSI_ESCAPE_RE, "");
                    return (
                      <pre key={oIdx} className="fp-nb-error">
                        {tb || `${out.ename || "Error"}: ${out.evalue || ""}`}
                      </pre>
                    );
                  }
                  const data = record(out.data);
                  if (data["image/png"]) {
                    const b64 = joinNotebookSource(data["image/png"]).trim();
                    return (
                      <img
                        key={oIdx}
                        className="fp-nb-img"
                        src={`data:image/png;base64,${b64}`}
                        alt={tr("Notebook 输出", "Notebook output")}
                      />
                    );
                  }
                  if (data["image/jpeg"]) {
                    const b64 = joinNotebookSource(data["image/jpeg"]).trim();
                    return (
                      <img
                        key={oIdx}
                        className="fp-nb-img"
                        src={`data:image/jpeg;base64,${b64}`}
                        alt={tr("Notebook 输出", "Notebook output")}
                      />
                    );
                  }
                  if (data["image/svg+xml"]) {
                    const svgRaw = joinNotebookSource(data["image/svg+xml"]);
                    const svgUrl = `data:image/svg+xml;utf8,${encodeURIComponent(svgRaw)}`;
                    return <img key={oIdx} className="fp-nb-img" src={svgUrl} alt={tr("SVG 输出", "SVG output")} />;
                  }
                  if (data["text/markdown"]) {
                    return (
                      <MarkdownContent
                        key={oIdx}
                        text={joinNotebookSource(data["text/markdown"])}
                        onOpenFile={onOpenFile}
                        onOpenUrl={onOpenUrl}
                      />
                    );
                  }
                  if (data["text/plain"]) {
                    return (
                      <pre key={oIdx} className="fp-nb-stream">
                        {joinNotebookSource(data["text/plain"])}
                      </pre>
                    );
                  }
                  return null;
                })}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

function convertLatexToMarkdown(tex: string) {
  let src = String(tex || "").replace(/(^|[^\\])%.*$/gm, "$1");
  const title = src.match(/\\title\{([^}]*)\}/)?.[1]?.trim();
  const author = src.match(/\\author\{([^}]*)\}/)?.[1]?.trim();
  const date = src.match(/\\date\{([^}]*)\}/)?.[1]?.trim();

  const docBody = src.match(/\\begin\{document\}([\s\S]*?)\\end\{document\}/)?.[1] || src;
  let md = docBody
    .replace(/\\maketitle/g, "")
    .replace(/\\begin\{abstract\}([\s\S]*?)\\end\{abstract\}/g, "\n> **摘要**：$1\n")
    .replace(/\\section\*?\{([^}]*)\}/g, "\n## $1\n")
    .replace(/\\subsection\*?\{([^}]*)\}/g, "\n### $1\n")
    .replace(/\\subsubsection\*?\{([^}]*)\}/g, "\n#### $1\n")
    .replace(/\\textbf\{([^}]*)\}/g, "**$1**")
    .replace(/\\textit\{([^}]*)\}/g, "*$1*")
    .replace(/\\emph\{([^}]*)\}/g, "*$1*")
    .replace(/\\texttt\{([^}]*)\}/g, "`$1`")
    .replace(/\\\[([\s\S]*?)\\\]/g, (_, expr: string) => `\n\`\`\`math\n${expr.trim()}\n\`\`\`\n`)
    .replace(
      /\\begin\{(equation\*?|align\*?|gather\*?)\}([\s\S]*?)\\end\{\1\}/g,
      (_, env: string, expr: string) => `\n\`\`\`math\n\\begin{${env}}${expr}\\end{${env}}\n\`\`\`\n`,
    )
    .replace(/\\begin\{(itemize|enumerate)\}/g, "\n")
    .replace(/\\end\{(itemize|enumerate)\}/g, "\n")
    .replace(/^\s*\\item\s+/gm, "- ");

  const headerLines: string[] = [];
  if (title) headerLines.push(`# ${title}`);
  if (author || date) headerLines.push(`*${[author, date].filter(Boolean).join(" · ")}*`);
  return [...headerLines, md.trim()].filter(Boolean).join("\n\n");
}

function TexPreview({ content, onOpenFile, onOpenUrl, annotation }: TextProps) {
  const md = useMemo(() => convertLatexToMarkdown(content), [content]);
  return (
    <div className="fp-doc-stage">
      <article className="fp-doc-page" {...annotation}>
        <MarkdownContent text={md} onOpenFile={onOpenFile} onOpenUrl={onOpenUrl} />
      </article>
    </div>
  );
}

function parseSimpleMermaidFlowchart(source: string) {
  const lines = String(source || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("%%"));
  const header = lines[0]?.match(/^(?:flowchart|graph)\s+(TD|TB|LR|RL)?/i);
  if (!header) return null;
  const dir = (header[1] || "TD").toUpperCase();
  const horizontal = dir === "LR" || dir === "RL";

  const nodes = new Map<string, FlowNode>();
  const edges: {from: string, to: string, label: string}[] = [];
  const ensureNode = (rawToken: string) => {
    const m = rawToken
      .trim()
      .match(/^([A-Za-z0-9_.-]+)(?:\s*(?:\["?([^"\]]+)"?\]|\("?([^")]+)"?\)|"([^"]+)"|\{"?([^"}]+)"?\}))?$/);
    if (!m?.[1]) return null;
    const id = m[1];
    const label = m[2] || m[3] || m[4] || m[5];
    const existing = nodes.get(id);
    if (!existing) nodes.set(id, { id, label: (label || id).trim() });
    else if (label) existing.label = label.trim();
    return id;
  };

  for (const line of lines.slice(1)) {
    if (/^(?:subgraph|end|style|classDef|class|click|linkStyle)\b/i.test(line)) continue;
    const edgeMatch = line.match(/^(.+?)\s*(?:-->|---|-\.->|==>)(?:\|([^|]+)\|)?\s*(.+)$/);
    if (edgeMatch?.[1] && edgeMatch[3]) {
      const from = ensureNode(edgeMatch[1]);
      const to = ensureNode(edgeMatch[3]);
      if (from && to) {
        edges.push({ from, to, label: edgeMatch[2]?.trim() || "" });
        continue;
      }
    }
    ensureNode(line);
  }
  if (!nodes.size) return null;
  return { horizontal, nodes: [...nodes.values()], edges };
}

function MermaidPreview({ content, annotation }: TextProps) {
  const graph = useMemo(() => parseSimpleMermaidFlowchart(content), [content]);
  if (!graph) {
    return <CodeSourceViewer content={content} language="mermaid" annotation={annotation} />;
  }

  const nodeW = 164;
  const nodeH = 44;
  const gapX = graph.horizontal ? 84 : 28;
  const gapY = graph.horizontal ? 24 : 56;
  const positioned = new Map<string, FlowNode & {x: number, y: number}>();
  graph.nodes.forEach((node, idx) => {
    const x = graph.horizontal ? 28 + idx * (nodeW + gapX) : 64;
    const y = graph.horizontal ? 48 : 28 + idx * (nodeH + gapY);
    positioned.set(node.id, { ...node, x, y });
  });
  const width = graph.horizontal
    ? Math.max(320, 56 + graph.nodes.length * (nodeW + gapX) - gapX)
    : 300;
  const height = graph.horizontal
    ? 148
    : Math.max(140, 56 + graph.nodes.length * (nodeH + gapY) - gapY);

  return (
    <div className="fp-mermaid-stage" {...annotation}>
      <svg className="fp-mermaid-svg" viewBox={`0 0 ${width} ${height}`} width={width} height={height}>
        <defs>
          <marker id="fp-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
            <path d="M 0 1 L 10 5 L 0 9 z" fill="currentColor" />
          </marker>
        </defs>
        {graph.edges.map((edge, idx) => {
          const a = positioned.get(edge.from);
          const b = positioned.get(edge.to);
          if (!a || !b) return null;
          const x1 = graph.horizontal ? a.x + nodeW : a.x + nodeW / 2;
          const y1 = graph.horizontal ? a.y + nodeH / 2 : a.y + nodeH;
          const x2 = graph.horizontal ? b.x : b.x + nodeW / 2;
          const y2 = graph.horizontal ? b.y + nodeH / 2 : b.y;
          return (
            <g key={idx} className="fp-mermaid-edge">
              <line x1={x1} y1={y1} x2={x2} y2={y2} stroke="currentColor" strokeWidth="1.5" markerEnd="url(#fp-arrow)" />
              {edge.label && (
                <text x={(x1 + x2) / 2} y={(y1 + y2) / 2 - 6} textAnchor="middle">
                  {edge.label}
                </text>
              )}
            </g>
          );
        })}
        {[...positioned.values()].map((node) => (
          <g key={node.id} transform={`translate(${node.x}, ${node.y})`} className="fp-mermaid-node">
            <rect width={nodeW} height={nodeH} rx="10" />
            <text x={nodeW / 2} y={nodeH / 2 + 4} textAnchor="middle">
              {node.label.length > 20 ? node.label.slice(0, 19) + "…" : node.label}
            </text>
          </g>
        ))}
      </svg>
    </div>
  );
}

function JsonFormattedPreview({ content, annotation }: TextProps) {
  const formatted = useMemo(() => {
    try {
      return JSON.stringify(JSON.parse(content || ""), null, 2);
    } catch {
      return content || "";
    }
  }, [content]);
  return <CodeSourceViewer content={formatted} language="json" annotation={annotation} />;
}

function VideoPreview({ file, onReveal }: Pick<PreviewProps, "file" | "onReveal">) {
  const tr = useLanguage();
  const [failed, setFailed] = useState(false);
  return <div className="fp-media-stage">
    {failed ? <>
      <Notice>{tr("无法播放此视频。请刷新预览，或用本机播放器打开。", "Can’t play this video. Refresh the preview or open it in a local player.")}</Notice>
      {onReveal && <Button icon={FolderOpen} onClick={onReveal}>{tr("在 Finder 中显示", "Show in Finder")}</Button>}
    </> : <video controls playsInline preload="metadata" aria-label={file.name}
      src={file.src ?? undefined} className="fp-video" onError={() => setFailed(true)} />}
  </div>;
}

export function FilePreviewBody({
  file,
  sourceId,
  sourceLabel,
  sourceBotId,
  regionMode = false,
  viewMode = "preview",
  zoom = 1,
  line,
  endLine,
  scrollTrigger,
  onReveal,
  onOpenFile,
  onOpenUrl,
}: PreviewProps) {
  const tr = useLanguage();
  if (!file) return null;
  const source = sourceLabel || file.path || file.name;
  const annotation = source ? {
    "data-annotation-source": source,
    "data-annotation-source-id": `${sourceId || `file:${source}`}:${viewMode}`,
    "data-annotation-bot-id": sourceBotId,
  } : undefined;

  const reveal = onReveal && (
    <Button icon={FolderOpen} onClick={onReveal}>{tr("在 Finder 中显示", "Show in Finder")}</Button>
  );
  if (file.oversize || file.previewError) {
    return <div className="fp-oversize">
      {file.oversize ? <>
        {file.src && <img className="fp-oversize-thumb" alt={file.name} src={file.src} />}
        <p className="fp-oversize-msg">{file.limitMessage || tr("文件体积超出预览上限。", "The file exceeds the preview size limit.")}</p>
      </> : <Notice>{file.previewError}</Notice>}
      {reveal}
    </div>;
  }

  const partial = tr("文件较大，仅显示部分内容。", "Large file. Showing partial content.");
  function code(message: React.ReactNode) {
    return <>
      <CodeSourceViewer content={file.content} language={file.language || "text"}
        line={line} endLine={endLine} scrollTrigger={scrollTrigger} annotation={annotation} />
      {file.truncated && <p className="wp-empty">{message}</p>}
    </>;
  }
  if (viewMode === "source" && file.content != null) {
    return code(<>{tr("文件较大，仅显示前", "Large file. Showing the first")} {formatByteLimit(file.maxBytes)} {tr("内容。", " of content.")}</>);
  }

  switch (file.previewKind) {
    case "markdown":
      return (
        <div className="fp-doc-stage">
          <article className="fp-doc-page" {...annotation}>
            <MarkdownContent text={file.content || ""} onOpenFile={onOpenFile} onOpenUrl={onOpenUrl} />
          </article>
          {file.truncated && <p className="wp-empty">{partial}</p>}
        </div>
      );
    case "html":
      return <HtmlSandboxPreview html={file.renderedHtml || file.content || ""} />;
    case "svg":
      if (file.svgSrc) return <ImageStagePreview src={file.svgSrc} alt={file.name} zoom={zoom} annotation={annotation} regionMode={regionMode} />;
      break;
    case "image":
      if (file.src) return <ImageStagePreview src={file.src} alt={file.name} zoom={zoom} annotation={annotation} regionMode={regionMode} />;
      break;
    case "pdf":
      if (file.base64) {
        return (
          <Suspense fallback={<div className="wp-empty"><Spinner /> {tr("正在加载 PDF 预览…", "Loading PDF preview…")}</div>}>
            <PdfPreview annotation={annotation} base64={file.base64} zoom={zoom} regionMode={regionMode} />
          </Suspense>
        );
      }
      break;
    case "spreadsheet":
      if (file.structured && "sheets" in file.structured) return <SpreadsheetPreview annotation={annotation} structured={file.structured} />;
      break;
    case "docx":
      if (file.structured && "blocks" in file.structured) return <DocxDocumentPreview annotation={annotation} structured={file.structured} onOpenUrl={onOpenUrl} />;
      break;
    case "pptx":
      if (file.structured && "slides" in file.structured) return <PptxSlidesPreview annotation={annotation} structured={file.structured} />;
      break;
    case "ipynb":
      if (file.content != null) {
        return <NotebookPreview annotation={annotation} content={file.content} onOpenFile={onOpenFile} onOpenUrl={onOpenUrl} />;
      }
      break;
    case "tex":
      if (file.content != null) {
        return <TexPreview annotation={annotation} content={file.content} onOpenFile={onOpenFile} onOpenUrl={onOpenUrl} />;
      }
      break;
    case "mermaid":
      if (file.content != null) return <MermaidPreview annotation={annotation} content={file.content} />;
      break;
    case "json":
      if (file.content != null) return <JsonFormattedPreview annotation={annotation} content={file.content} />;
      break;
    case "audio":
      if (file.src) {
        return (
          <div className="fp-media-stage">
            <audio controls src={file.src} className="fp-audio" />
          </div>
        );
      }
      break;
    case "video":
      if (file.src) return <VideoPreview key={file.src} file={file} onReveal={onReveal} />;
      break;
    default:
      break;
  }

  if (file.src) {
    return <ImageStagePreview src={file.src} alt={file.name} zoom={zoom} annotation={annotation} regionMode={regionMode} />;
  }

  if (!file.binary && file.content != null) return code(partial);
  return <div className="fp-oversize">
    <p className="wp-empty">{tr("此文件不支持直接预览。", "A preview is unavailable for this file.")}</p>
    {reveal}
  </div>;
}

export function FilePreviewToolbarControls({
  file,
  viewMode,
  setViewMode,
  zoom,
  setZoom,
  regionMode,
  setRegionMode,
  canEdit,
  onEdit,
  onReload,
  onReveal,
}: ToolbarProps) {
  const tr = useLanguage();
  const [copied, setCopied] = useState(false);
  const toggleable = canTogglePreviewSource(file);
  const zoomable = canZoomPreview(file, viewMode);

  async function copyContent() {
    if (file?.content == null) return;
    try {
      await navigator.clipboard.writeText(file.content);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {}
  }

  return (
    <div className="fp-toolbar-actions">
      {file?.sizeBytes != null && (
        <span className="fp-size-pill">{formatByteLimit(file.sizeBytes)}</span>
      )}
      {toggleable && (
        <div className="fp-mode-toggle" role="tablist" aria-label={tr("预览模式", "Preview mode")}>
          <button
            type="button"
            role="tab"
            aria-selected={viewMode === "preview"}
            className={viewMode === "preview" ? "active" : ""}
            onClick={() => setViewMode("preview")}
          >
            {tr("预览", "Preview")}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={viewMode === "source"}
            className={viewMode === "source" ? "active" : ""}
            onClick={() => setViewMode("source")}
          >
            {tr("源码", "Source")}
          </button>
        </div>
      )}
      {zoomable && (
        <IconButton icon={Scan} className="fp-region-toggle" label={tr("框选区域", "Select region")}
          aria-pressed={regionMode} onClick={() => setRegionMode(active => !active)} />
      )}
      {zoomable && (
        <div className="fp-zoom-bar" aria-label={tr("缩放控制", "Zoom controls")}>
          <IconButton
            icon={Minus}
            label={tr("缩小预览", "Zoom out")}
            disabled={zoom <= 0.5}
            onClick={() => setZoom((z) => Math.max(0.5, Math.round((z - 0.25) * 100) / 100))}
          />
          <button
            type="button"
            className="fp-zoom-reset"
            title={tr("重置缩放", "Reset zoom")}
            onClick={() => setZoom(1)}
          >
            {Math.round(zoom * 100)}%
          </button>
          <IconButton
            icon={Plus}
            label={tr("放大预览", "Zoom in")}
            disabled={zoom >= 3}
            onClick={() => setZoom((z) => Math.min(3, Math.round((z + 0.25) * 100) / 100))}
          />
        </div>
      )}
      {file?.content != null && (
        <IconButton
          icon={copied ? Check : Copy}
          label={copied ? tr("已复制内容", "Content copied") : tr("复制文件内容", "Copy file content")}
          onClick={copyContent}
        />
      )}
      {onReveal && (
        <IconButton icon={FolderOpen} label={tr("在 Finder 中显示", "Show in Finder")} onClick={onReveal} />
      )}
      {canEdit && onEdit && (
        <IconButton icon={Pencil} label={tr("编辑页面", "Edit page")} onClick={onEdit} />
      )}
      {onReload && (
        <IconButton icon={RefreshCw} label={tr("刷新文件内容", "Reload file")} onClick={onReload} />
      )}
    </div>
  );
}
