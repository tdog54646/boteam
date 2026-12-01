import { geminiQuotaWindows } from "../desktop/antigravity-quota.mjs";

export function subscribedRailAccounts(accounts, now) {
  const groups = new Map();
  for (const account of accounts) {
    const proof = account.subscription;
    if (!proof?.key || !Number.isFinite(proof.expiresAt) || proof.expiresAt <= now) continue;
    const key = JSON.stringify([account.provider, proof.key]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(account);
  }
  return Array.from(groups.values(), bindings => {
    const ready = bindings.filter(account => account.status === "ready");
    const candidates = ready.length ? ready : bindings;
    const account = candidates.find(binding => binding.note) ?? candidates[0];
    return { ...account, email: account.subscription.email, plan: account.subscription.plan,
      bindingIds: bindings.map(binding => binding.id),
      nextExpiry: Math.min(...bindings.map(binding => binding.subscription.expiresAt)) };
  });
}

export function accountRailQuotaReadings(accounts, quotas, now) {
  const byAccount = Map.groupBy(quotas, reading => reading.accountId);
  return accounts.flatMap(account => {
    const ids = account.bindingIds || [account.id];
    const pools = new Map();
    for (const id of ids) for (const reading of byAccount.get(id) || []) {
      const pool = JSON.stringify([reading.scope, reading.model || ""]);
      const old = pools.get(pool);
      if (!old || Date.parse(reading.updatedAt) > Date.parse(old.updatedAt)) {
        pools.set(pool, id === account.id ? reading : { ...reading, accountId: account.id });
      }
    }
    const readings = [...pools.values()];
    if (account.provider !== "antigravity") return readings;

    // Both rings must describe the same Gemini reading, even when the CLI
    // reports separate limits for Pro and Flash or omits one of the periods.
    const gemini = readings.map(reading => ({ ...reading, windows: geminiQuotaWindows(reading) }))
      .filter(reading => reading.windows.some(w => w.resetsAt == null || w.resetsAt > now));
    if (!gemini.length) return [];
    const boundModel = gemini.find(reading => reading.model === account.model);
    const selected = boundModel || gemini.reduce((latest, reading) =>
      Date.parse(reading.updatedAt) > Date.parse(latest.updatedAt) ? reading : latest);
    return [selected];
  });
}
