import type { BotBinding, Invoke, MemoryHistoryRow } from "./model.ts";
import { useCallback, useRef, useState } from "react";
import { ChevronRight, Undo2 } from "lucide-react";
import { useLanguage } from "./preferences";
import { useNativeCatalog } from "./useNativeCatalog";
import { Button, errorText, Modal, Notice } from "./ui";

export function Evidence({ botId, runId, suggestionId, count, invoke }: {botId: string, runId?: string, suggestionId?: string, count: number, invoke: Invoke}) {
  const t = useLanguage();
  const [open, setOpen] = useState(false);
  const id = [botId, runId, suggestionId].join("/");
  const query = useCallback(() => invoke("botMemoryEvidence", { id: botId, runId, suggestionId }),
    [invoke, botId, runId, suggestionId]);
  const sources = useNativeCatalog({ id, binding: id, fallbackKey: null, enabled: open, query });
  if (!count) return null;
  return <details className="bot-memory-proof" onToggle={e => setOpen(e.currentTarget.open)}>
    <summary>{t(`查看来源（${count} 条私聊消息）`, `View sources (${count} private messages)`)}</summary>
    {open && (sources.error ? <Notice>{sources.error}</Notice> : sources.pending ? t("正在读取…", "Loading…") :
      sources.data?.length ? sources.data.map(row => <blockquote key={row.id}>
        <small>{new Date(row.at).toLocaleString()}</small>{row.text}
      </blockquote>) : t("暂无可查看的原文，消息可能已编辑或删除。", "No original text available. The message may have been edited or deleted."))}
  </details>;
}

