import type { PickId } from "./model.ts";
import { useFileMenu, useOpenInEditor } from "./fileMenu";
import { useLanguage } from "./preferences";
import { webLinkUrl } from "../shared/web-link.mts";
import React, { useCallback, useEffect, useEffectEvent, useRef, useState } from "react";
import {
  ArrowDownToLine, ArrowLeft, ArrowRight, ArrowUp, Check, ChevronRight,
  File, FilePlus2, Folder, GitBranch, RefreshCw, X,
} from "lucide-react";
import { FilePreviewBody, FilePreviewToolbarControls } from "./FilePreviewView";
import { FileCategoryGlyph } from "./MarkdownContent";
import { Button, errorText, IconButton, Notice, Spinner } from "./ui";

import type { ChangeList, DeliveryTarget } from "../shared/panel-commands.mts";
import type { PanelTarget, OpenPanel, PanelCall, FileData, FileSave, FileDraft, ViewMode } from "./panels.ts";

type Loader<T> = () => Promise<T> | null;
interface LoadValue<T> { data?: T | null, error?: string, busy?: boolean }
interface PanelViewProps {call: PanelCall, open: OpenPanel}
interface DocumentProps extends PanelViewProps {
  tab: PanelTarget;
  onSaved: PickId;
  onDraft: (draft: FileDraft | null) => void;
}
interface EditorProps extends Pick<DocumentProps, "call" | "onDraft" | "onSaved"> {
  file: FileData | null;
  directory?: string;
  draft?: FileDraft | null;
  onCancel: () => void;
}

export function usePanelLoad<T>(load: Loader<T>, source?: unknown): LoadValue<T> & {reload: () => void} {
  const [result, setResult] = useState<{load: Loader<T>, source: unknown, version: number, value: LoadValue<T>} | null>(null);
  const [version, setVersion] = useState(0);
  const reload = useCallback(() => setVersion(value => value + 1), []);
  useEffect(() => {
    let current = true;
    function done(value: LoadValue<T>) {
      if (current) setResult({ load, source, version, value });
    }
    Promise.resolve().then(load).then(data => done({ data }), (err: unknown) => done({ error: errorText(err) }));
    return () => { current = false; };
  }, [load, source, version]);
  // Hide the previous path's contents in the same render that changes the
  // address. Waiting for an effect to clear them leaves a stale, editable frame.
  return result?.load === load && result.source === source && result.version === version
    ? { ...result.value, reload } : { busy: true, reload };
}

function Loading({ load }: {load: LoadValue<unknown>}) {
  const tr = useLanguage();
  if (load.error) return <Notice>{load.error}</Notice>;
  if (load.busy) return <div className="wp-empty" role="status"><Spinner /> {tr("正在读取…", "Loading…")}</div>;
  return null;
}

export function FilesView({ initialPath = "", rootLabel, call, open }: PanelViewProps & {initialPath?: string, rootLabel?: string}) {
  const tr = useLanguage();
  const fileMenu = useFileMenu(call);
  const inEditor=useOpenInEditor(call);
  const [path, setPath] = useState(initialPath);
  const load = usePanelLoad(useCallback(() => call("panelFiles", { path }), [call, path]));
  const parent = path.split("/").slice(0, -1).join("/");
  return <>
    <div className="wp-tools">
      <IconButton icon={ArrowUp} label={tr("上一级目录", "Parent directory")} disabled={!path} onClick={() => setPath(parent)} />
      <span className="wp-tool-title" title={load.data?.root}>
        {path || rootLabel || load.data?.root?.split(/[\\/]/).filter(Boolean).at(-1) || tr("工作目录", "Working directory")}
      </span>
      <IconButton icon={FilePlus2} label={tr("在此目录新建页面", "Create page in this directory")} onClick={() => open({ type: "page", directory: path })} />
      <IconButton icon={RefreshCw} label={tr("刷新文件", "Refresh files")} onClick={load.reload} />
    </div>
    <div className="wp-scroll">
      <Loading load={load} />
      {load.data?.entries.map((entry) => {
        const directory = entry.kind === "directory";
        const Icon = directory ? Folder : File;
        const preview = () => directory ? setPath(entry.path) : open({ type: "file", path: entry.path });
        return <button className="wp-list-row" key={entry.path}
          onClick={directory?preview:()=>inEditor(entry.path,preview)} onContextMenu={event => fileMenu(event, { path: entry.path }, preview)}>
          <Icon size={16} /><span>{entry.name}</span>{directory && <ChevronRight size={13} />}
        </button>;
      })}
      {load.data && !load.data.entries.length && <p className="wp-empty">{tr("此目录为空", "This directory is empty")}</p>}
      {load.data?.truncated && <p className="wp-empty">{tr("仅显示部分文件，可按名称搜索。", "Only some files are shown. Search by name to find more.")}</p>}
    </div>
  </>;
}

