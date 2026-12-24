import { useCallback, useEffect, useRef, useState } from "react";
import { ChevronDown, RefreshCw } from "lucide-react";
import { usageDirectory, usageEnvironment, type UsageAuth, type UsageInfo, type UsageInput, type UsageProvider,
  type UsageRegion, type UsageService } from "../../shared/provider-usage.mts";
import type { Invoke, Translate } from "../model";
import { useLanguage, usePreferences } from "../preferences";
import { Button, errorText, Field, IconButton, Modal, Notice, Spinner } from "../ui";
import { UsageIcon } from "./UsageIcon";
import { Meter } from "./AccountRow";

const cli = (item:UsageService) => item.auth[0]==="cli";
export function matchingServices(term:string, values:Directory["values"]) {
  return usageDirectory.filter(({name,id,icon})=>{
    const info=values[id];
    return [name,id,icon,"仅用量","usage only",info?.login,info?.workspace,info?.plan]
      .some(field=>field?.toLowerCase().includes(term));
  });
}

export function useUsageDirectory(invoke:Invoke) {
  const [values,setValues] = useState<Partial<Record<UsageProvider,UsageInfo>>>({});
  const [pending,setPending] = useState(new Set<UsageProvider>());
  const [error,setError] = useState("");
  const active = useRef(new Set<UsageProvider>());
  const generations = useRef(new Map<UsageProvider,number>());
  const run = useCallback(async (input:UsageInput) => {
    const id = input.provider;
    if (active.current.has(id)) return;
    active.current.add(id);
    generations.current.set(id,(generations.current.get(id)||0)+1);
    setPending(new Set(active.current));
    try {
      const next = await invoke("providerUsage",input);
      setValues(old=>({...old,[id]:next}));
      return next;
    } finally {
      active.current.delete(id);
      setPending(new Set(active.current));
    }
  },[invoke]);
  const refresh = useCallback((id:UsageProvider) => {
    setError("");
    void run({action:"refresh",provider:id}).catch(err=>setError(errorText(err)));
  },[run]);
  useEffect(()=>{
    let stopped = false;
    const load = async() => {
      if (document.hidden) return;
      try {
        const revisions = new Map(generations.current);
        const items=await invoke("providerUsageList");
        if (stopped) return;
        for (const item of items) {
          const {provider,auth,status} = item;
          if (revisions.get(provider)!==generations.current.get(provider) || active.current.has(provider)) continue;
          setValues(old=>({...old,[provider]:item}));
          if (auth && auth!=="cli" && status!=="ready") refresh(provider);
        }
      } catch(err) {if (!stopped) setError(errorText(err));}
    };
    void load();
    const timer=setInterval(load,5*60_000);
    window.addEventListener("focus",load);
    return ()=>{stopped=true;clearInterval(timer);window.removeEventListener("focus",load);};
  },[invoke,refresh]);
  return {values,pending,error,run,refresh,refreshAll:()=>{
    for (const {id} of usageDirectory) if (values[id]?.auth) refresh(id);
  }};
}

type Directory = ReturnType<typeof useUsageDirectory>;

function serviceStatus(info:UsageInfo|undefined,t:Translate) {
  switch (info?.status) {
    case "missing": return t("未安装","Not installed");
    case "error": return t("刷新失败","Refresh failed");
    case "expired": return t("请重新授权","Sign in again");
    case "unavailable": return t("用量不可用","Usage unavailable");
    case "ready": return info.balances?.join(" · ") || "";
    default: return t("未登录","Signed out");
  }
}

function description(item:UsageService,t:Translate) {
  switch (item.id) {
    case "copilot": return t("使用 GitHub CLI 刷新 Copilot 用量。两个工具需登录同一账户，否则只显示对应的本机缓存。","Refreshes through GitHub CLI when it matches the Copilot CLI login. Falls back to that account’s local cache.");
    case "grok":
    case "muse": return t("使用本机 CLI 查询用量。请先登录，并确认当前版本支持 usage --json。","Sign in locally and make sure the CLI supports usage --json.");
    case "gemini": return t("授权后，使用 Gemini CLI 的现有登录查询 Google 配额。登录过期时请在 CLI 中重新登录。","Use the existing Gemini CLI login to check Google quotas. Renew expired access in the CLI.");
    default: return t("仅用于查询用量。凭据通过系统密钥存储加密，仅保存在当前设备。","For usage reports only. Credentials are encrypted with the system key store and saved on this device.");
  }
}

