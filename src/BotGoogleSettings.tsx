import type { Timer } from "./model.ts";
import React,{useEffect,useEffectEvent,useRef,useState} from "react";
import { useBotService, type ConnectorScreenProps, type ServiceFields } from "./botServices";
import {ChevronLeft, ExternalLink} from 'lucide-react';
import {ConnectorBrand} from "./ConnectorBrand";
import {authMessage,ConnectorOutcomeBadge} from "./BotOAuthFeedback";
import {Button,Modal,Notice,Spinner} from "./ui";
import {useLanguage} from "./preferences";
import gmailLogo from "./assets/google-products/gmail.svg";
import calendarLogo from "./assets/google-products/calendar.svg";
import driveLogo from "./assets/google-products/drive.svg";
import docsLogo from "./assets/google-products/docs.svg";
import sheetsLogo from "./assets/google-products/sheets.svg";
import "./bot-google.css";

import type { ServiceReplies, GoogleChoice } from "../shared/contracts/services.mts";

import { isRecord } from "../shared/guards.mts";

type GoogleTask =
  | [name: "googleCancel"]
  | { [K in "googleBind" | "googleClient" | "googleClientPage" | "googleLogin" | "googleLogout"]:
    [name: K, params: ServiceFields<K>] }["googleBind" | "googleClient" | "googleClientPage" | "googleLogin" | "googleLogout"];

const logos={gmail:[gmailLogo],calendar:[calendarLogo],files:[driveLogo,docsLogo,sheetsLogo]};

const defaultServices=Object.keys(logos) as GoogleChoice[];