interface ReviewProps {
  delivery?: DeliveryTarget;
  botId?: string;
}

function DiffView({ path, call, version, delivery, botId, committed }: ReviewProps & {
  call: PanelCall; path: string; version: ChangeList; committed: boolean;
}) {
  const tr = useLanguage();
  const comparison = version.comparison;
  const load = usePanelLoad(useCallback(() => committed && comparison
    ? call("panelDiff", { path, delivery, range:"committed", revision:comparison.revision })
    : call("panelDiff", { path, delivery }), [call, path, delivery, committed, comparison]), version);
  const label = committed && comparison?.head ? comparison.head.slice(0,10) + " · " : "";
  const sourceId = committed ? `commit:${comparison?.revision}/${path}` : `diff:${version.root}/${path}`;
  return <div className="wp-diff">
    <Loading load={load} />
    {load.data?.diff ? <pre data-annotation-source={path} data-annotation-source-id={sourceId}
      data-annotation-bot-id={botId}>{load.data.diff.split("\n").map((line, index) =>
      <span key={index} data-annotation-locator={label + tr(`差异第 ${index + 1} 行`, `Diff line ${index + 1}`)} className={
        line.startsWith("@@") ? "wp-hunk" :
        line.startsWith("+") ? "wp-add" :
        line.startsWith("-") ? "wp-remove" : undefined
      }>{line}{"\n"}</span>)}</pre> :
      load.data && <p className="wp-empty">{tr("没有可显示的文本差异", "No text diff available")}</p>}
    {load.data?.truncated && <p className="wp-empty">{tr("差异内容已截断。", "The diff is truncated.")}</p>}
  </div>;
}

