import { useLanguage } from "./preferences";
import React, { useEffect, useMemo, useState } from "react";
import { Check, Copy, ExternalLink, FileCode2, FileSpreadsheet, FileText, Image as ImageIcon, Presentation } from "lucide-react";
import ReactMarkdown, { defaultUrlTransform } from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import rehypeKatex from "rehype-katex";
import katex from "katex";
import "katex/dist/katex.min.css";
import { isBotImportLink, isWorkspaceLink, workspaceLinkPattern } from "../desktop/chat-transfer.mjs";
import { classifyPreviewFile, fileBasename, parseFileReference } from "../desktop/file-preview-rules.mjs";
import { normalizeMarkdownMath } from "./markdownMath.js";

export { normalizeMarkdownMath };

const remarkPlugins = [remarkGfm, remarkMath];
const rehypePlugins = [[rehypeKatex, { strict: false, throwOnError: false }]];

const KEYWORD_RE = /\b(async|await|break|case|catch|class|const|continue|def|default|defer|delete|do|elif|else|enum|export|extends|false|finally|fn|for|from|func|function|go|if|impl|import|in|interface|let|loop|match|mod|mut|new|nil|None|null|override|package|pass|private|protected|pub|public|raise|readonly|return|select|self|static|struct|super|switch|template|then|this|throw|trait|true|try|type|typeof|undefined|union|unsafe|use|using|var|virtual|void|where|while|with|yield|SELECT|FROM|WHERE|JOIN|LEFT|RIGHT|INNER|INSERT|INTO|VALUES|UPDATE|SET|DELETE|CREATE|TABLE|INDEX|ALTER|ADD|COLUMN|PRIMARY|KEY|ORDER|BY|GROUP|LIMIT)\b/g;

