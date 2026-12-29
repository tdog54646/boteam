import { useEffect, useMemo, useState } from "react";
import { Inbox, Search } from "lucide-react";
import type { RecentOutcome } from "../shared/contracts/workspace-views.mts";
import { activityLabels, activitySource, ActivityRow } from "./ActivityRow.tsx";
import type { Invoke, RendererState } from "./model.ts";
import { recentEntries, type ActivityLinks } from "./inbox.ts";
import { usePreferences } from "./preferences.tsx";
import { Modal, Notice, Spinner, errorText } from "./ui.tsx";
import "./inbox.css";

type Filter = "pending" | "done" | "failed";

export function ActivityDialog({ state, entries, invoke, open, onClose }: ActivityLinks & {
  state: RendererState; invoke: Invoke; onClose: () => void;
}) {
  const { t } = usePreferences();
  const [filter, setFilter] = useState<Filter>("pending");
  const [term, setTerm] = useState("");
  const [now, setNow] = useState(Date.now);
  const [result, setResult] = useState<{ filter: Filter; rows: RecentOutcome[]; error?: string }>();
  const labels = activityLabels(t);
  const filters: [Filter, string][] = [
    ["pending", t("等我处理", "Needs you")], ["done", labels.done], ["failed", labels.failed],
  ];
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30000);
    return () => window.clearInterval(timer);
  }, []);
  // Ignore a response for a previous filter or workspace revision. Streaming
  // text patches don't change the directory's active tasks.
  const tasks = state.view?.activity.tasks ?? state.taskTimeline;
  useEffect(() => {
    if (filter === "pending") return;
    let current = true;
    invoke("readPanel", {kind:"outcomes", status:filter}).then(({ rows }) => {
      if (current) setResult({filter, rows});
    }).catch(e => { if (current) setResult({filter, rows:[], error:errorText(e)}); });
    return () => { current = false; };
  }, [filter, tasks, invoke]);
  const outcomes = useMemo(() => result ? recentEntries(state, result.rows) : [],
    [state.chats, state.bots, state.projects, result]);
  const loading = filter !== "pending" && result?.filter !== filter;
  const error = filter !== "pending" && result?.filter === filter && result.error;
  const needle = term.trim().toLocaleLowerCase();
  const rows = (filter === "pending" ? entries : outcomes).filter(row => !needle ||
    [activitySource(row,t),row.chat,row.title,row.detail,labels[row.kind]].join(" ").toLocaleLowerCase().includes(needle));
  return <Modal title={t("活动", "Activity")} className="activity-dialog" onClose={onClose}
    headerAction={<label className="inbox-search"><Search size={14} aria-hidden/>
      <input data-autofocus type="search" value={term} onChange={e => setTerm(e.target.value)}
        aria-label={t("搜索动态", "Search activity")} placeholder={t("搜索项目、Bot 或内容", "Project, bot or text")}/>
    </label>}>
    <div className="inbox-filters" role="group" aria-label={t("任务状态", "Task status")}>
      {filters.map(([key,label]) => <button type="button" key={key} aria-pressed={filter === key} onClick={() => setFilter(key)}>
        {label}{key === "pending" && <span>{entries.length}</span>}
      </button>)}
    </div>
    <div className="inbox-body" key={filter}>
      {loading ? <Spinner /> : error ? <Notice>{error}</Notice> : !rows.length ? <div className="inbox-empty">
        <Inbox size={28} strokeWidth={1.5}/>
        <strong>{needle ? t("没有匹配的动态", "No matches") : filter === "pending"
          ? t("暂时没有需要你处理的事", "You’re all caught up") : t("没有最近记录", "No recent tasks")}</strong>
        {!needle && filter === "pending" && <p>{t("有新的提问、审批、事项或配对申请时，会显示在这里。", "Questions, approvals, items and pairing requests will appear here.")}</p>}
      </div> : <>
        {filter !== "pending" && <p className="inbox-help">{t("最近 100 条记录", "Latest 100 tasks")}</p>}
        <ul className="inbox-rows">{rows.map(entry =>
          <li key={entry.key}><ActivityRow entry={entry} now={now} open={open}/></li>)}</ul>
      </>}
    </div>
  </Modal>;
}
