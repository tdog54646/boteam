import React from "react";
import { maintenanceIssues, memorySkipReasons } from "../shared/bot-maintenance-issues.mjs";
import { useLanguage } from "./preferences";

function outcome(run, patrol, t) {
  if (!run) return t("尚未运行", "Not run yet");
  if (run.status === "failed") return t("未完成", "Failed");
  if (run.status === "interrupted") return t("已中断", "Interrupted");
  if (run.status === "legacy") return t("未记录结果", "Result unavailable");
  if (run.status === "partial") return t("部分完成", "Partially completed");
  if (patrol && run.added === 0) return t("没有新建议", "No new suggestions");
  if (patrol && run.added > 0) return t(`新增 ${run.added} 条建议`, `${run.added} new suggestion${run.added === 1 ? "" : "s"}`);
  if (!patrol && run.added > 0) {
    const proposals = t(`${run.added} 条建议待确认`, `${run.added} pending suggestion${run.added === 1 ? "" : "s"}`);
    return run.changes ? t(`${run.changes} 条记忆变更`, `${run.changes} memory changes`) + " · " + proposals : proposals;
  }
  if (!patrol && !run.changes && run.skipped?.length)
    return t(`已跳过 ${run.skipped.length} 项`, `Skipped ${run.skipped.length} item(s)`);
  if (!patrol && run.changes === 0) return t("无需整理", "No changes needed");
  if (!patrol && run.changes > 0) return t(`${run.changes} 条记忆变更`, `${run.changes} memory change${run.changes === 1 ? "" : "s"}`);
  return t("已完成", "Completed");
}

function RunTime({ at }) {
  const t = useLanguage();
  const date = new Date(at);
  return <time dateTime={date.toISOString()}>{date.toLocaleString(t("zh-CN","en-US"), {
    month:"short", day:"numeric", hour:"2-digit", minute:"2-digit",
  })}</time>;
}

export function MaintenanceSummary({ bot, patrol }) {
  const t = useLanguage();
  if (patrol ? bot.patrolRunning : bot.tidyRunning) return t("运行中", "Running");
  const last = (patrol ? bot.patrolRuns : bot.tidyRuns)?.[0];
  return <><span>{outcome(last, patrol, t)}</span>{last && <RunTime at={last.at}/>}</>;
}

function runDetails(run, patrol, t) {
  if (run.status === "legacy") return t("旧版只记录了时间，重新运行即可查看结果。", "Only the time was recorded. Run again to see the result.");
  if (run.status === "interrupted" && !run.issues?.length) return t("运行已中断，请重新运行。", "The run was interrupted. Try again.");
  if (run.status === "failed" && !run.issues?.length) return t(...maintenanceIssues.unknown);
  if (patrol && run.status === "partial" && run.added != null)
    return t(`新增 ${run.added} 条建议`, `${run.added} new suggestion${run.added === 1 ? "" : "s"}`);
  if (!patrol && run.checked != null)
    return t(`已检查 ${run.checked} 条消息`, `Checked ${run.checked} message${run.checked === 1 ? "" : "s"}`);
}

export function BotMaintenanceHistory({ bot, patrol }) {
  const t = useLanguage();
  const runs = (patrol ? bot.patrolRuns : bot.tidyRuns) || [];
  const running = patrol ? bot.patrolRunning : bot.tidyRunning;
  return <section className="bot-settings-group bot-maintenance-history">
    <h2>{t("最近运行", "Recent runs")}</h2>
    {!runs.length ? <p className="bot-settings-note">{running ? t("运行中", "Running") : t("尚未运行", "Not run yet")}</p> :
      <ol className="bot-inset">
        {runs.slice(0, 5).map((run, index) => {
          const detail = runDetails(run, patrol, t);
          return <li key={run.at + "-" + index}>
            <div className="bot-maintenance-result">
              <span>{outcome(run, patrol, t)}</span>
              <small>{run.trigger === "recheck" ? t("重新检查", "Recheck") : run.trigger === "manual" ? t("手动", "Manual") : run.trigger === "auto" ? t("自动", "Automatic") : t("旧版记录", "Legacy")} · <RunTime at={run.at}/></small>
            </div>
            {detail && <p>{detail}</p>}
            {!!run.skipped?.length && <details className="bot-tidy-skipped">
              <summary>{t("查看跳过原因", "Why items were skipped")}</summary>
              {[...new Set(run.skipped)].map(code => <p key={code}>
                {t(...memorySkipReasons[code])} · {run.skipped.filter(value => value === code).length}
              </p>)}
            </details>}
            {run.issues?.map(({ code, source }, i) => <p key={i}>
              {source && <span>{source} · </span>}
              {t(...(Object.hasOwn(maintenanceIssues, code) ? maintenanceIssues[code] : maintenanceIssues.unknown))}
            </p>)}
          </li>;
        })}
      </ol>}
  </section>;
}