export function ChangesView({ call, active, open, delivery, botId }: PanelViewProps & ReviewProps & {active:boolean}) {
  const tr = useLanguage();
  const load = usePanelLoad(useCallback(() => active ? call("panelChanges", {delivery}) : null, [call, active, delivery]));
  const [selected, setSelected] = useState("");
  const [range, setRange] = useState<"committed" | "working">();
  const current = load.data;
  const comparison = current?.comparison;
  const committed = !!comparison && (range ? range === "committed" : !!delivery || !current.files.length);
  const changes = committed ? comparison : current;
  const choose = (next: "committed" | "working") => {
    setRange(next);
    setSelected("");
  };
  const refresh = load.reload;
  useEffect(() => {
    if (!active || !delivery) return;
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [active, delivery, refresh]);
  return <>
    <div className="wp-tools">
      <GitBranch size={15} />
      <strong className="wp-tool-title" title={current?.root}>
        {current?.branch || tr("工作区变更", "Workspace changes")}
      </strong>
      {current?.repo && changes?.files && <span className="wp-stats">
        <span>+{changes.added}</span> <span>−{changes.removed}</span>
      </span>}
      <IconButton icon={RefreshCw} label={tr("刷新变更", "Refresh changes")} onClick={refresh} />
    </div>
    {comparison && current && <div className="wp-review-tabs" role="group" aria-label={tr("比较范围", "Comparison range")}>
      <button type="button" aria-pressed={committed} onClick={() => choose("committed")}>
        {tr("从基线到提交", "Committed")}{comparison.files && " · " + comparison.files.length}
      </button>
      <button type="button" aria-pressed={!committed} onClick={() => choose("working")}>
        {tr("当前未提交", "Working tree")}{current.repo && " · " + current.files.length}
      </button>
    </div>}
    <div className="wp-scroll">
      <Loading load={load} />
      {comparison && <div className="wp-review-info">
        {committed && comparison.base && comparison.head && <code title={comparison.base + " → " + comparison.head}>
          {comparison.base.slice(0,10)} → {comparison.head.slice(0,10)}
        </code>}
        {comparison.changed === true && <p role="status">{tr("当前版本与交付时不同。已提交视图保留原交付，未提交视图显示当前目录。", "The checkout has changed. Committed shows the original delivery. Working tree shows current edits.")}</p>}
        {delivery && comparison.changed === null && comparison.files && <p>{tr("无法确认当前目录是否仍为交付版本。", "The current checkout could not be verified against this delivery.")}</p>}
        {comparison.dirtyStart && <p>{tr("任务开始时已有本地改动，请核对其来源。", "Local changes existed before this task started.")}</p>}
        {comparison.incompleteOverlap && <p>{tr("部分工作树无法核对同名文件。", "Some worktrees could not be checked for overlapping paths.")}</p>}
      </div>}
      {committed && !comparison.files ? <p className="wp-empty">{tr("无法比较交付。找不到可靠的基线或交付提交。", "Cannot compare this delivery. A verified base or delivered commit is missing.")}</p>
        : current && !current.repo ? <p className="wp-empty">{tr("当前工作目录不在 Git 仓库中。", "This working directory is outside a Git repository.")}</p>
        : changes?.files && !changes.files.length && <p className="wp-empty"><Check size={16} />
          {committed ? tr("这两个提交之间没有文件变更", "No files changed between these commits") : tr("工作区没有变更", "No workspace changes")}</p>}
      {changes?.files?.map(file => <React.Fragment key={file.path}>
        <button className="wp-list-row" aria-expanded={selected === file.path}
          onContextMenu={delivery || committed ? undefined : event => open({ type: "file", path: file.path }, event)}
          onClick={() => setSelected(selected === file.path ? "" : file.path)}>
          <ChevronRight size={14} className={selected === file.path ? "wp-turned" : ""} />
          <span title={file.path}>{file.path}</span>
          <code>{file.status}</code>
          <span className="wp-stats"><span>+{file.added}</span> <span>−{file.removed}</span></span>
        </button>
        {file.overlap?.length && <small className="wp-overlap">{tr("同一文件也有改动", "Also changed by")} · {file.overlap.join(tr("、", ", "))}</small>}
        {current && selected === file.path && <DiffView path={file.path} call={call} version={current} botId={botId}
          delivery={delivery} committed={committed}/>}
      </React.Fragment>)}
    </div>
  </>;
}

function Editor({ file, draft, directory, call, onSaved, onDraft, onCancel }: EditorProps) {
  const tr = useLanguage();
  const [name, setName] = useState(draft?.name ?? file?.path ?? "");
  const [content, setContent] = useState(draft?.content ?? file?.content ?? "");
  const [saving, setSaving] = useState<Promise<FileSave> | null | undefined>(draft?.saving);
  const busy = Boolean(saving);
  const [error, setError] = useState("");
  const pending = useRef(busy);
  function change(nextName: string, nextContent: string) {
    setName(nextName);
    setContent(nextContent);
    const dirty = file ? file.content !== nextContent : Boolean(nextName || nextContent);
    onDraft(dirty ? { name: nextName, content: nextContent, file } : null);
  }
  function save() {
    if (pending.current) return;
    const filename = name.trim() || tr("未命名页面", "Untitled page");
    const path = file?.path || [directory, /\.md$/i.test(filename) ? filename : filename + ".md"].filter(Boolean).join("/");
    pending.current = true;
    setError("");
    // A chat switch can unmount this editor while IPC is in flight. Carry
    // the result with its draft so only the current editor consumes it.
    const request = call("panelSave", { path, content, revision: file?.revision ?? undefined })
      .catch((err: unknown) => ({ error: errorText(err) }));
    onDraft({ name, content, file, saving: request });
    setSaving(request);
  }
  const finishSave = useEffectEvent((saved: FileSave) => {
    pending.current = false;
    setSaving(null);
    if ("error" in saved) {
      change(name, content);
      setError(saved.error);
    } else {
      onDraft(null);
      onSaved(saved.path);
    }
  });
  useEffect(() => {
    if (!saving) return;
    let active = true;
    saving.then(result => { if (active) finishSave(result); });
    return () => { active = false; };
  }, [saving]);
  return <div className="wp-editor" onKeyDown={(event) => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
      event.preventDefault();
      save();
    }
  }}>
    <div className="wp-tools">
      <File size={15} />
      <span className="wp-tool-title" title={file?.path || directory}>
        {file?.path || (directory ? directory + "/" : tr("新建页面", "New page"))}
      </span>
      {file && <IconButton icon={X} label={tr("取消编辑", "Cancel editing")} disabled={busy} onClick={onCancel} />}
      <Button icon={ArrowDownToLine} busy={busy} onClick={save}>{tr("保存", "Save")}</Button>
    </div>
    <Notice>{error}</Notice>
    {!file && <input className="wp-page-name" aria-label={tr("页面名称", "Page name")} placeholder={tr("未命名页面", "Untitled page")}
      value={name} disabled={busy} onChange={(event) => change(event.target.value, content)} />}
    <textarea className="wp-page-content" spellCheck={false} aria-label={tr("页面内容", "Page content")} placeholder={tr("开始编写…", "Start writing…")}
      value={content} disabled={busy} onChange={(event) => change(name, event.target.value)} />
  </div>;
}

