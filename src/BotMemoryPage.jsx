import React, { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { ChevronRight, ExternalLink, Pencil, Plus, Sparkles, Trash2, Undo2 } from "lucide-react";
import { webLinkUrl } from "../shared/web-link.mjs";
import { groupMemoryHistory, memoryDateLabel, memoryHistoryItem } from "./bot-memory-history-view.mjs";
import { Evidence } from "./BotTidyReview";
import { useLanguage } from "./preferences";
import { errorText, Notice } from "./ui";
import "./bot-memory-page.css";

const marks = { add:Plus, edit:Pencil, forget:Trash2, undo:Undo2, tidy:Sparkles };
const drafts = new Map();

// Keep the outstanding IPC and its input together across navigation. A returning
// page joins the same write, and a late result cannot clear a newer draft.
function trackWrite(scope, draft, fact, action) {
  const record = {draft, fact};
  drafts.set(scope,record);
  record.saving = Promise.resolve().then(action).then(() => {
    if (drafts.get(scope) === record) drafts.delete(scope);
    return "";
  }, err => {
    record.error = errorText(err);
    return record.error;
  }).finally(() => { record.saving = null; });
  return record.saving;
}

function MemoryHistory({ bot, rows, invoke, target, busy, onUndo }) {
  const t = useLanguage();
  const [expanded, setExpanded] = useState(target);
  const focus = useRef(null);
  useLayoutEffect(() => {
    if (target && rows) focus.current?.scrollIntoView({ block:"nearest" });
  }, [target, Boolean(rows)]);
  if (!rows) return null;
  if (!rows.length) return <p className="memory-empty">{t("还没有记忆更改。", "No memory changes yet.")}</p>;
  const groups = groupMemoryHistory(rows,t);
  return <>
    {target && !rows.some(row => row.id === target) &&
      <p className="memory-empty">{t("这次更改已不在历史记录中。","This change is no longer in history.")}</p>}
    {groups.map(group => <div className="memory-day" key={group.key}>
      <h2>{group.label}</h2>
      <div className="memory-group">{group.rows.map(row => {
        const {title,by,kind,removed,added} = memoryHistoryItem(row,t);
        const Icon = marks[kind];
        const open = expanded === row.id;
        const evidence = new Set(row.evidence?.flatMap(entry => entry.messageIds)).size;
        return <div className="memory-change" key={row.id} ref={target === row.id ? focus : null}>
          <button type="button" aria-expanded={open} onClick={() => setExpanded(open ? null : row.id)}>
            <span className="memory-mark"><Icon size={11}/></span>
            <span className="memory-event"><span>{title}</span><small><span title={by}>{by}</span>
              <time>{new Date(row.at).toLocaleTimeString(t("zh-CN","en-US"),{hour:"numeric",minute:"2-digit"})}</time>
            </small></span>
            <ChevronRight size={14} aria-hidden="true"/>
          </button>
          {open && <div className="memory-delta">
            {(removed.length > 0 || added.length > 0) && <div className="memory-lines">
              {removed.map((line,i) => <div key={"r"+i}><span>−</span><del>{line}</del></div>)}
              {added.map((line,i) => <div key={"a"+i}><span>+</span><ins>{line}</ins></div>)}
            </div>}
            {row.filed?.map(({topic,count}) => <details key={topic}>
              <summary>memory/{topic}.md · {count}</summary>
              {row.topicLines?.[topic]?.map((line,i) => <p key={i}>{line}</p>)}
            </details>)}
            <Evidence botId={bot.id} runId={row.id} count={evidence} invoke={invoke}/>
            {!row.undone && row.undoable !== false && <div className="memory-actions">
              <button type="button" disabled={busy} onClick={() => onUndo(row.id)}><Undo2 size={13}/>{t("撤销","Undo")}</button>
            </div>}
          </div>}
        </div>;
      })}</div>
    </div>)}
  </>;
}

function FactMetadata({ entry, invoke, onError }) {
  const t = useLanguage();
  const match = entry.source?.match(/^(.+?) <(https:\/\/[^\s<>]+)>$/);
  const url = match && webLinkUrl(match[2]);
  const label = entry.source || (entry.automatic ? t("自动记忆","Automatic") : "");
  if (!label && !entry.date) return null;
  return <small>
    {entry.date && <time dateTime={entry.date}>{memoryDateLabel(entry.date,t)}</time>}
    {label && entry.date && <span>·</span>}
    {url ? <button type="button" data-web-link={url} title={url}
      onClick={() => invoke("openExternalLink",{url}).catch(err => onError(errorText(err)))}>{match[1]} <ExternalLink size={10}/></button>
      : label && <span>{label}</span>}
  </small>;
}

function FactEditor({ draft, setDraft, conflict, busy, commit, cancel }) {
  const t = useLanguage();
  return <div className="memory-reword">
    <textarea rows={2} autoFocus maxLength={1000} aria-label={t("编辑记忆","Edit memory")} value={draft.text}
      readOnly={busy} onChange={e => setDraft({...draft,text:e.target.value})}
      onKeyDown={e => {
        if (busy || e.nativeEvent.isComposing) return;
        if (e.key === "Escape") { e.stopPropagation(); cancel(); }
        if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); if (!conflict) commit(); }
      }}/>
    {draft.protected && <p role="status">{t("此条内容不保留历史，保存修改后无法撤销。","Changes to this protected entry cannot be undone.")}</p>}
    {conflict && <p role="status">{t("文件已更新，保留了你的草稿。可将它另存为新记忆，或取消并查看最新内容。",
      "The file changed. Keep this draft as a new memory or cancel to see the current version.")}</p>}
    <div className="memory-actions">
      <button type="button" onClick={cancel} disabled={busy}>{t("取消","Cancel")}</button>
      <button type="button" className="memory-save" disabled={busy || !draft.text.trim() || draft.text === draft.fact}
        onClick={() => commit(conflict)}>{conflict ? t("另存为新记忆","Save as new") : t("保存","Save")}</button>
    </div>
  </div>;
}

