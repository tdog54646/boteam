import type { Account, Invoke, Quota, RendererState } from "../model";
import { useCallback, useEffect, useEffectEvent, useRef, useState } from "react";
import { isSystemAccount } from "../../shared/auth-errors.mts";
import { quotaFreshFor, quotaScope, type ProviderAccountSettings, cloudAccount, isManagedProvider, isProfileProvider, subscriptionProviders, savedProviderAccount } from "../../shared/provider-accounts.mts";
import { errorText } from "../ui";

export const providerNames = { codex: "Codex", claude: "Claude", antigravity: "Antigravity", opencode: "OpenCode", devin: "Devin" };
export const accountEmail = (account?: Account) => account?.subscription?.email || account?.nativeLogin?.email || account?.email || "";
export const accountName = (account: Account) => account.note || accountEmail(account) || account.name || account.identity;

export function liveUsage(quotas: Quota[], account: Account | undefined, now: number, details=false) {
  if (!account || cloudAccount(account)) return [];
  const candidates = quotas.filter(q => q.accountId === account.id).flatMap(q => q.windows.map(w => ({
    ...w, model: q.model, updated: Date.parse(q.updatedAt),
  }))).filter(w => (w.resetsAt == null || w.resetsAt > now) && w.remainingPercent >= 0 && w.remainingPercent <= 100);
  // Prefer a shared window, then the most constrained current model.
  candidates.sort((a,b) => Number(!b.model || b.shared === true) - Number(!a.model || a.shared === true)
    || a.remainingPercent - b.remainingPercent || b.updated - a.updated);
  const windows = new Map<string, typeof candidates[number]>();
  for (const candidate of candidates) {
    const group = details ? candidate.group || (candidate.shared ? "" : candidate.model) : "";
    const key = candidate.minutes + "/" + group;
    const old = windows.get(key);
    if (!old || (details && candidate.updated > old.updated)) windows.set(key,candidate);
  }
  return [...windows.values()].sort((a,b) => a.minutes - b.minutes);
}

export type Reading = ReturnType<typeof liveUsage>[number];

export function activeLimit(settings:ProviderAccountSettings, account:Account | undefined, now:number, windows:Reading[]) {
  if (!account) return undefined;
  return settings.cooldowns.filter(c=>c.accountId===account.id && c.until>now && !(c.estimated && windows.some(w=>
    w.updated>c.recordedAt && w.updated>now-quotaFreshFor && w.updated<=now && w.remainingPercent>0 &&
    (c.scope==="all" || c.scope===(w.modelFamily || quotaScope(account.provider,w.model))))))
    .sort((a,b)=>Number(b.scope==="all")-Number(a.scope==="all") || b.until-a.until)[0];
}

export function waitingForReset(limit:ReturnType<typeof activeLimit>, windows:Reading[]) {
  return !!limit && !windows.some(w=>w.remainingPercent===0 ||
    (limit.scope!=="all" && (w.modelFamily || quotaScope(limit.scope==="fable"?"claude":"antigravity",w.model))!==limit.scope));
}

export function useProviderUsage(state: RendererState, invoke: Invoke) {
  const [now, setNow] = useState(Date.now);
  const [pending, setPending] = useState(new Set<string>());
  const [issues, setIssues] = useState<Record<string,string>>({});
  const active = useRef(new Set<string>());
  const claude = state.agentSettings.providerAccounts?.claudeUsage !== false;
  const accounts = state.accounts.filter(a => isManagedProvider(a.provider) && !isProfileProvider(a.provider) && !cloudAccount(a) &&
    (isSystemAccount(a) || savedProviderAccount(a,a.provider)));
  const bindings = JSON.stringify([claude, ...accounts.map(a=>[a.id,a.status,a.bindingRevision])]);

  const read = useCallback(async (provider: string, account?: Account, force = true) => {
    const key = !account || isSystemAccount(account) ? provider : account.id;
    if (active.current.has(key)) return;
    active.current.add(key);
    setPending(new Set(active.current));
    let issue = "";
    try {
      // An existing system binding already points to the active native login.
      // Running the launch path here would probe it a second time via ACP.
      const accountId = account?.id ?? await invoke("agentLaunchAccount", { provider, systemDefault: true });
      if (provider !== "claude" || claude)
        await invoke("settingsAccountQuota", { accountId, force, ...(provider === "antigravity" && {modelFamily:"all"}) });
    } catch (error) {
      issue = errorText(error);
    } finally {
      active.current.delete(key);
      setIssues(previous => ({ ...previous, [key]:issue }));
      setPending(new Set(active.current));
      setNow(Date.now());
    }
  }, [invoke,claude]);

  const refresh = useEffectEvent(async (force:boolean, signal?:AbortSignal) => {
    const queue = subscriptionProviders.flatMap(provider => {
      const rows = accounts.filter(a=>a.provider === provider && !isSystemAccount(a) && a.status === "ready");
      const system = accounts.find(a=>a.provider === provider && isSystemAccount(a));
      return [system,...rows].map(account=>({provider,account}));
    });
    async function next() {
      while (!signal?.aborted && queue.length) {
        const {provider,account} = queue.shift()!;
        await read(provider,account,force);
      }
    }
    await Promise.all([next(),next()]);
  });
  const [requests, setRequests] = useState(0);
  const handled = useRef(0);
  useEffect(() => {
    const controller = new AbortController();
    const start = () => {
      if (document.hidden) return;
      const force = handled.current !== requests;
      handled.current = requests;
      void refresh(force,controller.signal);
    };
    const timer = setTimeout(start, 100);
    const periodic = setInterval(start, 5 * 60_000);
    const clock = setInterval(() => setNow(Date.now()), 30_000);
    document.addEventListener("visibilitychange",start);
    return () => {
      controller.abort();
      clearTimeout(timer);
      clearInterval(periodic);
      clearInterval(clock);
      document.removeEventListener("visibilitychange",start);
    };
  }, [bindings,requests]);
  return {now, issues, pending, read, refreshAll: () => setRequests(n => n+1)};
}