function UsageDialog({item,info,remove,directory,close}:{
  item:UsageService; info?:UsageInfo; remove:boolean; directory:Directory; close:()=>void;
}) {
  const t=useLanguage();
  const [auth,setAuth]=useState(info?.auth || item.auth[0]);
  const [region,setRegion]=useState<UsageRegion>(info?.region || "global");
  const [workspace,setWorkspace]=useState(info?.workspace || "");
  const [secret,setSecret]=useState("");
  const [error,setError]=useState("");
  const {id,name} = item;
  const busy=directory.pending.has(id);
  const needsSecret=auth==="cookie" || auth==="key";
  const save = async () => {
    if (auth==="cli" || busy) return;
    setError("");
    try {
      const result=await directory.run(remove?{action:"clear",provider:id}:{
        action:"save",provider:id,auth,...(needsSecret && {secret}),
        ...((id==="minimax" || id==="zcode") && {region}),
        ...(workspace.trim() && {workspace:workspace.trim()}),
      });
      if (result) close();
    } catch(err) {setError(errorText(err));}
    finally {setSecret("");}
  };
  const cancel=()=>{if (!busy) close();};
  const hint = id==="cursor" ? "WorkosCursorSessionToken" : id==="opencode-go" ? "__Host-console_session" : "_token";
  return <Modal title={remove?t("移除 "+name+" 用量连接？","Disconnect "+name+" usage?"):name+t(" 用量"," usage")}
    onClose={cancel} subtitle={remove?t("清除本机的用量设置，保留原生工具的登录。","Clear this device’s usage settings and keep CLI sign-ins."):description(item,t)}>
    <form onSubmit={e=>{e.preventDefault();void save();}}>
      {!remove && <>
        {item.auth.length>1 && <Field label={t("连接方式","Connection method")}>
          <select value={auth} disabled={busy} onChange={e=>{setAuth(e.target.value as UsageAuth);setSecret("");setError("");}}>
            {item.auth.map(method=><option key={method} value={method}>
              {method==="environment" ? t("环境变量","Environment variable") : method==="key" ? "API Key" : "Cookie"}
            </option>)}
          </select>
        </Field>}
        {(id==="minimax" || id==="zcode") && <Field label={t("区域","Region")}>
          <select value={region} disabled={busy} onChange={e=>setRegion(e.target.value==="cn"?"cn":"global")}>
            <option value="global">{t("国际","Global")}</option><option value="cn">{t("中国大陆","Mainland China")}</option>
          </select>
        </Field>}
        {auth==="environment" && <p className="pa-help">{t("使用启动 BoTeam 时的环境变量 ","Use the environment variable ")}
          <strong>{usageEnvironment[id]}</strong>{t(" 查询用量。密钥不会复制到本机数据库。"," from the BoTeam process. Its value is never stored in the database.")}</p>}
        {needsSecret && <Field label={auth==="key"?"API Key":"Cookie"} hint={auth==="cookie" ? t("只需提供 ","Only provide ")+hint : undefined}>
          <input data-autofocus type="password" autoComplete="off" maxLength={16384} required value={secret}
            disabled={busy} onChange={e=>setSecret(e.target.value)} spellCheck={false}/>
        </Field>}
        {(id==="minimax" || id==="opencode-go") && <Field label={id==="opencode-go" ?
          t("工作区 ID（多工作区时填写）","Workspace ID (for multiple workspaces)") : t("群组 ID（可选）","Group ID (optional)")}>
          <input maxLength={120} disabled={busy} value={workspace} onChange={e=>setWorkspace(e.target.value)}/>
        </Field>}
      </>}
      <Notice>{error}</Notice>
      <div className="form-actions">
        <Button disabled={busy} onClick={cancel}>{t("取消","Cancel")}</Button>
        <Button busy={busy} variant={remove?"danger":"primary"} type="submit" disabled={!remove && needsSecret && !secret.trim()}>
          {remove?t("确认移除","Disconnect"):auth==="local"?t("允许查询","Allow access"):t("验证并保存","Verify and save")}
        </Button>
      </div>
    </form>
  </Modal>;
}

