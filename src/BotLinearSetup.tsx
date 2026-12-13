import { useEffect, useRef, useState } from "react";
import { ChevronLeft, ExternalLink } from "lucide-react";
import { ConnectorBrand } from "./ConnectorBrand";
import { authMessage, ConnectorOutcomeBadge } from "./BotOAuthFeedback";
import { useLanguage } from "./preferences";
import { Button, Modal, Spinner } from "./ui";

import type { NativeView, ConnectorSetupProps } from "./botServices";
interface LinearProps extends Pick<ConnectorSetupProps, "bot" | "onBack" | "onClose"> {
  view: NativeView | null;
  blocked: boolean;
  waiting: boolean;
  reopening: boolean;
  error: string;
  perform: (operation: "connect" | "status") => Promise<NativeView | undefined>;
  reopen: () => void;
  cancel: () => void;
}

export function BotLinearSetup({bot,view,blocked,waiting,reopening,error,perform,reopen,cancel,onBack,onClose}: LinearProps) {
  const t=useLanguage();
  const [signedIn,setSignedIn]=useState(false);
  const [cancelled,setCancelled]=useState(false);
  const [late,setLate]=useState(false);
  const previousAccounts=useRef<NativeView["accounts"] | null>(null), browserOpened=useRef(false);
  const canReopen=!!view?.canReopen;
  useEffect(()=>{
    if (!canReopen) {setLate(false);return;}
    browserOpened.current=true;
    const timer=setTimeout(()=>setLate(true),30000);
    return ()=>clearTimeout(timer);
  },[canReopen]);

  // A dialog reopened during sign-in observes the grant through the host's status.
  if (view && !previousAccounts.current) previousAccounts.current=view.accounts;
  const linked=view?.accounts.find(account=>account.state==="connected" &&
    !previousAccounts.current?.some(before=>before.id===account.id && before.state==="connected"));
  const done=!waiting && !!(signedIn || linked);
  const signedInAs=linked?.label || (view?.accounts.length===1 ? view.accounts[0]?.label ?? "" : "");
  const problem=cancelled && /取消|abort/i.test(error) ? "" : error;
  const retry=!!problem || !!view?.failed;
  const connectLabel=t("连接 Linear","Connect Linear");
  const progress=canReopen ? t("请在浏览器中完成 Linear 登录…","Finish signing in to Linear in your browser…")
    : browserOpened.current ? t("正在完成登录…","Finishing sign-in…") : t("正在打开 Linear 授权页…","Opening the Linear sign-in page…");
  async function connect() {
    browserOpened.current=false;
    setCancelled(false);
    const result=await perform("connect");
    if (result?.accounts.some(row=>row.state==="connected")) setSignedIn(true);
  }
  return <Modal title="Linear" className="connector-step connector-tool-step connector-linear-step" onClose={onClose}>
    {!done && <button type="button" className="connector-back" onClick={onBack}><ChevronLeft size={14}/>{t("返回","Back")}</button>}
    <div className="connector-form-heading">
      <span className="connector-logo-badge">
        <ConnectorBrand brand="linear"/>
        {done && <ConnectorOutcomeBadge kind="done"/>}
      </span>
      <div>
        <h3>{done ? t(`${bot.name} 已接入 Linear`,`${bot.name} is on Linear`) : connectLabel}</h3>
        <p>{done && signedInAs ? t(`已登录为 ${signedInAs}`,`Signed in as ${signedInAs}`) : t(`用于 ${bot.name}`,`For ${bot.name}`)}</p>
      </div>
    </div>
    {!view && !problem ? <p role="status"><Spinner/>{t("正在检查 Linear…","Checking Linear…")}</p> :
      waiting ? <>
        <div className="connector-linear-progress">
          <p role="status"><Spinner/>{progress}</p>
          <Button variant="ghost" onClick={()=>{setCancelled(true);cancel();}}>{t("取消","Cancel")}</Button>
        </div>
        {late && <p>{t("如果 Linear 页面无法继续，请重新打开授权页，或取消后重试。","If the Linear page stops responding, open it again or cancel and retry.")}</p>}
        {problem && <p role="alert">{authMessage(problem,t)}</p>}
        <div className="connector-linear-actions"><Button disabled={!canReopen} busy={reopening} icon={ExternalLink} onClick={reopen}>{t("重新打开页面","Open page again")}</Button></div>
      </> : done ? <>
        <p>{t(`你可以在对话中让 ${bot.name} 查找和更新 Linear 议题。`,`In chat, ask ${bot.name} to find and update Linear issues.`)}</p>
        <div className="connector-linear-actions"><Button autoFocus variant="primary" onClick={onClose}>{t("完成","Done")}</Button></div>
      </> : <>
        <p>{t(`登录并选择 ${bot.name} 要在其中工作的 Linear 工作区`,`Sign in and pick the Linear workspace ${bot.name} works in.`)}</p>
        {retry && <p role="alert">{problem ? authMessage(problem,t) : t("上一次 Linear 授权未完成，请重试。","The previous Linear sign-in didn’t finish. Try again.")}</p>}
        <div className="connector-linear-actions">
          <Button variant="ghost" onClick={onClose}>{t("关闭","Close")}</Button>
          <Button autoFocus data-autofocus variant="primary" disabled={bot.paused || blocked} onClick={view ? connect : ()=>perform("status")}>
            {retry ? t("重试","Try again") : view?.accounts.length ? t("使用其他工作区","Use another workspace") : connectLabel}
            {view && <ExternalLink size={16}/>}
          </Button>
        </div>
      </>}
  </Modal>;
}