export function BotGoogleSettings({bot,invoke,onChange,onBack,onClose}: ConnectorScreenProps) {
  const t=useLanguage(),fileInput=useRef<HTMLInputElement>(null);
  const adding=!!onBack;
  const [view,setView]=useState<ServiceReplies["googleStatus"] | null>(null),[choices,setChoices]=useState<GoogleChoice[]>(adding ? defaultServices : ["gmail"]);
  const [busy,setBusy]=useState(""),[error,setError]=useState("");
  const [setupOpened,setSetupOpened]=useState(false),[attempt,setAttempt]=useState(0);
  const active=useRef<{name: GoogleTask[0]} | null>(null),started=useRef(false),mounted=useRef(false),cancelled=useRef(false);
  const waiting=busy==="googleLogin" || !!view?.pending;
  const blocked=!!busy || waiting;
  const action=useBotService(invoke,bot.id);
  const beginSetup=useEffectEvent(run);

  useEffect(()=>{
    let current=true;
    mounted.current=true;
    action("googleStatus").then(next=>{
      if(!current)return;
      setView(next);
      if(next.pendingChoices?.length)setChoices(next.pendingChoices);
      if(!adding || started.current || bot.paused)return;
      started.current=true;
      if(next.pending || next.accounts.some(row=>row.selected))return;
      if(next.project)void beginSetup("googleLogin",{choices:defaultServices});
      else void beginSetup("googleClientPage",{step:"signIn"});
    }).catch((e: unknown)=>{if(current)setError(authMessage(e,t));});
    return ()=>{current=false;mounted.current=false;};
  },[action,bot.paused,adding,attempt,t]);

  useEffect(()=>{
    if(!waiting || (busy && busy!=="googleLogin"))return;
    let current=true, timer: Timer | undefined;
    async function poll() {
      try {
        const next=await action("googleStatus");
        if(!current)return;
        setView(next);
        if(!next.pending && !busy) {
          if(adding && !cancelled.current && !next.accounts.some(row=>row.selected))setError(t("Google 授权未完成，请重试。","Google sign-in didn’t finish. Try again."));
          onChange?.();
        }
      } catch(e){if(current)setError(authMessage(e,t));}
      if(current)timer=setTimeout(poll,800);
    }
    timer=setTimeout(poll,200);
    return ()=>{current=false;clearTimeout(timer);};
  },[waiting,busy,action,adding,onChange,t]);

  async function run(...[name,params]: GoogleTask) {
    const stop=waiting && (name==="googleCancel" || (name==="googleBind" && params.enabled));
    if(active.current && !(stop && active.current.name==="googleLogin"))return;
    const request={name};
    active.current=request;
    cancelled.current=stop;
    setBusy(name);setError("");
    try {
      if(stop && name==="googleBind")await action("googleCancel");
      if (name==="googleCancel") await action(name);
      else await action(name,params);
      if(active.current!==request)return;
      if(name==="googleClientPage" && params.step==="signIn")setSetupOpened(true);
      if(name==="googleClient" && adding && choices.length && !bot.paused && mounted.current) {
        const next=await action("googleStatus");
        if(active.current!==request || !mounted.current)return;
        setView(next);
        if(!next.pending) {
          request.name="googleLogin";setBusy("googleLogin");
          await action("googleLogin",{choices});
        }
      }
      if(active.current!==request)return;
      if(name!=="googleClientPage")onChange?.();
    } catch(e) {
      if(active.current===request)setError(authMessage(e,t));
    } finally {
      if(active.current===request && mounted.current) {
        try {
          const next=await action("googleStatus");
          if(active.current===request)setView(next);
        } catch(e){if(active.current===request)setError(authMessage(e,t));}
        if(active.current===request){active.current=null;setBusy("");}
      }
    }
  }

  async function importClient(event: React.ChangeEvent<HTMLInputElement>) {
    const file=event.target.files?.[0];
    event.target.value="";
    if(!file)return;
    const invalid=t("请选择 Google Cloud 的桌面 OAuth 客户端 JSON。","Choose the Desktop OAuth client JSON from Google Cloud.");
    if(file.size>32768){setError(invalid);return;}
    try {
      const clientFile=await file.text();
      if(!mounted.current)return;
      const client: unknown = JSON.parse(clientFile);
      if(!isRecord(client) || !client.installed){setError(invalid);return;}
      await run("googleClient",{clientFile});
    } catch {setError(invalid);}
  }
  const labels={gmail:"Gmail",calendar:t("日历","Calendar"),files:t("文件","Files")};
  const descriptions={gmail:t("搜索和阅读邮件。","Search and read email."),calendar:t("查看日历与即将发生的日程。","Read calendars and upcoming events."),files:t("在云端硬盘中查找文件，创建和编辑文档及表格。","Find files in Drive and create or edit Docs and Sheets.")};
  const AccountEntry=adding ? "div" : "label";
  const selected=view?.accounts.find(row=>row.selected && row.state==="connected");
  const done=adding && selected && !blocked;
  const settings=<section className="google-setup" data-google-account-settings>
    {!view && !error && <p role="status"><Spinner/>{t("正在检查 Google 账号…","Checking Google accounts…")}</p>}
    {!view && !!error && <Button onClick={()=>{setError("");setAttempt(attempt+1);}}>{t("重试","Try again")}</Button>}
    {view && (!adding || !waiting) && <div className="google-client"><div><strong>{view?.project || t("首次设置桌面 OAuth 客户端","First-time desktop OAuth setup")}</strong>
      <p>{view?.project ? t("Google Cloud 项目","Google Cloud project") : t("先登录 Google Cloud，为 BoTeam 创建“桌面应用”类型的 OAuth 客户端，下载并导入 JSON。","Sign in to Google Cloud, create a Desktop app OAuth client for BoTeam, then download and import its JSON.")}</p>
      {adding && !view.project && <p>{t("这一步只注册应用。导入后会打开 Google 授权页，由你决定允许访问哪些服务。","This step registers the app. After import, Google opens a separate consent page where you decide which services to allow.")}</p>}</div>
      <input ref={fileInput} type="file" accept=".json,application/json" hidden onChange={importClient}/>
      <div className="google-client-actions">{view && !view.project && <Button icon={ExternalLink} variant="primary" disabled={blocked}
        onClick={()=>run("googleClientPage",adding ? {step:"signIn"} : {})}>{setupOpened ? t("重新打开设置页","Open setup again") : t("创建桌面客户端","Create desktop client")}</Button>}
      <Button disabled={blocked} onClick={()=>fileInput.current?.click()}>{view?.project ? t("更换文件","Change file") : t("选择文件","Choose file")}</Button></div>
    </div>}
    {adding && !!view?.accounts.length && <h3>{t("使用已登录的账号","Use a signed-in account")}</h3>}
    {view?.accounts.map(row=><div className="google-account" key={row.email}>
      <AccountEntry className="google-account-entry"><span>{row.email}<small>{row.state==="connected" ? t("已登录","Signed in") : t("需要重新登录","Sign in again")} · {row.choices.map(k=>labels[k]).join(", ")}</small></span>
        {adding && row.state==="connected" && !row.selected ?
          <Button disabled={bot.paused || (!!busy && busy!=="googleLogin")} onClick={()=>run("googleBind",{email:row.email,enabled:true})}>{t("使用此账号","Use this account")}</Button> :
          <input type="checkbox" checked={row.selected} aria-label={t("允许此 Bot 访问","Allow this Bot")+" "+row.email}
          disabled={blocked || (!row.selected && row.state!=="connected")} onChange={e=>run("googleBind",{email:row.email,enabled:e.target.checked})}/>}</AccountEntry>
      {row.filesAccess && row.filesAccess!=="write" && <p>{row.filesAccess==="read" ? t("文件为只读。选择“文件”并更新授权即可编辑文档和表格。","Files are read-only. Select Files and update access to edit Docs and Sheets.") : t("仅授权了部分文件服务。选择“文件”并更新授权可启用其余服务。","Access was granted to some file services. Select Files and update access to enable the rest.")}</p>}
      {!adding && <div className="google-actions"><Button disabled={blocked || bot.paused} onClick={()=>run("googleLogin",{email:row.email,choices:choices.length ? choices : row.choices})}>{row.state==="connected" ? t("更新授权","Update access") : t("重新登录","Reconnect")}</Button>
        {row.state==="connected" && <Button disabled={blocked} onClick={()=>{if(window.confirm(t("从此计算机退出该账号？使用此账号的 Bot 都需要重新登录。","Sign out of this account on this computer? All bots using it will need a new sign-in.")))run("googleLogout",{email:row.email});}}>{t("从此计算机退出","Sign out on this computer")}</Button>}</div>}
    </div>)}
    {view && <div className="google-choices"><h3>{t("选择服务","Choose services")}</h3>
      {defaultServices.map(key=><label key={key} className="google-service">
        <span className="google-product-logos" aria-hidden="true">{logos[key].map((logo,index)=><span key={logo} style={{zIndex:3-index}}><img src={logo} alt=""/></span>)}</span>
        <span className="google-service-name">{labels[key]}<small>{descriptions[key]}</small></span>
        <input type="checkbox" disabled={blocked} checked={choices.includes(key)} onChange={e=>setChoices(e.target.checked ? [...choices,key] : choices.filter(k=>k!==key))}/></label>)}
      {!waiting && <details className="google-project-steps">
        <summary>{t("设置 Google Cloud 项目","Set up a Google Cloud project")}</summary>
        <p>{t("在同一个项目中启用所选服务的 API，并配置 OAuth 同意屏幕。应用处于测试状态时，请把登录账号加入测试用户。","Enable the selected APIs and configure OAuth consent in the same project. If the app is in testing, add your account as a test user.")}</p>
        <div className="google-actions">
          {([
            ["project",t("创建项目","Create project")],
            ["apis",t("启用所选 API","Enable selected APIs")],
            ["branding",t("配置同意屏幕","Set up consent")],
            ["audience",t("管理测试用户","Manage test users")],
          ] as const).filter(([key])=>!view.project || key!=="project").map(([step,label])=>
            <Button key={step} icon={ExternalLink} disabled={blocked || (step==="apis" && !choices.length)} onClick={()=>run("googleClientPage",{step,choices})}>{label}</Button>)}
        </div>
      </details>}
      {waiting ? <>
        <p role="status"><Spinner/>{view.canReopen ? t("请在浏览器中选择 Google 账号并批准所选服务。","Choose your Google account and allow access to the selected services in your browser.") : t("正在连接 Google…","Connecting to Google…")}</p>
        <p>{t("要更改服务，请先取消登录。","Cancel sign-in to change the selected services.")}</p>
        <div className="google-actions">
          <Button icon={ExternalLink} disabled={!view.canReopen} onClick={()=>action("googleReopen").catch((e: unknown)=>setError(authMessage(e,t)))}>{t("重新打开页面","Open page again")}</Button>
          <Button disabled={!!busy && busy!=="googleLogin"} onClick={()=>run("googleCancel")}>{t("取消登录","Cancel sign-in")}</Button>
        </div>
      </> : view.project && <div className="google-actions">
        <Button variant="primary" disabled={blocked || bot.paused || !choices.length} onClick={()=>run("googleLogin",{choices})}>{t("使用 Google 登录","Sign in with Google")}</Button>
      </div>}
    </div>}
    <Notice>{error}</Notice>
  </section>;
  if(!adding)return settings;
  return <Modal title="Google" className="connector-step connector-tool-step connector-google-step" onClose={onClose}>
    {!done && <button className="connector-back" onClick={onBack}><ChevronLeft size={14}/>{t("返回","Back")}</button>}
    <div className="connector-form-heading">
      <span className="connector-logo-badge"><ConnectorBrand brand="google"/>{done && <ConnectorOutcomeBadge kind="done"/>}</span>
      <div><h3>{done ? t(`${bot.name} 已接入 Google`,`${bot.name} is on Google`) : t("连接 Google","Connect Google")}</h3>
        <p>{done ? selected.email : t(`用于 ${bot.name}`,`For ${bot.name}`)}</p></div>
    </div>
    {done ? <><p>{t("已授权","Access granted")} · {selected.choices.map(k=>labels[k]).join(" · ")}</p>
      <div className="google-actions"><Button autoFocus variant="primary" onClick={onClose}>{t("完成","Done")}</Button></div>
    </> : settings}
  </Modal>;
}
