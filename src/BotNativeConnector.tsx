import type { Timer } from "./model.ts";
import { BotNativePeople } from "./BotNativePeople";
import { BotLinearSetup } from "./BotLinearSetup";
import { useCallback, useEffect, useRef, useState } from "react";
import { ExternalLink } from "lucide-react";
import { Button, Notice, errorText } from "./ui";
import { useLanguage } from "./preferences";

import { BotNativeEventSettings } from "./BotNativeEventSettings";
import "./bot-native-connect.css";
import { useBotService, type ConnectorScreenProps, type NativeRequest, type NativeView, type NativeFields, type NativeSetup } from "./botServices";
import type { NativeProvider } from "../desktop/bot-service-types.mts";

export function BotNativeConnector({bot,invoke,provider,accountId,onChange,onClose,onBack}: ConnectorScreenProps & {provider: NativeProvider; accountId?: string}) {
  const t=useLanguage();
  const name=provider==="github" ? "GitHub" : "Linear";
  const [view,setView]=useState<NativeView | null>(null), [working,setWorking]=useState(""), [error,setError]=useState("");
  const live=useRef(false), busy=useRef(false), signature=useRef("");
  const [reopening,setReopening]=useState(false), [organization,setOrganization]=useState("");
  const service=useBotService(invoke,bot.id,"nativeConnector");
  const request=useCallback<NativeRequest>((operation,extra)=>service(operation,{provider,...extra}),[service,provider]);
  const update=useCallback((result: NativeView)=>{
    if(!live.current)return;
    const next=JSON.stringify(result.accounts);
    if(signature.current && next!==signature.current)onChange?.();
    signature.current=next;
    setView(result);
  },[onChange]);
  useEffect(()=>{
    let current=true;
    live.current=true;signature.current="";
    request("status").then(result=>{if(current)update(result);}).catch((e: unknown)=>{if(current)setError(errorText(e));});
    return ()=>{current=false;live.current=false;};
  },[request,update]);
  const installing=view?.accounts.find(row=>row.state==="install")?.id;
  useEffect(()=>{
    if(working!=="connect" && !view?.pending && !installing)return;
    let stopped=false, timer: Timer | undefined;
    const poll=async()=>{
      try {
        const status=!busy.current && installing && !view?.pending ? await request("check",{accountId:installing}) : await request("status");
        if(!stopped)update(status);
      } catch(e){if(!stopped)setError(errorText(e));}
      if(!stopped)timer=setTimeout(poll,installing && !view?.pending && !busy.current ? 4000 : 750);
    };
    timer=setTimeout(poll,200);
    return ()=>{stopped=true;clearTimeout(timer);};
  },[working,view?.pending,installing,request,update]);

  async function perform(operation: NativeSetup,extra: NativeFields={}) {
    if(busy.current)return;
    busy.current=true;setWorking(operation);setError("");
    try {
      const result=await request(operation,extra);
      update(result);
      if(!live.current)onChange?.();
      return result;
    } catch(e) {
      if(live.current)setError(errorText(e));
      try {update(await request("status"));} catch {}
    } finally {busy.current=false;if(live.current)setWorking("");}
    return undefined;
  }
  async function reopen() {
    if(reopening)return;
    setReopening(true);setError("");
    try {update(await request("reopen"));}
    catch(e) {if(live.current)setError(errorText(e));}
    finally {if(live.current)setReopening(false);}
  }
  const waiting=working==="connect" || ["register","login"].includes(view?.pending || "");
  const blocked=!!working || !!view?.pending;
  if (provider==="linear" && onClose) return <BotLinearSetup {...{bot,view,blocked,waiting,reopening,error,perform,reopen,onBack,onClose}}
    cancel={()=>request("cancel").catch((e: unknown)=>setError(errorText(e)))}/>;
  return <section className="bot-native-connect" data-native-connector={provider} aria-busy={!view || blocked}>
    <Notice>{error || (view?.failed && !waiting && t("上一次授权未完成。你可以重新连接。","The previous authorization did not finish. You can try again."))}</Notice>
    {!view ? <p>{t("正在读取账号…","Loading accounts…")}</p> : <>
      {view.accounts.filter(row=>!accountId || row.id===accountId).map(row=><div key={row.id} className="bot-native-account">
        <strong>{row.label}</strong>
        {row.state==="install" && <p>{t("请在 GitHub 选择仓库并安装应用。如果组织要求管理员批准，批准后会自动更新。","Choose repositories and install the app on GitHub. If your organization requires admin approval, this page updates when it arrives.")}</p>}
        {row.state==="expired" && <p>{t("此账号需要重新登录。","Sign in again to reconnect this account.")}</p>}
        {!!row.installations.length && <ul>{row.installations.map(org=><li key={org.id}>{org.login} · {org.all ? t("所有仓库","All repositories") : t("选定的仓库","Selected repositories")}{" "}
          <Button icon={ExternalLink} disabled={blocked} onClick={()=>perform("manageInstall",{accountId:row.id,installationId:org.id})}>
            {t("管理仓库访问权限","Manage repository access")}</Button></li>)}</ul>}
        {row.state==="connected" && (provider==="github" ? row.installations : [null]).map(org=>
          <BotNativePeople key={org?.id || row.id} {...{bot,invoke,provider}} account={row} installation={org}/>)}
        {row.state==="connected" && <BotNativeEventSettings provider={provider} accountId={row.id} accountLabel={row.label} request={request} paused={bot.paused}/>}
        <div className="form-actions">
          {provider==="github" && <Button disabled={blocked || bot.paused} icon={ExternalLink} onClick={()=>perform("install")}>
            {row.state==="install" ? t("在 GitHub 安装","Install on GitHub") : t("添加组织","Add organization")}</Button>}
          {provider==="github" && <Button disabled={blocked} onClick={()=>perform("check",{accountId:row.id})}>{t("刷新","Refresh")}</Button>}
          <Button disabled={blocked} onClick={()=>{if(window.confirm(t("断开此 Bot 的账号连接？","Disconnect this account from this bot?")))void perform("disconnect",{accountId:row.id});}}>{t("断开连接","Disconnect")}</Button>
        </div>
      </div>)}
      {!view.accounts.length && <p>{provider==="github"
        ? (view.registered ? t("登录 GitHub，然后选择此 Bot 可以访问的仓库。","Sign in to GitHub and choose the repositories this bot can access.") :
          t("首次连接将在 GitHub 为此 Bot 注册专属应用。登录后，你可以选择允许访问的仓库。","For the first connection, register this bot’s app on GitHub. Then sign in and choose which repositories it can access."))
        : t("在 Linear 中选择工作区，并授权此 Bot 访问议题和项目。","Choose your workspace in Linear and authorize this bot to access its issues and projects.")}</p>}
      {provider==="github" && !view.registered && view.eventsAvailable && <p>{t("此应用会接收提及，并以绑定的 GitHub 账号回复原议题。可在事件设置中关闭回帖。","The app receives mentions and replies to the originating issue as the connected GitHub user. You can turn replies off in event settings.")}</p>}
      {provider==="github" && !view.registered && !waiting && <label>{t("GitHub 组织（可选）","GitHub organization (optional)")}
        <input value={organization} onChange={e=>setOrganization(e.target.value)} placeholder={t("留空将在个人账号创建私有应用","Leave blank to register a private app on your account")}/></label>}
      {waiting ? <div className="form-actions"><span role="status">{t("请在浏览器中完成授权…","Finish authorization in your browser…")}</span>
        <Button icon={ExternalLink} disabled={!view.canReopen || reopening} onClick={reopen}>{t("重新打开页面","Open page again")}</Button>
        <Button onClick={()=>request("cancel").catch((e: unknown)=>setError(errorText(e)))}>{t("取消","Cancel")}</Button></div>
        : <Button variant="primary" icon={ExternalLink} disabled={blocked || bot.paused} onClick={()=>perform("connect",{organization:organization.trim()})}>
          {view.failed ? t("重试","Try again") : view.accounts.length ? (provider==="github" ? t("连接其他 GitHub 账号","Connect another GitHub account") : t("连接其他工作区","Connect another workspace"))
            : t("连接 "+name,"Connect "+name)}</Button>}
    </>}
  </section>;
}