export function highlightCodeLine(line, language) {
  if (!line || line.length > 600 || language === "text") return line;
  const tokens = [];
  const tokenRegex =
    /(\/\/.*$|#(?!!).*$|--\s.*$|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b0x[0-9a-fA-F]+\b|\b\d+(?:\.\d+)?\b)/gm;
  let lastIndex = 0;
  let match;
  const pushPlain = (segment, baseKey) => {
    if (!segment) return;
    let kwLast = 0;
    let kw;
    KEYWORD_RE.lastIndex = 0;
    while ((kw = KEYWORD_RE.exec(segment)) !== null) {
      if (kw.index > kwLast) tokens.push(segment.slice(kwLast, kw.index));
      tokens.push(
        <span className="tok-kw" key={`${baseKey}-k-${kw.index}`}>
          {kw[0]}
        </span>,
      );
      kwLast = kw.index + kw[0].length;
    }
    if (kwLast < segment.length) tokens.push(segment.slice(kwLast));
  };

  while ((match = tokenRegex.exec(line)) !== null) {
    if (match.index > lastIndex) {
      pushPlain(line.slice(lastIndex, match.index), lastIndex);
    }
    const val = match[0];
    const cls =
      val.startsWith("//") || val.startsWith("#") || val.startsWith("--")
        ? "tok-comment"
        : val.startsWith('"') || val.startsWith("'") || val.startsWith("`")
          ? "tok-str"
          : "tok-num";
    tokens.push(
      <span className={cls} key={`t-${match.index}`}>
        {val}
      </span>,
    );
    lastIndex = match.index + val.length;
  }
  if (lastIndex < line.length) pushPlain(line.slice(lastIndex), lastIndex);
  return tokens.length ? tokens : line;
}

function GitHubMark() {
  return (
    <svg className="md-link-glyph" width="13" height="13" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
      <path d="M8 0C3.58 0 0 3.58 0 8a8.01 8.01 0 0 0 5.47 7.59c.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z" />
    </svg>
  );
}

export function FileCategoryGlyph({ filePath, size = 14 }) {
  const spec = classifyPreviewFile(filePath || "");
  if (spec.category === "spreadsheet") return <FileSpreadsheet size={size} className="fc-spreadsheet" aria-hidden="true" />;
  if (spec.category === "presentation") return <Presentation size={size} className="fc-presentation" aria-hidden="true" />;
  if (spec.category === "image") return <ImageIcon size={size} className="fc-image" aria-hidden="true" />;
  if (spec.category === "code" || spec.category === "html") return <FileCode2 size={size} className="fc-code" aria-hidden="true" />;
  return <FileText size={size} className={`fc-${spec.category}`} aria-hidden="true" />;
}

function CodeBlock({ language, raw }) {
  const tr = useLanguage();
  const [copied, setCopied] = useState(false);

  if (language === "math" || language === "katex") {
    const html = katex.renderToString(raw.trim(), { displayMode: true, throwOnError: false, strict: false });
    return <div className="md-math-block" dangerouslySetInnerHTML={{ __html: html }} />;
  }

  const trimmed = raw.endsWith("\n") ? raw.slice(0, -1) : raw;
  const lines = trimmed.split("\n");

  async function copyCode() {
    try {
      await navigator.clipboard.writeText(raw);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {}
  }

  return (
    <div className="md-codeblock">
      <div className="md-codeblock-head">
        <span className="md-codeblock-lang">{language || "code"}</span>
        <button type="button" className="md-codeblock-copy" onClick={copyCode} aria-label={tr("复制代码", "Copy code")}>
          {copied ? <Check size={13} /> : <Copy size={13} />}
          <span>{copied ? tr("已复制", "Copied") : tr("复制", "Copy")}</span>
        </button>
      </div>
      <pre>
        <code>
          {lines.map((line, i) => (
            <React.Fragment key={i}>
              {highlightCodeLine(line, language)}
              {i < lines.length - 1 ? "\n" : ""}
            </React.Fragment>
          ))}
        </code>
      </pre>
    </div>
  );
}

function markdownUrlTransform(url) {
  if (!url) return "";
  if (isWorkspaceLink(url)) return url;
  if (/^(?:file:\/\/|sandbox:|https?:\/\/|mailto:)/i.test(url)) return url;
  if (/^(?:javascript|vbscript|data):/i.test(url.trim())) return "";
  if (url.startsWith("/") || url.startsWith("./") || url.startsWith("../") || /^[\w.\u4e00-\u9fff/-]+(?::\d+|#L\d+)?$/i.test(url)) {
    return url;
  }
  return defaultUrlTransform(url);
}

function flattenText(children) {
  let out = "";
  React.Children.forEach(children, (child) => {
    if (typeof child === "string" || typeof child === "number") out += String(child);
    else if (React.isValidElement(child) && child.props?.children) out += flattenText(child.props.children);
  });
  return out;
}

// Code spans often illustrate a path that does not exist. Resolve a short
// reference only against this answer, or verify it in the author's workspace.
function useInlineFiles(text, knownFiles, checkFiles) {
  const { references, pending } = useMemo(() => {
    const references = new Map();
    if (!checkFiles) return { references, pending: "" };
    const files = new Set([...knownFiles || []].filter(path => typeof path === "string"));
    for (const [, href] of text.matchAll(/(?<!!)\[[^\]\n]*\]\(([^)\s]+)\)/g)) {
      const ref = parseFileReference(href);
      if (ref) files.add(ref.path);
    }
    const unresolved = new Set();
    for (const [, code] of text.matchAll(/(?<!`)`([^`\n]{1,240})`(?!`)/g)) {
      const ref = parseFileReference(code);
      if (!ref || references.has(ref.path) || unresolved.has(ref.path)) continue;
      const path = ref.path;
      if (files.has(path)) { references.set(path, path); continue; }
      if (/^(?:\/|~\/|\.\.\/|[a-z]:[\\/])/i.test(path) || !/\.[a-z0-9]{1,8}$/i.test(path)) continue;
      const suffix = "/" + path.replace(/^\.\//, "");
      const matches = [...files].filter(file => file.endsWith(suffix));
      if (matches.length === 1) references.set(path, matches[0]);
      else if (path.includes("/") || ref.line || matches.length) unresolved.add(path);
    }
    return { references, pending: [...unresolved].slice(0, 64).join("\n") };
  }, [text, knownFiles, checkFiles]);
  const [verified, setVerified] = useState(null);
  useEffect(() => {
    if (!pending) return;
    let current = true;
    const timer = setTimeout(() => {
      checkFiles(pending.split("\n")).then(paths => {
        if (current) setVerified({ pending, checkFiles, paths: new Set(paths) });
      }).catch(() => {}); // A closed chat or unavailable workspace leaves plain code.
    }, 100);
    return () => { current = false; clearTimeout(timer); };
  }, [checkFiles, pending]);
  return ref => {
    if (!ref) return null;
    const path = references.get(ref.path);
    if (path) return { ...ref, path };
    if (verified?.pending === pending && verified.checkFiles === checkFiles && verified.paths.has(ref.path)) return ref;
    const explicit = /^(?:\/|~\/|\.\.\/|[a-z]:[\\/])/i.test(ref.path);
    return (explicit || (!checkFiles && (ref.path.includes("/") || ref.line))) && /\.[a-z0-9]{1,8}$/i.test(ref.path) ? ref : null;
  };
}

export function MarkdownContent({
  text,
  onOpenChatLink,
  onOpenFile,
  onOpenUrl,
  knownFiles,
  checkFiles,
}) {
  const tr = useLanguage();
  const normalizedText = useMemo(() => normalizeMarkdownMath(text), [text]);
  const inlineFile = useInlineFiles(normalizedText, knownFiles, checkFiles);
  function renderPlainTokens(value) {
    if (typeof value !== "string" || !value) return value;
    if (!value.toLowerCase().includes("boteam://")) return value;
    return value.split(workspaceLinkPattern).map((part, index) =>
      isWorkspaceLink(part) ? (
        <a
          className="chat-deeplink"
          key={index}
          href={part}
          onClick={(event) => {
            event.preventDefault();
            onOpenChatLink?.(part);
          }}
        >
          {isBotImportLink(part) ? tr("导入分享的 Bot", "Import shared bot") : part}
        </a>
      ) : (
        part
      ),
    );
  }

  return (
    <div className="markdown">
      <ReactMarkdown
        remarkPlugins={remarkPlugins}
        rehypePlugins={rehypePlugins}
        urlTransform={markdownUrlTransform}
        components={{
          p: ({ children }) => <p>{React.Children.map(children, renderPlainTokens)}</p>,
          table: ({ children }) => (
            <div className="md-table-wrap">
              <table>{children}</table>
            </div>
          ),
          pre: ({ children }) => {
            const child = React.Children.toArray(children)[0];
            if (React.isValidElement(child)) {
              const cls = String(child.props?.className || "");
              const lang = cls.match(/language-([\w+-]+)/)?.[1]?.toLowerCase() || "";
              const raw = flattenText(child.props?.children);
              return <CodeBlock language={lang} raw={raw} />;
            }
            return <pre>{children}</pre>;
          },
          code: ({ className, children, ...props }) => {
            const content = flattenText(children);
            const inline = !className && !content.includes("\n");
            if (inline && onOpenFile && content.length <= 240) {
              const parsed = inlineFile(parseFileReference(content));
              if (parsed) {
                return (
                  <button
                    type="button"
                    className="md-inline-file-code"
                    title={parsed.path === content ? content : parsed.path + (parsed.line ? ":" + parsed.line : "")}
                    onClick={() => onOpenFile(parsed)}
                    onContextMenu={event => onOpenFile(parsed, event)}
                  >
                    <code>{children}</code>
                  </button>
                );
              }
            }
            return (
              <code className={className} {...props}>
                {children}
              </code>
            );
          },
          a: ({ children, href }) => {
            if (!href) return <span>{children}</span>;
            if (isWorkspaceLink(href)) {
              return (
                <a
                  className="chat-deeplink"
                  href={href}
                  onClick={(event) => {
                    event.preventDefault();
                    onOpenChatLink?.(href);
                  }}
                >
                  {children}
                </a>
              );
            }
            if (/^https?:\/\//i.test(href)) {
              let isGithub = false;
              try {
                const parsedUrl = new URL(href);
                isGithub = parsedUrl.hostname === "github.com" || parsedUrl.hostname.endsWith(".github.com");
              } catch {}
              if (!onOpenUrl) {
                return (
                  <span className="md-ext-link" title={href}>
                    {isGithub && <GitHubMark />}
                    {children}
                  </span>
                );
              }
              return (
                <a
                  className="md-ext-link"
                  href={href}
                  title={href}
                  onClick={(event) => {
                    event.preventDefault();
                    onOpenUrl(href);
                  }}
                >
                  {isGithub && <GitHubMark />}
                  <span>{children}</span>
                  {!isGithub && <ExternalLink size={11} className="md-ext-arrow" aria-hidden="true" />}
                </a>
              );
            }
            const fileRef = parseFileReference(href);
            if (fileRef && onOpenFile) {
              const labelText = flattenText(children).trim();
              const base = fileBasename(fileRef.path);
              const isRawPathLabel =
                !labelText ||
                labelText === href ||
                labelText === fileRef.path ||
                labelText.startsWith("/") ||
                labelText.startsWith("file://");
              const displayLabel = isRawPathLabel
                ? `${base}${fileRef.line ? `:${fileRef.line}` : ""}`
                : labelText;
              const tooltip = `${fileRef.path}${fileRef.line ? `:${fileRef.line}` : ""}`;
              return (
                <button
                  type="button"
                  className="md-file-link"
                  title={tooltip}
                  onClick={() => onOpenFile(fileRef)}
                  onContextMenu={event => onOpenFile(fileRef, event)}
                >
                  <FileCategoryGlyph filePath={fileRef.path} size={13} />
                  <span>{displayLabel}</span>
                </button>
              );
            }
            return (
              <span className="link-text" title={href}>
                {children}
              </span>
            );
          },
          img: ({ alt, src }) =>
            src && /^data:image\//i.test(src) ? (
              <img className="md-inline-img" alt={alt || ""} src={src} />
            ) : (
              <span>{alt || tr("图片", "Image")}</span>
            ),
        }}
      >
        {normalizedText}
      </ReactMarkdown>
    </div>
  );
}
