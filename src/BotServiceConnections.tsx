import { useCallback, useEffect, useRef, useState } from "react";
import { Button, Field, Notice, errorText } from "./ui";
import { ToolKeyForm, ToolRemoteSignIn } from "./BotConnectorTool";
import { useLanguage } from "./preferences";
import { readServiceAccounts, useBotService, type ConnectorProps, type ToolRow } from "./botServices";
import { requestSequence } from "./requestSequence";

import type { ServiceStatus, ServiceReplies, ToolState } from "../desktop/bot-service-types.mts";
interface ServiceProps extends ConnectorProps {
  initialApp?: string;
  accountId?: string;
  onRemoved: () => void;
  onOpenGoogle: () => void;
}

const services: Record<string, string> = {slack:"Slack",gmail:"Gmail",googlecalendar:"Google Calendar",googledrive:"Google Drive",github:"GitHub",linear:"Linear"};

export function BotServiceConnections({bot,invoke,initialApp="",accountId,onRemoved,onOpenGoogle,onChange}: ServiceProps) {
  const t=useLanguage();
  const [status,setStatus]=useState<ServiceStatus | null>(null), [accounts,setAccounts]=useState<ServiceReplies["accounts"]>([]);
  const [suggested,setSuggested]=useState<ServiceReplies["sharedSetup"]>([]);
  const [editing,setEditing]=useState(false), [key,setKey]=useState("");
  const [catalog,setCatalog]=useState<ServiceReplies["apps"] | null>(null), [search,setSearch]=useState("");
  const [setupApp,setSetupApp]=useState(initialApp);
  const [busy,setBusy]=useState(false), [error,setError]=useState("");
  const live=useRef(false);
  const action=useBotService(invoke,bot.id);
  const [reads]=useState(requestSequence);
  const refresh=useCallback(async()=>{
    const current=reads.begin();
    const result=await readServiceAccounts(action,current,setStatus);
    if (!current() || !result) return;
    setStatus(result.status);
    setAccounts(result.accounts);
  },[action,reads]);
  useEffect(()=>{
    live.current=true;
    let current=true;
    action("sharedSetup").then(rows=>{if(current)setSuggested(rows.filter(r=>r.kind==="connector"));}).catch((e: unknown)=>{if(current)setError(errorText(e));});
    refresh().catch((e: unknown)=>{if(live.current)setError(errorText(e));});
    return ()=>{current=false;live.current=false;reads.cancel();};
  },[action,refresh,reads]);
  useEffect(()=>{
    if (!status?.pending || busy) return;
    const timer=setTimeout(()=>{refresh().catch((e: unknown)=>{if(live.current)setError(errorText(e));});},4000);
    return ()=>clearTimeout(timer);
  },[status,busy,refresh]);
  async function run(work: () => Promise<unknown>) {
    if (busy) return;
    reads.cancel();
    setBusy(true);setError("");
    try {await work(); if(live.current){await refresh();onChange?.();}}
    catch(e){if(live.current)setError(errorText(e));}
    finally {if(live.current)setBusy(false);}
  }
  async function apps(more=false) {
    const next=await action("apps",{search,cursor:more ? catalog?.cursor : undefined});
    setCatalog(more && catalog ? {...next,apps:[...catalog.apps,...next.apps]} : next);
  }
  if (accountId) {
    const row=accounts.find(a=>a.id===accountId);
    const wait=status?.waits.find(w=>w.app===initialApp);
    return <section className="connector-tool-detail">
      {row && <p>{({active:t("已连接","Connected"),expired:t("需要重新登录","Sign in again"),failed:t("授权未完成","Sign-in unfinished")})[row.status]} · {row.label || initialApp}</p>}
      {wait ? <div className="form-actions"><Button disabled={busy} onClick={()=>run(()=>action("reopenConnect",{accountId:wait.accountId}))}>{t("重新打开页面","Open page again")}</Button>
        <Button disabled={busy} onClick={()=>run(()=>action("cancelConnect",{accountId:wait.accountId}))}>{t("取消登录","Cancel sign-in")}</Button></div> :
        row && row.status!=="active" && <Button disabled={busy || bot.paused} onClick={()=>run(()=>action("connect",{slug:initialApp}))}>{t("重新登录","Sign in again")}</Button>}
      {row && <Button disabled={busy} onClick={()=>{
        if(window.confirm(t("断开此 Bot 的应用账号？","Disconnect this bot’s app account?")))
          void run(async()=>{await action("disconnect",{accountId});onChange?.();onRemoved?.();});
      }}>{t("断开连接","Disconnect")}</Button>}
      <Notice>{error}</Notice>
    </section>;
  }
  return <section className="bot-settings-group" data-bot-services={bot.id}>
    <div className="bot-inset">
      {!status ? <Notice>{error}</Notice> : <>
        <div className="bot-option"><div className="bot-option-content">
          <strong className="bot-option-label">{t("项目密钥","Project key")}</strong>
          <Button disabled={busy} onClick={()=>{setEditing(!editing);setKey("");}}>{status.hasKey ? t("管理","Manage") : t("添加密钥","Add key")}</Button>
        </div></div>
        {editing && <form className="bot-mcp-editor" onSubmit={e=>{e.preventDefault();run(async()=>{await action("projectKey",{key});setEditing(false);setKey("");setCatalog(null);});}}>
          <Field label={t("此计算机上的 Bot 共用项目密钥，各自连接应用账号。","Bots on this computer share the project key and connect their own app accounts.")}>
            <input type="password" autoComplete="off" required value={key} onChange={e=>setKey(e.target.value)}/>
          </Field>
          <div className="form-actions">
            {status.hasKey && <Button disabled={busy} onClick={()=>run(async()=>{await action("projectKey",{key:""});setEditing(false);setCatalog(null);setKey("");})}>
              {t("移除此计算机的密钥","Remove key from this computer")}</Button>}
            <Button type="submit" variant="primary" disabled={busy || !key.trim()}>{t("保存","Save")}</Button>
          </div>
        </form>}
        {suggested.map(row=><div className="bot-option" key={row.id}><div className="bot-option-content">
          <strong>{t("分享建议连接","Suggested by this bot’s template")} · {row.name}</strong>
          <Button disabled={busy} onClick={()=>run(async()=>{
            if (row.name==="google") {onOpenGoogle?.();return;}
            if (!status.hasKey) {setEditing(true);return;}
            const term=row.name==="composio" ? "" : row.name;
            setSearch(term);setCatalog(await action("apps",{search:term}));
          })}>{t("设置","Set up")}</Button>
          <Button disabled={busy} onClick={()=>run(async()=>{await action("dismissShared",{setupId:row.id});setSuggested(suggested.filter(r=>r.id!==row.id));})}>{t("忽略","Dismiss")}</Button>
        </div></div>)}
        {accounts.map(row=><div className="bot-option" key={row.id}><div className="bot-option-content">
          <strong className="bot-option-label">{services[row.app] || row.app}</strong><span className="bot-option-value">{[row.label,({active:t("已连接","Connected"),pending:t("等待登录","Waiting for sign-in"),failed:t("授权未完成","Sign-in unfinished"),expired:t("需要重新登录","Sign in again")}[row.status])].filter(Boolean).join(" · ")}</span>
          {["expired","failed"].includes(row.status) && <Button disabled={busy || bot.paused || status.waits.some(w=>w.app===row.app)} onClick={()=>run(()=>action("connect",{slug:row.app}))}>{t("重新连接","Reconnect")}</Button>}
          <Button disabled={busy} onClick={()=>run(()=>action("disconnect",{accountId:row.id}))}>{t("断开","Disconnect")}</Button>
        </div></div>)}
        {status.waits.map(wait=><div className="bot-option" key={wait.accountId}><div className="bot-option-content">
          <span>{t("请在浏览器中完成登录","Complete sign-in in your browser")} · {services[wait.app] || wait.app}</span>
          <Button disabled={busy} onClick={()=>run(()=>action("cancelConnect",{accountId:wait.accountId}))}>{t("取消","Cancel")}</Button>
        </div></div>)}
        <form className="bot-mcp-editor" onSubmit={e=>{e.preventDefault();if(!status.hasKey){setEditing(true);return;}run(()=>action("connect",{slug:setupApp}));}}>
          <Field label={t("应用","App")}><select value={setupApp} onChange={e=>setSetupApp(e.target.value)}>
            <option value="">{t("选择服务","Choose a service")}</option>
            {Object.entries(services).map(([slug,label])=><option key={slug} value={slug}>{label}</option>)}
          </select></Field>
          <Button type="submit" disabled={busy || bot.paused || !setupApp || status.waits.some(w=>w.app===setupApp)}>
            {status.hasKey ? t("连接应用账号","Connect app account") : t("设置项目密钥","Set up project key")}</Button>
        </form>
        {status.hasSession && !accounts.length && !status.waits.length && <div className="bot-option"><div className="bot-option-content">
          <strong className="bot-option-label">{t("此 Bot 的 Composio 工具","Composio tools on this bot")}</strong>
          <Button disabled={busy} onClick={()=>run(()=>action("removeSession"))}>{t("移除工具","Remove tools")}</Button>
        </div></div>}
        {status.hasKey && <>
          <div className="form-actions"><Button disabled={busy} onClick={()=>run(refresh)}>{t("刷新","Refresh")}</Button>
            <Button disabled={busy} onClick={()=>catalog ? setCatalog(null) : run(()=>apps())}>{catalog ? t("收起","Collapse") : t("添加应用","Add app")}</Button></div>
          {catalog && <div className="bot-mcp-editor">
            <form className="form-actions" onSubmit={e=>{e.preventDefault();run(()=>apps());}}>
              <input aria-label={t("搜索应用","Search apps")} placeholder={t("搜索应用","Search apps")} value={search} onChange={e=>setSearch(e.target.value)}/><Button type="submit" disabled={busy}>{t("搜索","Search")}</Button>
            </form>
            {catalog.apps.map(app=><div className="bot-option" key={app.slug}><div className="bot-option-content">
              <strong className="bot-option-label">{app.name}</strong>
              {app.noAuth && status.hasSession ? <span className="bot-option-value">{t("可用 · 无需登录","Available · No sign-in")}</span> :
                <Button disabled={busy || bot.paused} onClick={()=>run(()=>action("connect",{slug:app.slug}))}>
                  {app.signIn==="own" ? t("在 Composio 中设置","Set up in Composio") : app.noAuth ? t("启用","Enable") : t("连接","Connect")}</Button>}
            </div>{app.description && <p className="bot-settings-note">{app.description}</p>}</div>)}
            {catalog.cursor && <Button disabled={busy} onClick={()=>run(()=>apps(true))}>{t("更多应用","More apps")}</Button>}
          </div>}
        </>}
        <Notice>{error}</Notice>
      </>}
    </div>
  </section>;
}
export function BotToolSignIn({bot,invoke,row,connected,onChange}: ConnectorProps & {row: ToolRow; connected?: ToolState}) {
  const t=useLanguage();
  const [pending,setPending]=useState(""),[error,setError]=useState(""),[paste,setPaste]=useState(false);
  const onChangeRef=useRef(onChange);
  onChangeRef.current=onChange;
  const action=useBotService(invoke,bot.id);
  useEffect(()=>{
    let current=true;
    const watch=async()=>{
      const {active}=await action("toolLoginStatus",{name:row.name});
      if (!current || !active) return;
      setPending("login");setError("");
      try {await action("waitToolLogin",{name:row.name});if (current) await onChangeRef.current();}
      catch(e) {if (current) setError(errorText(e));}
      finally {if (current) {setPending("");setPaste(false);}}
    };
    void watch().catch((e: unknown)=>{if (current) setError(errorText(e));});
    return ()=>{current=false;};
  },[action,row.name]);
  async function run(name: "login" | "logout") {
    setPending(name);setError("");setPaste(false);
    try {await action(name,{name:row.name});await onChange();}
    catch(e){setError(errorText(e));} finally {setPending("");setPaste(false);}
  }
  if (connected === "public") return <p className="bot-settings-note">{t("此应用无需登录。","This app is available without sign-in.")}</p>;
  if (connected === "key-required") return <ToolKeyForm {...{bot,invoke}} name={row.name} onSaved={onChange}/>;
  return <><div className="form-actions">
    {["connected","headers"].includes(connected || "") ? <Button disabled={!!pending} onClick={()=>run("logout")}>{t("退出登录","Sign out")}</Button> :
      <Button disabled={!!pending || bot.paused} onClick={()=>run("login")}>{connected==="expired" ? t("重新登录","Sign in again") : t("使用 OAuth 登录","Sign in with OAuth")}</Button>}
    {pending==="login" && <Button onClick={()=>action("cancel",{name:row.name}).catch((e: unknown)=>setError(errorText(e)))}>{t("取消","Cancel")}</Button>}
  </div>
    {pending==="login" && <button type="button" className="connector-link" aria-expanded={paste} onClick={()=>setPaste(!paste)}>{t("在另一台电脑上登录","Sign in on another computer")}</button>}
    {pending==="login" && paste && <ToolRemoteSignIn {...{bot,invoke}} name={row.name}/>}
    <Notice>{error}</Notice></>;
}
