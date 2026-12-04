import React,{useEffect,useRef,useState} from "react";
import {Button,Notice,errorText} from "./ui";
import {useLanguage} from "./preferences";
import gmailLogo from "./assets/google-products/gmail.svg";
import calendarLogo from "./assets/google-products/calendar.svg";
import driveLogo from "./assets/google-products/drive.svg";
import docsLogo from "./assets/google-products/docs.svg";
import sheetsLogo from "./assets/google-products/sheets.svg";
import "./bot-google.css";

const logos={gmail:[gmailLogo],calendar:[calendarLogo],files:[driveLogo,docsLogo,sheetsLogo]};

export function BotGoogleSettings({bot,invoke,onChange}) {
  const t=useLanguage(),fileInput=useRef(null),[view,setView]=useState(null),[choices,setChoices]=useState(["gmail"]);
  const [busy,setBusy]=useState(""),[error,setError]=useState("");
  const action=(action,p={})=>invoke("botServices",{action,id:bot.id,...p});
  useEffect(()=>{
    let live=true;
    action("googleStatus").then(next=>{if(live)setView(next);}).catch(e=>{if(live)setError(errorText(e));});
    return ()=>{live=false;};
  },[bot.id,invoke]);
  async function run(name,p) {
    if(busy)return;
    setBusy(name);setError("");
    try {await action(name,p);setView(await action("googleStatus"));onChange?.();}
    catch(e){setError(errorText(e));}
    finally{setBusy("");}
  }
  async function importClient(event) {
    const file=event.target.files?.[0];
    event.target.value="";
    if(!file)return;
    if(file.size>32768){setError(t("请选择 Google Cloud 的桌面 OAuth 客户端 JSON。","Choose the Desktop OAuth client JSON from Google Cloud."));return;}
    try {await run("googleClient",{clientFile:await file.text()});}catch(e){setError(errorText(e));}
  }
  const labels={gmail:"Gmail",calendar:t("日历","Calendar"),files:t("文件","Files")};
  const descriptions={gmail:t("搜索和阅读邮件。","Search and read email."),calendar:t("查看日历与即将发生的日程。","Read calendars and upcoming events."),files:t("在云端硬盘中查找文件，创建和编辑文档及表格。","Find files in Drive and create or edit Docs and Sheets.")};
  return <section className="google-setup" data-google-account-settings>
    <div className="google-client"><div><strong>{view?.project || t("桌面 OAuth 应用","Desktop OAuth app")}</strong>
      <p>{view?.project ? t("Google Cloud 项目","Google Cloud project") : t("导入 Google Cloud 桌面客户端 JSON 以连接账号。","Import the desktop client JSON from Google Cloud to connect an account.")}</p></div>
      <input ref={fileInput} type="file" accept=".json,application/json" hidden onChange={importClient}/>
      <Button disabled={!!busy} onClick={()=>fileInput.current?.click()}>{view?.project ? t("更换文件","Change file") : t("选择文件","Choose file")}</Button>
    </div>
    {view?.accounts.map(row=><div className="google-account" key={row.email}>
      <label><span>{row.email}<small>{row.state==="connected" ? t("已登录","Signed in") : t("需要重新登录","Sign in again")} · {row.choices.map(k=>labels[k]).join(", ")}</small></span>
        <input type="checkbox" checked={row.selected} aria-label={t("允许此 Bot 访问","Allow this Bot")+" "+row.email}
          disabled={!!busy || (!row.selected && row.state!=="connected")} onChange={e=>run("googleBind",{email:row.email,enabled:e.target.checked})}/></label>
      {row.filesAccess && row.filesAccess!=="write" && <p>{row.filesAccess==="read" ? t("文件为只读。选择“文件”并更新授权即可编辑文档和表格。","Files are read-only. Select Files and update access to edit Docs and Sheets.") : t("仅授权了部分文件服务。选择“文件”并更新授权可启用其余服务。","Access was granted to some file services. Select Files and update access to enable the rest.")}</p>}
      <div className="google-actions"><Button disabled={!!busy} onClick={()=>run("googleLogin",{email:row.email,choices:choices.length ? choices : row.choices})}>{row.state==="connected" ? t("更新授权","Update access") : t("重新登录","Reconnect")}</Button>
        {row.state==="connected" && <Button disabled={!!busy} onClick={()=>{if(window.confirm(t("从此计算机退出该账号？使用此账号的 Bot 都需要重新登录。","Sign out of this account on this computer? All bots using it will need a new sign-in.")))run("googleLogout",{email:row.email});}}>{t("从此计算机退出","Sign out on this computer")}</Button>}</div>
    </div>)}
    {view?.project && <div className="google-choices"><h3>{t("选择服务","Choose services")}</h3>
      {Object.entries(labels).map(([key,label])=><label key={key} className="google-service">
        <span className="google-product-logos" aria-hidden="true">{logos[key].map((logo,index)=><span key={logo} style={{zIndex:3-index}}><img src={logo} alt=""/></span>)}</span>
        <span className="google-service-name">{label}<small>{descriptions[key]}</small></span>
        <input type="checkbox" disabled={!!busy} checked={choices.includes(key)} onChange={e=>setChoices(e.target.checked ? [...choices,key] : choices.filter(k=>k!==key))}/></label>)}
      <div className="google-actions"><Button variant="primary" disabled={!!busy || bot.paused || !choices.length} onClick={()=>run("googleLogin",{choices})}>{t("使用 Google 登录","Sign in with Google")}</Button>
        {busy==="googleLogin" && <Button onClick={()=>action("googleCancel").catch(e=>setError(errorText(e)))}>{t("取消登录","Cancel sign-in")}</Button>}</div>
    </div>}
    <Notice>{error}</Notice>
  </section>;
}