export function UsageProviders({items,directory,expanded,open}:{
  items:UsageService[];directory:Directory;expanded?:string|null;open:(value:string|null)=>void;
}) {
  const {language,t}=usePreferences();
  const [dialog,setDialog]=useState<{item:UsageService; remove:boolean}|null>(null);
  const date=(value:number)=>new Date(value).toLocaleString(language,{month:"short",day:"numeric",hour:"2-digit",minute:"2-digit"});
  return <>
    {items.map(item=>{
      const {id,name}=item;
      const info=directory.values[id];
      const busy=directory.pending.has(id);
      const isOpen=expanded===id;
      const connected=!!info?.auth;
      const status=serviceStatus(info,t);
      const toggle=()=>{
        open(isOpen?null:id);
        if (!isOpen && cli(item)) directory.refresh(id);
      };
      const windows=info?.windows || [];
      const highest=[...windows].sort((a,b)=>b.used-a.used)[0];
      return <div className="pa-provider pa-only" key={id} data-provider={id}>
        <div className="pa-provider-head">
          <button type="button" className="pa-group-toggle" aria-expanded={isOpen} aria-label={name}
            aria-controls={isOpen?"pa-"+id:undefined} onClick={toggle}>
            <span className="pa-brand"><UsageIcon icon={item.icon}/><strong>{name}</strong></span>
            <span className="pa-active-name">{t("仅用量","Usage only")}</span>
            {busy?<Spinner size={14}/>:highest?<Meter compact value={{minutes:highest.minutes,remainingPercent:100-highest.used}}/>:
              <span className="pa-muted">{status}</span>}
          </button>
          <IconButton label={(isOpen?t("收起 ","Collapse "):t("展开 ","Expand "))+name} icon={ChevronDown}
            className="pa-chevron" aria-expanded={isOpen} onClick={toggle}/>
        </div>
        {isOpen && <div id={"pa-"+id} className="pa-rows pa-connection">
          {windows.map((value,index)=><div className="pa-report" key={index}>
            <span>{[value.label || info?.plan,value.resetsAt && t(date(value.resetsAt)+" 重置","Resets "+date(value.resetsAt))].filter(Boolean).join(" · ")}</span>
            <Meter value={{minutes:value.minutes,remainingPercent:100-value.used}}/>
          </div>)}
          <p className="pa-help">{info?.status==="ready" && info.updatedAt ?
            [info.login,info.plan,info.workspace,info.auth==="environment" && usageEnvironment[id],info.cached && t("本机缓存","Local cache"),t("更新于 ","Updated ")+date(info.updatedAt)].filter(Boolean).join(" · ")
            : description(item,t)}</p>
          <div className="pa-actions">
            {(connected || cli(item)) && <Button icon={RefreshCw} busy={busy} onClick={()=>directory.refresh(id)}>{t("刷新用量","Refresh usage")}</Button>}
            {!cli(item) && <Button disabled={busy} onClick={()=>setDialog({item,remove:false})}>
              {connected?t("更改连接","Edit connection"):t("连接 "+name,"Connect "+name)}</Button>}
            {!cli(item) && connected && <Button disabled={busy} onClick={()=>setDialog({item,remove:true})}>{t("移除连接","Disconnect")}</Button>}
          </div>
        </div>}
      </div>;
    })}
    {dialog && <UsageDialog {...dialog} info={directory.values[dialog.item.id]} directory={directory} close={()=>setDialog(null)}/>}
  </>;
}