export function BotTidyReview({ bot, invoke }: BotBinding) {
  const t = useLanguage();
  const [selected, setSelected] = useState<string | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [error, setError] = useState("");
  const [undoing, setUndoing] = useState(false);
  const lock = useRef(false);
  const id = "bot-tidy-" + bot.id;
  const query = useCallback(async () => {
    const [rows, suggestions] = await Promise.all([invoke("botTidyHistory", {id: bot.id}), invoke("botMemorySuggestions", {id: bot.id})]);
    return { rows, suggestions };
  }, [bot.id, invoke]);
  const history = useNativeCatalog({ id, binding: [id, bot.lastTidy, bot.memoryVersion, bot.tidyUp.autoLearn].join("-"), fallbackKey: null, enabled: true, query });
  const rows = history.data?.rows || [];
  const suggestions = history.data?.suggestions || [];
  const [deciding, setDeciding] = useState(false);
  async function decide(suggestionId: string, accept: boolean) {
    if (lock.current) return;
    lock.current = true;
    setError("");
    setDeciding(true);
    try {
      await invoke("botDecideMemory", { id: bot.id, suggestionId, accept });
      await history.retry?.();
    } catch (err) { setError(errorText(err)); }
    finally { lock.current = false; setDeciding(false); }
  }
  function source(row: MemoryHistoryRow) {
    if (row.source === "undo") return t("撤销", "Undo");
    if (row.source === "turn") return t("私聊", "Private chat");
    if (row.source === "manual") return t("手动编辑", "Manual edit");
    if (row.source === "suggestion") return t("已确认的建议", "Confirmed suggestion");
    return t("记忆维护", "Memory upkeep");
  }
  const current = rows.find(row => row.id === selected);
  const latest = rows[0];
  function rowSummary(row: MemoryHistoryRow) {
    if (row.source === "undo") return t("已撤销之前的变更", "Previous changes undone");
    if (row.undone) return t("已撤销", "Undone");
    const changed = (row.learned?.length || 0) + (row.automatic?.length || 0) + (row.merged || 0) +
      (row.removed?.length || 0) + (row.replaced?.length || 0) + (row.retired?.length || 0) +
      (row.filed || []).reduce((count,topic) => count + topic.count,0);
    if (!changed && row.source === "manual") return t("已更新记忆文件", "Memory file edited");
    return t(`${changed} 条记忆变更`, `${changed} memory change${changed === 1 ? "" : "s"}`);
  }
  function open(row: MemoryHistoryRow) {
    setError("");
    setSelected(row.id);
  }
  async function undo() {
    if (lock.current || !current || current.undone || current.undoable === false) return;
    lock.current = true;
    setUndoing(true);
    setError("");
    try {
      await invoke("botUndoTidy", { id: bot.id, runId: current.id });
      await history.retry?.();
    } catch (err) { setError(errorText(err)); }
    finally { lock.current = false; setUndoing(false); }
  }
  return <section className="bot-settings-group bot-tidy-review">
    {suggestions.length > 0 && <>
      <h2>{t("待确认的记忆", "Suggested memories")}</h2>
      <p className="bot-settings-note">{t("这些习惯来自多条私聊，确认后才会写入记忆。", "These patterns appeared in multiple messages. Only confirmed suggestions are saved.")}</p>
      <div className="bot-inset">{suggestions.map(item => <div key={item.id} className="bot-memory-proposal">
        <div>{item.text}</div>
        <Evidence botId={bot.id} suggestionId={item.id} count={item.count} invoke={invoke}/>
        <div className="form-actions">
          <Button disabled={deciding || bot.tidyRunning} onClick={() => decide(item.id, false)}>{t("忽略", "Ignore")}</Button>
          <Button variant="primary" disabled={deciding || bot.tidyRunning} onClick={() => decide(item.id, true)}>{t("记住", "Remember")}</Button>
        </div>
      </div>)}</div>
    </>}
    {!current && <Notice>{error}</Notice>}
    <h2>{t("最近的整理", "Recent tidy-ups")}</h2>
    {history.error && <><Notice>{history.error}</Notice><Button onClick={history.retry}>{t("重试", "Retry")}</Button></>}
    {!latest && !history.error && !history.pending && <p className="bot-settings-note">{t("还没有记忆变更。", "No memory changes yet.")}</p>}
    {latest && <div className="bot-inset">
      {(historyOpen ? rows : [latest]).map(row => <button type="button" className="bot-tidy-row" key={row.id} onClick={() => open(row)}>
        <span>{new Date(row.at).toLocaleString()}<small>{source(row)} · {rowSummary(row)}</small></span>
        <ChevronRight size={14}/>
      </button>)}
    </div>}
    {rows.length > 1 && <Button onClick={() => setHistoryOpen(value => !value)}>{historyOpen ? t("收起历史", "Collapse history") : t("查看历史", "View history")}</Button>}
    {current && <Modal title={t("记忆整理详情", "Tidy-up details")} subtitle={[
      new Date(current.at).toLocaleString(), source(current), current.chats != null && current.chats > 0 && t(`读取 ${current.chats} 个聊天`, `${current.chats} chats read`),
      current.tookMs != null && current.tookMs > 0 && t(`用时 ${Math.max(1, Math.round(current.tookMs / 60000))} 分钟`, `${Math.max(1, Math.round(current.tookMs / 60000))} min`),
    ].filter(Boolean).join(" · ")} onClose={() => setSelected(null)}>
      {!!current.learned?.length && <section className="bot-tidy-changes"><h3>{current.source === "manual" ? t("手动添加", "Manually added") : t("你要求记住的内容", "You asked to remember")}</h3>
        <ul>{current.learned.map(line => <li key={line}>{line}</li>)}</ul></section>}
      {!!current.automatic?.length && <section className="bot-tidy-changes"><h3>{t("自动提取的记忆", "Automatically extracted")}</h3>
        <ul>{current.automatic.map(line => <li key={line}>{line}</li>)}</ul></section>}
      {!!current.removed?.length && <section className="bot-tidy-changes"><h3>{t("已移除", "Removed")}</h3>
        <ul>{current.removed.map(line => <li key={line}>{line}</li>)}</ul></section>}
      <Evidence key={current.id} botId={bot.id} runId={current.id} invoke={invoke}
        count={new Set(current.evidence?.flatMap(item => item.messageIds)).size}/>
      {current.merged != null && current.merged > 0 && <section className="bot-tidy-changes"><h3>{t("已整理", "Tidied")}</h3>
        <p>{t(`合并了 ${current.merged} 组重复记录`, `Merged ${current.merged} groups of duplicate entries`)}</p>
        {current.mergedFacts?.map(change => <details key={change.kept}><summary>{change.kept}</summary><ul>{change.archived.map(line => <li key={line}>{line}</li>)}</ul></details>)}</section>}
      {!!current.replaced?.length && <section className="bot-tidy-changes"><h3>{t("较新的事实取代了旧记录", "Superseded by newer facts")}</h3>
        {current.replaced.map(change => <p key={change.before}><del>{change.before}</del><br/>{change.after}</p>)}</section>}
      {!!current.retired?.length && <section className="bot-tidy-changes"><h3>{t("已归档", "Archived")} · memory/archive.md</h3>
        <ul>{current.retired.map(change => <li key={change.line}>{change.line}</li>)}</ul></section>}
      {current.filed?.map(({topic,count}) => <details className="bot-tidy-changes" key={topic}><summary>
        {t(`${count} 条移至`, `${count} filed in`)} memory/{topic}.md</summary>
        <ul>{current.topicLines?.[topic]?.map(line => <li key={line}>{line}</li>)}</ul></details>)}
      <p className="bot-settings-note">{current.undone ? t("已撤销本次整理。", "This tidy-up has been undone.") :
        current.source === "undo" ? t("已撤销之前的变更。", "Previous changes undone.") :
        current.undoable === false ? t("本次修改涉及敏感内容，历史中已隐藏，无法撤销。", "Sensitive changes are hidden from history and cannot be undone.") :
        t("只撤销本次仍有效的变更，保留后续编辑、主题笔记和归档。", "Undo only changes still in effect. Later edits, topic notes and archives are preserved.")}</p>
      <Notice>{error}</Notice>
      <div className="form-actions"><Button disabled={current.undone || current.undoable === false || undoing} onClick={undo}><Undo2 size={14}/>{t("撤销本次整理", "Undo tidy-up")}</Button>
        <Button data-autofocus variant="primary" onClick={() => setSelected(null)}>{t("完成", "Done")}</Button></div>
    </Modal>}
  </section>;
}
