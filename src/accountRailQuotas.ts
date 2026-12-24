import type { Account, Quota, QuotaWindow } from "./model.ts";
import { geminiQuotaWindows } from "../shared/antigravity-quota.mts";
import { isSystemAccount } from "../shared/auth-errors.mts";
import { cloudAccount, savedProviderAccount, subscriptionProviders } from "../shared/provider-accounts.mts";

export function onQuotaReset(deadline: number, refresh: (deadline: number) => void) {
  if (!Number.isFinite(deadline)) return;
  let timer: ReturnType<typeof setTimeout>;
  function arm() {
    const delay = Math.min(2_147_483_647, Math.max(0, deadline - Date.now()) + 1);
    timer = setTimeout(() => {
      // A long window or a corrected system clock can wake us early.
      if (Date.now() < deadline) arm();
      else refresh(deadline);
    }, delay);
  }
  arm();
  return () => clearTimeout(timer);
}

export function subscribedRailAccounts(accounts: Account[], now: number) {
  type Binding = {account: Account, proof: Account["subscription"]};
  const groups = new Map<string, [Binding, ...Binding[]]>();
  for (const account of accounts) {
    const evidence = account.subscription;
    const proof = evidence?.key && Number.isFinite(evidence.expiresAt) && evidence.expiresAt > now ? evidence : undefined;
    if (!subscriptionProviders.some(provider => provider === account.provider) || account.loginState === "signed-out" ||
      account.loginState === "gateway" || (account.identity && cloudAccount(account))) continue;
    // A native login or a saved binding can have usage without a paid tier.
    // Only fresh provider evidence can group two bindings as one quota pool.
    if (!proof && !(account.status === "ready" && account.identity &&
      (isSystemAccount(account) || savedProviderAccount(account, account.provider)))) continue;
    const key = JSON.stringify([account.provider, proof ? "payer" : "binding", proof?.key || account.id]);
    const bindings = groups.get(key);
    if (bindings) bindings.push({account, proof});
    else groups.set(key, [{account, proof}]);
  }
  return Array.from(groups.values(), bindings => {
    const ready = bindings.filter(({account}) => account.status === "ready");
    const candidates = ready.length ? ready : bindings;
    const {account, proof} = candidates.find(binding => binding.account.note) ?? candidates[0] ?? bindings[0];
    const nativeLogin = account.nativeLogin && account.nativeLogin.expiresAt > now ? account.nativeLogin : undefined;
    return { ...account, subscription: proof, nativeLogin, email: proof?.email || nativeLogin?.email || account.email, plan: proof?.plan || account.plan,
      bindingIds: bindings.map(binding => binding.account.id),
      nextExpiry: Math.min(nativeLogin?.expiresAt ?? Infinity, ...bindings.map(binding => binding.proof?.expiresAt ?? Infinity)) };
  });
}

export function accountRailQuotaReadings(accounts: (Account & {bindingIds?: string[]})[], quotas: Quota[], now: number) {
  const byAccount = Map.groupBy(quotas, reading => reading.accountId);
  return accounts.flatMap(account => {
    const ids = account.bindingIds || [account.id];
    const pools = new Map<string, Quota>();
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
    const gemini = readings.map(reading => ({ ...reading, windows: geminiQuotaWindows(reading) as QuotaWindow[] }))
      .filter(reading => reading.windows.some(w => w.resetsAt == null || w.resetsAt > now));
    if (!gemini.length) return [];
    const boundModel = gemini.find(reading => reading.model === account.model);
    const selected = boundModel || gemini.reduce((latest, reading) =>
      Date.parse(reading.updatedAt) > Date.parse(latest.updatedAt) ? reading : latest);
    return [selected];
  });
}
