import type { ProfilePageProps } from "./model.ts";
import React, { useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Check, ExternalLink, Sparkles } from "lucide-react";
import ReactMarkdown from "react-markdown";
import { useLanguage } from "./preferences";
import { errorText, Spinner } from "./ui";
import { createSoulEditor, soulStats } from "./bot-soul-editor.mts";
import "./bot-soul-page.css";

// Keep only unconfirmed or failed drafts across panel navigation. Never put
// private profile contents in localStorage, or reuse them for another bot.
const pendingDrafts = new Map<string, ReturnType<typeof createSoulEditor>>();
const inertLinks: import("react-markdown").Components = {
  a: ({ children }) => <span>{children}</span>,
  img: ({ alt }) => <span>{alt}</span>,
};

export function BotSoulPage({ bot, invoke, onOpenFile }: ProfilePageProps) {
  const t = useLanguage();
  const { id, homePath } = bot;
  const identity = JSON.stringify([id, homePath]);
  const editor = useMemo(() => pendingDrafts.get(identity) || createSoulEditor(id, invoke), [id, identity, invoke]);
  const state = useSyncExternalStore(editor.subscribe, editor.snapshot);
  const { disk, draft, dirty, saving, generating, suggested, conflict, error } = state;
  const [mode, setMode] = useState<"read" | "edit" | null>(null);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const panelId = useId();

  useEffect(() => {
    const refresh = () => void editor.refresh();
    const flush = () => void editor.save();
    window.addEventListener("focus", refresh);
    window.addEventListener("pagehide", flush);
    return () => {
      window.removeEventListener("focus", refresh);
      window.removeEventListener("pagehide", flush);
      const current = editor.snapshot();
      if (!current.dirty && !current.suggested && !current.saving) {
        if (pendingDrafts.get(identity) === editor) pendingDrafts.delete(identity);
        return;
      }
      pendingDrafts.set(identity, editor);
      editor.save().then(saved => {
        if (saved && !editor.snapshot().dirty && pendingDrafts.get(identity) === editor)
          pendingDrafts.delete(identity);
      });
    };
  }, [editor, identity]);
  useEffect(() => { void editor.refresh(); }, [editor, bot.soulVersion, bot.memoryVersion]);
  useEffect(() => {
    if (disk && mode === null) setMode(disk.soul.trim() && !dirty && !suggested ? "read" : "edit");
    if (conflict || (error && dirty)) setMode("edit");
  }, [mode, disk, dirty, conflict, suggested, error]);

  if (!disk) return <div className="bot-soul-page">
    {error ? <div className="soul-message" role="alert">
      {errorText(error)}<button type="button" onClick={editor.refresh}>{t("重试", "Retry")}</button>
    </div> : <div className="soul-loading" role="status"><Spinner/>{t("正在读取 SOUL.md…", "Reading SOUL.md…")}</div>}
  </div>;

  const editing = mode === "edit" || conflict;
  const { lines, words } = soulStats(draft);
  const openLabel = t("作为文件打开", "Open as file");
  function edit() {
    setMode("edit");
    requestAnimationFrame(() => textarea.current?.focus());
  }
  function read() {
    if (conflict || suggested || generating) return;
    setMode("read");
    void editor.save();
  }
  function handleKeys(event: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Escape") {
      event.stopPropagation();
      read();
    } else if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
      event.preventDefault();
      event.stopPropagation();
      void editor.save({ accept: true });
    }
  }
  return <div className="bot-soul-page">
    {conflict && <div className="soul-message" role="alert">
      <span>{t("SOUL.md 已在其他位置更改，你的草稿仍在下方。", "SOUL.md changed elsewhere. Your draft is still below.")}</span>
      <button type="button" disabled={saving} onClick={editor.restore}>{t("使用磁盘版本", "Use theirs")}</button>
      <button type="button" disabled={saving} onClick={() => editor.save({ keepMine: true })}>{t("保留我的修改", "Keep mine")}</button>
    </div>}
    {!!error && <div className="soul-message" role="alert">
      <span>{errorText(error)}</span>
      <button type="button" onClick={() => dirty && !suggested ? editor.save() : editor.refresh()}>{t("重试", "Retry")}</button>
    </div>}
    <div className="bot-soul-card" data-editing={editing}>
      <div className="soul-top">
        <code>SOUL.md</code>
        <span role="status">{saving ? <><Spinner size={12}/>{t("正在保存…", "Saving…")}</>
          : dirty ? t("未保存", "Unsaved") : <><Check size={12}/>{t("已保存", "Saved")}</>}</span>
        <div role="tablist" aria-label={t("灵魂视图", "Soul view")} className="soul-modes"
          onKeyDown={event => {
            if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
            event.preventDefault();
            const index = event.key === "Home" ? 0 : event.key === "End" ? 1 : Number(!editing);
            const next = event.currentTarget.children[index];
            if (!(next instanceof HTMLButtonElement)) return;
            next.focus();
            next.click();
          }}>
          <button type="button" role="tab" aria-controls={panelId} aria-selected={!editing} tabIndex={editing ? -1 : 0}
            disabled={conflict || generating || suggested} onClick={read}>{t("阅读", "Read")}</button>
          <button type="button" role="tab" aria-controls={panelId} aria-selected={editing} tabIndex={editing ? 0 : -1}
            onClick={edit}>{t("编辑", "Edit")}</button>
        </div>
        {onOpenFile && <button className="soul-open" type="button" title={openLabel} aria-label={openLabel}
          disabled={conflict || generating || suggested}
          onClick={async () => { if (await editor.save()) onOpenFile(); }}><ExternalLink size={14}/></button>}
      </div>
      <div id={panelId} role="tabpanel" aria-label="SOUL.md" className="soul-body">
        {editing ? <textarea ref={textarea} aria-label="SOUL.md" spellCheck={false} value={draft} readOnly={generating}
          placeholder={t("写下 Bot 的职责、语气和工作方式。所有聊天都会使用这些说明，请勿写入私人信息。", "Describe how this bot works. Keep private details out of these shared instructions.")}
          onFocus={editor.refresh} onChange={event => editor.edit(event.target.value)} onKeyDown={handleKeys}
          onBlur={() => editor.save()}/>
        : <div className="bot-soul-reader markdown" onDoubleClick={edit}>
          {draft.trim() ? <ReactMarkdown skipHtml components={inertLinks}>{draft}</ReactMarkdown>
            : <p className="soul-empty">{t("还没有说明。双击或选择「编辑」开始撰写。", "No instructions yet. Double-click or select Edit to write.")}</p>}
        </div>}
      </div>
      {editing && !conflict && <div className="soul-suggest">
        {suggested ? <>
          <button type="button" disabled={saving} onClick={editor.restore}>{t("还原原文", "Restore original")}</button>
          <span role="status">{dirty ? t("建议将在确认保存后生效。", "Save to apply the suggestion.") : t("建议与原文一致。", "The suggestion matches the original.")}</span>
        </> : <button type="button" onClick={editor.suggest} disabled={dirty || generating || saving}
          title={t("参考此 Bot 最近 100 条私聊中的用户消息。", "Uses up to 100 of your latest private messages to this bot.")}>
          {generating ? <Spinner size={13}/> : <Sparkles size={13}/>}{t("根据私聊生成建议", "Suggest from private chats")}
        </button>}
        <button className="soul-save" type="button" disabled={!dirty || saving || generating}
          onClick={() => editor.save({ accept: true })}>{t("保存", "Save")}</button>
      </div>}
      <div className="soul-stats">
        <span>{t(`${lines} 行 · ${words} 个词`, `${lines} lines · ${words} words`)}</span>
        {!editing && <span>{t("双击以编辑", "Double-click to edit")}</span>}
      </div>
    </div>
  </div>;
}
