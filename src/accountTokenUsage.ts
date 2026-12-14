import type { ViewActivity } from "../shared/contracts/workspace-views.mts";
import type { Task } from "../shared/renderer-models.mts";
import { useEffect, useMemo, useState } from "react";

import { accountTokenUsage } from "../shared/token-usage.mts";
export { accountTokenUsage, type TokenUsage } from "../shared/token-usage.mts";

export function useAccountTokenUsage(tasks: Task[], usage?: ViewActivity['usage']) {
  const [midnight, setMidnight] = useState(() => new Date().setHours(0, 0, 0, 0));
  useEffect(() => {
    if (usage) return;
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
  }, [!!usage]);
  return useMemo(() => usage ? new Map(usage) : accountTokenUsage(tasks, new Date(midnight)), [tasks, midnight, usage]);
}
