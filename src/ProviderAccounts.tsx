import { useState } from "react";
import { ChevronDown, Plus, RefreshCw, Search, SlidersHorizontal, UsersRound, X } from "lucide-react";
import type { WorkspaceProps } from "./model";
import { isSystemAccount } from "../shared/auth-errors.mts";
import { cloudAccount, isProfileProvider, managedProviders, orderedAccounts, type ProviderAccountChange } from "../shared/provider-accounts.mts";
import { useLanguage } from "./preferences";
import { errorText, IconButton, Notice, ProviderIcon } from "./ui";
import { AccountRow, Meter } from "./provider-accounts/AccountRow";
import { accountEmail, accountName, activeLimit, waitingForReset, liveUsage, providerNames, useProviderUsage } from "./provider-accounts/usage";
import { ProviderDialogs, Switch, type Dialog } from "./provider-accounts/ProviderDialogs";
import { matchingServices, UsageProviders, useUsageDirectory } from "./provider-accounts/UsageProviders";
import "./provider-accounts.css";

export function ProviderAccounts(props: WorkspaceProps) {
  const {state,invoke,refresh} = props;
  const t = useLanguage();
  const settings = state.agentSettings.providerAccounts;
  const usage = useProviderUsage(state,invoke);
  const directory = useUsageDirectory(invoke);
  const loading = !!(usage.pending.size || directory.pending.size);
  const [query,setQuery] = useState("");
  const [open,setOpen] = useState<string|null|undefined>();
  const [dialog,show] = useState<Dialog|null>(null);
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState("");
  const [drag,setDrag] = useState<number|null>(null);
  const term = query.trim().toLowerCase();
  const search = t("搜索所有提供商和账户","Search all providers and accounts");
  const toggle = t("自动切换账户","Switch accounts automatically");
  async function change(change:ProviderAccountChange) {
    if (busy) return;
    if (change.action==="select" && (change.provider==="claude" || change.provider==="antigravity") &&
        settings?.running[change.provider]==="ask" &&
        settings.terminals?.some(item=>item.provider===change.provider && item.accountId!==change.accountId)) {
      show({kind:"terminals",provider:change.provider,accountId:change.accountId});
      return;
    }
    setBusy(true); setError("");
    try {
      await invoke("configureProviderAccounts",change);
      await refresh();
    } catch (err) {setError(errorText(err));}
    finally {setBusy(false);}
  }
  if (!settings) return null;
  const groups = managedProviders.map(provider=>{
    const name = providerNames[provider];
    const system = state.accounts.find(a=>a.provider===provider && isSystemAccount(a));
    const saved = orderedAccounts(state.accounts,provider,settings.order[provider]);
    const current = saved.find(a=>a.id===settings.selected[provider]);
    const rows = [...saved,system];
    const matches = [provider,name, provider==="codex"?"OpenAI ChatGPT":provider==="claude"?"Anthropic":provider==="antigravity"?"Google agy Gemini":provider==="opencode"?"OpenCode2":"Devin",
      t("系统默认","System default"),...rows.flatMap(a=>[a?.note,a?.name,accountEmail(a),a?.plan,a?.subscription?.plan,a?.organization])]
      .some(field=>field?.toLowerCase().includes(term));
    const hasSystem = system?.status==="ready" && system.loginState!=="signed-out";
    return {name,provider,system,saved,current,rows,matches,hasSystem};
  });
  const visible = groups.filter(group=>group.matches);
  const services=matchingServices(term,directory.values);
  const initial = groups[0]?.saved.length || !groups[1]?.saved.length ? "codex" : "claude";
  const expanded = open===undefined ? term ? visible[0]?.provider ?? services[0]?.id : initial : open;
  return <div className="page-scroll"><article className="settings-page pa-page">
    <header className="settings-heading pa-heading">
      <h1>{t("AI 账户","AI accounts")}</h1><span>{t("当前设备","This device")}</span>
    </header>
    <div className="pa-card pa-automatic">
      <div><div className="pa-auto-title">{toggle}<span>{t("测试版","Beta")}</span></div>
        <p>{settings.automatic ? t("达到用量上限时自动切换。拖动账户可调整优先级。","Switch at the usage limit. Drag accounts to change priority.")
          : t("达到用量上限时尝试下一个可用账户。","Try the next available account when a usage limit is reached.")}</p>
      </div>
      <Switch label={toggle} checked={settings.automatic} busy={busy}
        toggle={()=>settings.automatic ? change({action:"automatic",enabled:false}) : show({kind:"automatic"})}/>
    </div>
    <div className="pa-toolbar">
      <div className="pa-search">
        <Search size={15}/>
        <input type="search" aria-label={search} placeholder={search} value={query}
          onChange={e=>{setQuery(e.target.value);setOpen(undefined);}}/>
        {query && <IconButton label={t("清空搜索","Clear search")} icon={X} onClick={()=>{setQuery(""); setOpen(undefined);}}/>}
      </div>
      <IconButton icon={RefreshCw} label={t("刷新所有用量","Refresh all usage")} disabled={loading}
        className={loading?"pa-loading":""} onClick={()=>{usage.refreshAll();directory.refreshAll();}}/>
    </div>
    <Notice>{error || directory.error}</Notice>
    <div className="pa-card pa-directory">
      {[...visible.filter(item=>!isProfileProvider(item.provider)),null,...visible.filter(item=>isProfileProvider(item.provider))].map(group=>{
        if (!group) return <UsageProviders key="usage" items={services} directory={directory} expanded={expanded} open={setOpen}/>;
        const {provider,name,current,system,rows,saved,hasSystem}=group;
        const count = saved.length + Number(hasSystem);
        const isOpen = provider===expanded;
        const windows = liveUsage(state.quotas,current||system,usage.now);
        const waiting = waitingForReset(activeLimit(settings,current||system,usage.now,windows),windows);
        const tightest = windows.sort((a,b)=>a.remainingPercent-b.remainingPercent)[0];
        const reorder = (from:number,to:number) => {
          const accountIds = saved.map(a=>a.id);
          accountIds.splice(to,0,accountIds.splice(from,1)[0]!);
          void change({action:"order",provider,accountIds});
        };
        return <div className="pa-provider" key={provider} data-provider={provider}>
          <div className="pa-provider-head">
            <button type="button" className="pa-group-toggle" aria-expanded={isOpen} aria-label={name}
              aria-controls={isOpen?"pa-"+provider:undefined} onClick={()=>setOpen(isOpen?null:provider)}>
              <span className="pa-brand"><ProviderIcon provider={provider}/><strong>{name}</strong>
                <span className="pa-count" title={hasSystem ? t("账户数（含系统默认）","Accounts including system default") : t("已添加账户","Saved accounts")}><UsersRound size={12}/>{count}</span>
              </span>
              {!isOpen && <><span className="pa-active-name">{current ? [accountName(current),current.organization].filter(Boolean).join(" · ") : (hasSystem && accountEmail(system)) || t("系统默认","System default")}</span>
                {waiting ? <span className="pa-warn">{t("已达上限","Limit reached")}</span> : tightest ? <Meter value={tightest} compact/> : current && cloudAccount(current) ? <span className="pa-muted">{t("仅手动","Manual only")}</span> : (current || hasSystem) && !isProfileProvider(provider) && <span className="pa-muted">{usage.pending.has(current?.id || provider) ? t("读取中…","Loading…") : t("用量不可用","Usage unavailable")}</span>}</>}
            </button>
            <IconButton label={t("添加 "+name+" 账户","Add "+name+" account")} icon={Plus} disabled={busy} onClick={()=>show({kind:"add",provider})}/>
            <IconButton label={t(name+" 设置",name+" settings")} icon={SlidersHorizontal} onClick={()=>show({kind:"settings",provider})}/>
            <IconButton label={(isOpen?t("收起 ","Collapse "):t("展开 ","Expand "))+name} icon={ChevronDown}
              className="pa-chevron" aria-expanded={isOpen} onClick={()=>setOpen(isOpen?null:provider)}/>
          </div>
          {isOpen && <div id={"pa-"+provider} className="pa-rows">
            {isProfileProvider(provider) ? <p className="pa-default-note">{t("新聊天和终端跟随当前账户。已有会话保留原账户。","New chats and terminals use this login. Existing sessions keep their owner.")}</p>
            : !count && <p className="pa-default-note">{t("添加账户前，这台设备使用默认的 "+name+" 登录。","This device uses the default "+name+" login until you add an account.")}</p>}
            {rows.map((account,index)=><AccountRow key={account?.id || provider}
              {...{provider,account,index,settings,usage,busy,change,show,reorder,drag,setDrag,invoke}}
              total={saved.length} quotas={state.quotas}/>)}
          </div>}
        </div>;
      })}
      {!visible.length && !services.length && <div className="pa-empty" role="status">{t("没有匹配的提供商或账户","No matching providers or accounts")}</div>}
    </div>
    {dialog && <ProviderDialogs {...props} dialog={dialog} close={()=>show(null)}
      added={(provider,id)=>{
        setOpen(provider);setQuery("");show(null);
        if (id) void change({action:"select",provider,accountId:id});
      }}/>}
  </article></div>;
}