export function DocumentView({ tab, call, open, onSaved, onDraft }: DocumentProps) {
  const fileMenu = useFileMenu(call);
  const [edit, setEdit] = useState(tab.type === "file" && Boolean(tab.draft));
  const [viewMode, setViewMode] = useState<ViewMode>(() => (tab.line != null ? "source" : "preview"));
  const [zoom, setZoom] = useState(1);
  const [regionMode, setRegionMode] = useState(false);
  const load = usePanelLoad(useCallback(
    () =>
      tab.path
        ? call("panelRead", {
            path: tab.path,
            allowWorkspaceAbsolute: Boolean(tab.allowWorkspaceAbsolute),
          })
        : null,
    [call, tab.path, tab.allowWorkspaceAbsolute],
  ));
  const openPath = useEffectEvent(() => {
    setViewMode(tab.line != null ? "source" : "preview");
  });
  useEffect(() => {
    setZoom(1);
    setRegionMode(false);
    openPath();
  }, [tab.path]);
  const retryJump = useEffectEvent(() => { if (load.error) load.reload(); });
  useEffect(() => {
    if (tab.line != null) setViewMode("source");
    if (tab.jumpSeq) retryJump();
  }, [tab.line, tab.endLine, tab.jumpSeq]);

  const original = tab.draft?.file || load.data;
  if (tab.type === "page" || (edit && original)) {
    return <Editor file={tab.type === "page" ? null : original ?? null} draft={tab.draft} directory={tab.directory}
      call={call} onDraft={onDraft} onCancel={() => { onDraft(null); setEdit(false); }}
      onSaved={(path) => { setEdit(false); if (tab.path === path) load.reload(); onSaved(path); }} />;
  }
  const file = load.data;
  const displayTitle = file?.path || tab.path || "";
  const canEdit = Boolean(file && !file.binary && !file.truncated && file.editable && file.revision != null);
  const tabPath = tab.path;
  const revealFile = tabPath ? () => call("panelReveal", { path: tabPath }).catch(() => {}) : undefined;

  return <>
    <div className="wp-tools">
      <FileCategoryGlyph filePath={displayTitle} size={15} />
      <span className="wp-tool-title" title={displayTitle}
        onContextMenu={event => tabPath && fileMenu(event, { path: tabPath, line: tab.line, column: tab.column }, load.reload)}>{displayTitle}</span>
      <FilePreviewToolbarControls
        file={file}
        viewMode={viewMode}
        setViewMode={setViewMode}
        zoom={zoom}
        setZoom={setZoom}
        regionMode={regionMode}
        setRegionMode={setRegionMode}
        canEdit={canEdit}
        onEdit={() => setEdit(true)}
        onReload={load.reload}
        onReveal={file ? revealFile : undefined}
      />
    </div>
    <div className={`wp-scroll ${file ? "fp-flush-scroll" : ""}`}>
      <Loading load={load} />
      {file && (
        <FilePreviewBody
          file={file}
          sourceId={`file:${JSON.stringify([tab.botId, tab.fileTaskId, file.path])}`}
          sourceBotId={tab.botId}
          regionMode={regionMode}
          viewMode={viewMode}
          zoom={zoom}
          line={tab.line}
          endLine={tab.endLine}
          scrollTrigger={tab.jumpSeq}
          onReveal={revealFile}
          onOpenUrl={(url) => open?.({ type: "url", url })}
          onOpenFile={(ref, event) => {
            const absolute = /^(?:\/|~\/|[a-z]:[\\/])/i.test(ref.path);
            const path = absolute ? ref.path : `${file.resolvedDir}/${ref.path}`;
            const preview = () => open?.({ type: "file", ...ref, path, allowWorkspaceAbsolute: true });
            if (event) fileMenu(event, { ...ref, path }, preview);
            else preview();
          }}
        />
      )}
    </div>
  </>;
}