export function BotMemoryPage(props) {
  const scope = JSON.stringify([props.bot.id,props.bot.homePath]);
  return <MemoryEditor key={scope} scope={scope} {...props}/>;
}

function MemoryEditor({ bot, invoke, onOpenFile, memoryRunId, scope }) {
  const t = useLanguage();
  const id = bot.id;
  const uid = useId();
  const [removing,setRemoving] = useState(null);
  const [tab,setTab] = useState(memoryRunId ? "history" : "facts");
  const [file,setFile] = useState(null);
  const [rows,setRows] = useState(null);
  const [resume] = useState(() => ({...drafts.get(scope)}));
  const [draft,setDraft] = useState(resume.draft || null);
  const [fact,setFact] = useState(resume.fact || "");
  const [error,setError] = useState(resume.error || "");
  const [feedback,setFeedback] = useState("");
  const [busy,setBusy] = useState(Boolean(resume.saving));
  const lock = useRef(busy);
  const request = useRef(0);
  const tablist = useRef(null);
  const input = useRef(null);
  const facts = file?.facts || [];
  const conflict = Boolean(draft && file && draft.revision !== file.revision);
  const load = useCallback(async () => {
    const token = ++request.current;
    try {
      const [next,history] = await Promise.all([invoke("botMemoryFacts",{id}),
        tab === "history" ? invoke("botTidyHistory",{id}) : null]);
      if (token !== request.current) return;
      setFile(next);
      setRows(history);
    } catch (err) { if (token === request.current) setError(errorText(err)); }
  },[invoke,id,tab]);
  useEffect(() => {
    load();
    window.addEventListener("focus",load);
    return () => { request.current++; window.removeEventListener("focus",load); };
  },[load,bot.memoryVersion,bot.soulVersion,bot.lastTidy]);

  const write = (entry,text) => entry ? invoke("botEditMemoryFact",{
    id,revision:entry.revision,line:entry.line,fact:entry.fact,text,
  }) : invoke("botQuickAddMemory",{id,revision:file.revision,fact:text});
  // A departing editor may save only against the exact revision it displayed.
  // Keep a failed draft in this renderer, scoped to its bot, for the next visit.
  const leave = useRef(null);
  useLayoutEffect(() => {
    leave.current = () => {
      if (lock.current) return;
      if (!fact.trim() && (!draft || draft.text === draft.fact)) {
        drafts.delete(scope);
        return;
      }
      if (!file || error || conflict || (draft && (!draft.text.trim() || draft.protected))) {
        drafts.set(scope,{draft,fact,error});
        return;
      }
      trackWrite(scope,draft,fact,() => write(draft,draft ? draft.text : fact));
    };
  });
  useLayoutEffect(() => {
    let active = true;
    if (resume.saving) resume.saving.then(message => {
      if (!active) return;
      if (!message) { setDraft(null); setFact(""); }
      setError(message);
      lock.current = false;
      setBusy(false);
      load();
    });
    const flush = () => {
      active = false;
      leave.current?.();
      leave.current = null;
    };
    window.addEventListener("pagehide",flush);
    return () => { window.removeEventListener("pagehide",flush); flush(); };
  },[scope]);

  async function mutate(action) {
    if (lock.current) return false;
    lock.current = true;
    setBusy(true);
    setFeedback("");
    setError("");
    try {
      const message = await trackWrite(scope,draft,fact,action);
      if (message) setError(message);
      return !message;
    }
    finally { await load(); setBusy(false); lock.current = false; }
  }
  function add() {
    if (!file || !fact.trim() || draft) return;
    return mutate(async () => {
      const saved = await write(null,fact);
      if (saved.revision === file.revision) setFeedback(t("这条记忆已存在。","Already remembered."));
      setFact("");
    });
  }
  function cancel() { setDraft(null); setError(""); }
  function commit(asNew = false) {
    if (!draft || !draft.text.trim() || draft.text === draft.fact) return;
    return mutate(async () => {
      await write(asNew ? null : draft,draft.text);
      setDraft(null);
    });
  }
  async function changeTab(next) {
    if (tab === next || busy) return;
    setRemoving(null);
    if (tab === "facts") {
      if (draft && draft.text !== draft.fact && (draft.protected || conflict || !draft.text.trim() || !await commit())) return;
      if (fact.trim() && !await add()) return;
      cancel();
    }
    setFeedback("");
    setTab(next);
  }
  function start(entry) {
    if (busy || fact.trim() || draft) return;
    setError(""); setFeedback(""); setRemoving(null);
    setDraft({line:entry.line,fact:entry.text,text:entry.text,protected:entry.protected,revision:file.revision});
  }
  function forget(entry) {
    const target = {...entry,revision:file.revision,fact:entry.text};
    if (entry.protected) setRemoving(target);
    else mutate(() => write(target,null));
  }
  const editor = draft && <FactEditor {...{draft,setDraft,conflict,busy,commit,cancel}}/>;
  const disabled = busy || Boolean(draft) || Boolean(fact.trim());
  return <div className="bot-memory-page">
    <div className="memory-tabs" role="tablist" aria-label={t("记忆","Memory")} ref={tablist} onKeyDown={event => {
      if (!["ArrowRight","ArrowLeft","Home","End"].includes(event.key)) return;
      event.preventDefault();
      const index = event.key === "Home" ? 0 : event.key === "End" ? 1 : Number(tab === "facts");
      const button = tablist.current.children[index];
      button.focus(); button.click();
    }}>
      {["facts","history"].map(name => <button type="button" role="tab" key={name} id={uid+name} aria-controls={uid}
        aria-selected={tab === name} tabIndex={tab === name ? 0 : -1} onClick={() => changeTab(name)}>
        {name === "facts" ? <>{t("它知道的事","What it knows")}{facts.length > 0 && <span>{facts.length}</span>}</> : t("历史记录","History")}
      </button>)}
    </div>
    {error && <div className="memory-failure"><Notice>{error}</Notice>
      <button type="button" onClick={() => { setError(""); load(); }}>{t("重新读取文件","Reload file")}</button></div>}
    <div role="tabpanel" id={uid} aria-labelledby={uid+tab} className="memory-body" key={tab}>
      {tab === "history" ? <MemoryHistory bot={bot} rows={rows} invoke={invoke} busy={busy} target={memoryRunId}
        onUndo={runId => mutate(() => invoke("botUndoTidy",{id,runId}))}/> : <>
        <div className="memory-quick" onClick={() => input.current?.focus()}>
          <Plus size={14} aria-hidden="true"/>
          <input aria-label={t("新记忆","New memory")} ref={input} placeholder={t("记住新的内容…","Remember something new…")}
            value={fact} disabled={!file || Boolean(draft)} readOnly={busy} maxLength={1000}
            onChange={e => { setFact(e.target.value); setFeedback(""); setError(""); }}
            onKeyDown={e => {
              if (busy || e.nativeEvent.isComposing) return;
              if (e.key === "Enter") { e.preventDefault(); add(); }
              if (e.key === "Escape") { e.stopPropagation(); setFact(""); setFeedback(""); e.currentTarget.blur(); }
            }}/>
          {fact.trim() && <button type="button" className="memory-save" disabled={busy} onClick={add}>{t("保存","Save")}</button>}
        </div>
        {feedback && <p className="memory-feedback" role="status">{feedback}</p>}
        {file && <>
          <div className="memory-file-bar">
            <code>MEMORY.md</code>
            <button type="button" title={t("作为文件打开","Open as file")} aria-label={t("作为文件打开","Open as file")}
              onClick={onOpenFile} disabled={disabled}><ExternalLink size={12}/></button>
            <span>{file.lineCount} / 200 {t("行","lines")}</span>
            <div className="memory-meter" title={t("每次加载前 200 行，超出的内容仍保存在文件中。","The first 200 lines load automatically. Extra lines stay in the file.")}>
              <div style={{width:Math.min(100,file.lineCount/2)+"%"}}/>
            </div>
          </div>
          <div className="memory-group">
            {conflict && editor}
            {!facts.length && !conflict && <p className="memory-empty">{t("还没有保存任何记忆。","No facts saved yet.")}</p>}
            {facts.map(entry => <div className="memory-fact" key={entry.line}>
              {!conflict && entry.line === draft?.line ? editor : <>
                <button type="button" className="memory-text" aria-disabled={disabled} onClick={() => start(entry)}>{entry.text}</button>
                <FactMetadata entry={entry} invoke={invoke} onError={setError}/>
                {removing?.line === entry.line && removing.revision === file.revision && <div className="memory-confirm" role="alert">
                  {t("忘记此条内容后无法撤销。","Forgetting this protected entry cannot be undone.")}
                  <div className="memory-actions">
                    <button type="button" autoFocus onClick={() => setRemoving(null)}>{t("取消","Cancel")}</button>
                    <button type="button" disabled={busy} onClick={() => {
                      setRemoving(null);
                      mutate(() => write(removing,null));
                    }}>{t("确认忘记","Confirm removal")}</button>
                  </div>
                </div>}
                {!disabled && <div className="memory-options">
                  <button type="button" title={t("编辑","Edit")} aria-label={t("编辑","Edit")} onClick={() => start(entry)}><Pencil size={12}/></button>
                  <button type="button" title={t("忘记","Forget")} aria-label={t("忘记","Forget")}
                    onClick={() => forget(entry)}><Trash2 size={12}/></button>
                </div>}
              </>}
            </div>)}
          </div>
        </>}
      </>}
    </div>
  </div>;
}
