import type { Task } from "../shared/renderer-models.mts";
import { useEffect, useMemo, useState } from "react";

export type TokenUsage = Map<string, {today: number, week: number, month: number}>;

export function accountTokenUsage(tasks: Task[], now = new Date()) {
  const year = now.getFullYear(), month = now.getMonth(), day = now.getDate();
  const today = +new Date(year, month, day);
  const tomorrow = +new Date(year, month, day + 1);
  const week = +new Date(year, month, day - 6);
  const monthStart = +new Date(year, month, 1);
  const earliest = Math.min(week, monthStart);
  const byAccount: TokenUsage = new Map();
  for (const task of tasks) {
    if (task.inherited || !task.accountId || task.totalTokens == null || !(task.totalTokens > 0)) continue;
    // Match profile activity: legacy completed turns can predate startedAt.
    if (!task.startedAt && task.status !== "done" && task.status !== "failed") continue;
    const date = Date.parse(task.startedAt ?? task.createdAt);
    if (!(date >= earliest && date < tomorrow)) continue;
    let totals = byAccount.get(task.accountId);
    if (!totals) {
      totals = { today: 0, week: 0, month: 0 };
      byAccount.set(task.accountId, totals);
    }
    if (date >= today) totals.today += task.totalTokens;
    if (date >= week) totals.week += task.totalTokens;
    if (date >= monthStart) totals.month += task.totalTokens;
  }
  return byAccount;
}

export function useAccountTokenUsage(tasks: Task[]) {
  const [midnight, setMidnight] = useState(() => new Date().setHours(0, 0, 0, 0));
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    function syncDay() {
      clearTimeout(timer);
      const now = new Date();
      setMidnight(new Date(now).setHours(0, 0, 0, 0));
      timer = setTimeout(syncDay, new Date(now).setHours(24, 0, 0, 0) - now.getTime());
    }
    syncDay();
    window.addEventListener("focus", syncDay);
    document.addEventListener("visibilitychange", syncDay);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("focus", syncDay);
      document.removeEventListener("visibilitychange", syncDay);
    };
  }, []);
  return useMemo(() => accountTokenUsage(tasks, new Date(midnight)), [tasks, midnight]);
}
