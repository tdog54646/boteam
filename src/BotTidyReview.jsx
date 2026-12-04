import React, { useCallback, useRef, useState } from "react";
import { ChevronRight, Undo2 } from "lucide-react";
import { useLanguage } from "./preferences";
import { useNativeCatalog } from "./useNativeCatalog";
import { Button, errorText, Modal, Notice } from "./ui";

export function BotTidyReview({ bot, invoke }) {
  const t = useLanguage();
  const [selected, setSelected] = useState(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [error, setError] = useState("");
  const [undoing, setUndoing] = useState(false);
  const lock = useRef(false);
  const id = "bot-tidy-" + bot.id;
  const query = useCallback(() => invoke("botTidyHistory", { id: bot.id }), [bot.id, invoke]);
  const history = useNativeCatalog({ id, binding: id + "-" + bot.lastTidy, fallbackKey: null, enabled: true, query });
  const rows = history.data || [];
  const current = rows.find(row => row.id === selected);
  const latest = rows[0];
  function rowSummary(row) {
    if (row.undone) return t("已撤销", "Undone");
    const changed = row.learned.length + row.merged + (row.replaced?.length || 0) + (row.retired?.length || 0) +
      (row.filed || []).reduce((count,topic) => count + topic.count,0);
    return t(`${changed} 条记忆变更`, `${changed} memory changes`);
  }
  function open(row) {
    setError("");
    setSelected(row.id);
  }
  async function undo() {
    if (lock.current || current.undone) return;
    lock.current = true;
    setUndoing(true);
    setError("");
    try {
      await invoke("botUndoTidy", { id: bot.id, runId: current.id });
      await history.retry();
    } catch (err) { setError(errorText(err)); }
    finally { lock.current = false; setUndoing(false); }
  }
  return <section className="bot-settings-group bot-tidy-review">
    <h2>{t("最近的整理", "Recent tidy-ups")}</h2>
    {history.error && <><Notice>{history.error}</Notice><Button onClick={history.retry}>{t("重试", "Retry")}</Button></>}
    {!latest && !history.error && !history.pending && <p className="bot-settings-note">{t("还没有记忆变更。", "No memory changes yet.")}</p>}
    {latest && <div className="bot-inset">
      {(historyOpen ? rows : [latest]).map(row => <button type="button" className="bot-tidy-row" key={row.id} onClick={() => open(row)}>
        <span>{new Date(row.at).toLocaleString()}<small>{rowSummary(row)}</small></span>
        <ChevronRight size={14}/>
      </button>)}
    </div>}
    {rows.length > 1 && <Button onClick={() => setHistoryOpen(value => !value)}>{historyOpen ? t("收起历史", "Collapse history") : t("查看历史", "View history")}</Button>}
    {current && <Modal title={t("记忆整理详情", "Tidy-up details")} subtitle={[
      new Date(current.at).toLocaleString(), t(`读取 ${current.chats} 个聊天`, `${current.chats} chats read`),
      t(`用时 ${Math.max(1, Math.round(current.tookMs / 60000))} 分钟`, `${Math.max(1, Math.round(current.tookMs / 60000))} min`),
    ].join(" · ")} onClose={() => setSelected(null)}>
      {current.learned.length > 0 && <section className="bot-tidy-changes"><h3>{t("从聊天中学到", "Learned from chats")}</h3>
        <ul>{current.learned.map(line => <li key={line}>{line}</li>)}</ul></section>}
      {current.merged > 0 && <section className="bot-tidy-changes"><h3>{t("已整理", "Tidied")}</h3>
        <p>{t(`合并了 ${current.merged} 条重复记录`, `Merged ${current.merged} repeated lines`)}</p>
        {current.mergedFacts?.map(change => <details key={change.kept}><summary>{change.kept}</summary><ul>{change.archived.map(line => <li key={line}>{line}</li>)}</ul></details>)}</section>}
      {current.replaced?.length > 0 && <section className="bot-tidy-changes"><h3>{t("较新的事实取代了旧记录", "Superseded by newer facts")}</h3>
        {current.replaced.map(change => <p key={change.before}><del>{change.before}</del><br/>{change.after}</p>)}</section>}
      {current.retired?.length > 0 && <section className="bot-tidy-changes"><h3>{t("已归档", "Archived")} · memory/archive.md</h3>
        <ul>{current.retired.map(change => <li key={change.line}>{change.line}</li>)}</ul></section>}
      {current.filed?.map(({topic,count}) => <details className="bot-tidy-changes" key={topic}><summary>
        {t(`${count} 条移至`, `${count} filed in`)} memory/{topic}.md</summary>
        <ul>{current.topicLines?.[topic]?.map(line => <li key={line}>{line}</li>)}</ul></details>)}
      <p className="bot-settings-note">{current.undone ? t("已撤销本次整理。", "This tidy-up has been undone.") :
        t("撤销将还原本次整理前的 MEMORY.md。主题文件和归档会保留副本。", "Undo restores the previous MEMORY.md. Topic and archive files keep their copies.")}</p>
      <Notice>{error}</Notice>
      <div className="form-actions"><Button disabled={current.undone || undoing} onClick={undo}><Undo2 size={14}/>{t("撤销本次整理", "Undo tidy-up")}</Button>
        <Button data-autofocus variant="primary" onClick={() => setSelected(null)}>{t("完成", "Done")}</Button></div>
    </Modal>}
  </section>;
}
