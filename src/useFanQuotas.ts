import type { Account, Invoke, Quota } from "./model.ts";
import type { UsageInfo } from "../shared/provider-usage.mts";
import { useEffect, useEffectEvent, useState } from "react";

const none = new Set<string>();

export function useFanServices(open: boolean, invoke: Invoke) {
  const [reports, setReports] = useState<UsageInfo[]>([]);
  useEffect(() => {
    if (!open) return;
    let closed = false;
    // This reads already collected reports. Hover must not initiate a
    // credential lookup, new connection or CLI login for usage-only services.
    void invoke("providerUsageList").then(items => {
      if (!closed) setReports(items.filter(item => item.status === "ready"));
    }).catch(() => {});
    return () => { closed = true; setReports([]); };
  }, [open, invoke]);
  return reports;
}

export function useFanQuotas(open: boolean, accounts: Account[], quotas: Quota[], invoke: Invoke, lastReset: number) {
  const [pending, setPending] = useState(none);
  // Snapshots also change on every streamed message. Only a new fan opening
  // or a change to its bindings or quota windows needs another batch of reads.
  const bindings = open ? JSON.stringify(accounts.filter(a => a.status === "ready")
    .map(a => [a.id, a.provider, a.bindingRevision, a.provider === "antigravity" ? a.model : null])) : "";
  const accountsToRead = useEffectEvent(() => {
    const now = Date.now();
    const fresh = new Set((quotas || []).filter(q => Date.parse(q.updatedAt) > now - 60_000
      && q.windows.some(w => w.resetsAt == null || w.resetsAt > now)).map(q => q.accountId));
    if (lastReset) {
      for (const q of quotas || []) {
        if (q.windows.some(w => w.resetsAt === lastReset)) fresh.delete(q.accountId);
      }
    }
    return accounts.filter(a => a.status === "ready" && !fresh.has(a.id));
  });

  useEffect(() => {
    const queue = bindings ? accountsToRead() : [];
    if (!queue.length) {
      setPending(none);
      return;
    }
    let closed = false;
    setPending(new Set(queue.map(a => a.id)));
    async function readNext() {
      while (!closed && queue.length) {
        const { id: accountId, provider } = queue.shift()!;
        try {
          await invoke("settingsAccountQuota", { accountId, force: false,
            ...(provider === "antigravity" && { modelFamily: "all" }) });
        } catch {
          // Offline accounts keep their last reported windows until reset.
        }
        if (!closed) setPending(current => {
          const next = new Set(current);
          next.delete(accountId);
          return next;
        });
      }
    }
    // A passing pointer should not start native CLIs. Limit simultaneous
    // checks when several visible accounts need fresh windows.
    const timer = setTimeout(() => { void readNext(); void readNext(); }, 180);
    return () => { closed = true; clearTimeout(timer); };
  }, [bindings, invoke, lastReset]);
  return pending;
}