export function webAddress(value: string) {
  const raw = value.trim();
  if (!raw || /\s/.test(raw)) return null;
  const local = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:[/?#]|$)/i.test(raw);
  if (!/^https?:\/\//i.test(raw) && !local && !/^(?:[\w-]+\.)+[a-z]{2,}(?::\d+)?(?:[/?#]|$)/i.test(raw)) return null;
  return webLinkUrl(/^https?:\/\//i.test(raw) ? raw : (local ? "http://" : "https://") + raw);
}

export function BrowserView({ url, onNavigate, setTitle }: {url: string, onNavigate: PickId, setTitle: PickId}) {
  const tr = useLanguage();
  const guest = useRef<Electron.WebviewTag>(null);
  const [address, setAddress] = useState(url);
  const [error, setError] = useState("");
  const [controls, setControls] = useState({ back: false, forward: false, ready: false });
  useEffect(() => {
    const node = guest.current;
    if (!node) return;
    const titles = (event: Electron.PageTitleUpdatedEvent) => { if (event.title) setTitle(event.title); };
    const ready = () => setControls({ back: node.canGoBack(), forward: node.canGoForward(), ready: true });
    const nav = (event: Electron.DidNavigateEvent | Electron.DidNavigateInPageEvent) => {
      if ("isMainFrame" in event && event.isMainFrame === false) return;
      const location = event.url || node.getURL() || url;
      setError("");
      setAddress(location);
      onNavigate(location);
      ready();
    };
    const failed = (event: Electron.DidFailLoadEvent) => {
      if (event.isMainFrame && event.errorCode !== -3) setError(event.errorDescription || tr("无法打开网页。", "Could not open the page."));
    };
    node.addEventListener("dom-ready", ready);
    node.addEventListener("did-navigate", nav);
    node.addEventListener("did-navigate-in-page", nav);
    node.addEventListener("did-fail-load", failed);
    node.addEventListener("page-title-updated", titles);
    return () => {
      node.removeEventListener("dom-ready", ready);
      node.removeEventListener("did-navigate", nav);
      node.removeEventListener("did-navigate-in-page", nav);
      node.removeEventListener("did-fail-load", failed);
      node.removeEventListener("page-title-updated", titles);
    };
  }, [url, onNavigate, setTitle, tr]);
  async function navigate(event: React.FormEvent) {
    event.preventDefault();
    const next = webAddress(address);
    if (!next) { setError(tr("请输入 HTTP 或 HTTPS 网址。", "Enter an HTTP or HTTPS address.")); return; }
    setError("");
    try { await guest.current?.loadURL(next); }
    catch (err) { setError(errorText(err)); }
  }
  return <div className="wp-browser">
    <form className="wp-tools" onSubmit={navigate}>
      <IconButton icon={ArrowLeft} label={tr("网页后退", "Go back")} disabled={!controls.back} onClick={() => guest.current?.goBack()} />
      <IconButton icon={ArrowRight} label={tr("网页前进", "Go forward")} disabled={!controls.forward} onClick={() => guest.current?.goForward()} />
      <input aria-label={tr("网页地址", "Web address")} className="wp-address" value={address} onChange={(event) => setAddress(event.target.value)} />
      <IconButton icon={RefreshCw} label={tr("刷新网页", "Reload page")} disabled={!controls.ready} onClick={() => guest.current?.reload()} />
    </form>
    <Notice>{error}</Notice>
    <webview ref={guest} partition="boteam-panel-web" src={url} />
  </div>;
}
