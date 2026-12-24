import { lazy, Suspense, useCallback, useRef, useState } from "react";
import type { Invoke, Refresh } from "../model";
import type { ProfileProvider } from "../../shared/provider-accounts.mts";
import { useLanguage } from "../preferences";
import { Button, errorText, Field, Modal, Notice, Spinner } from "../ui";
import { providerNames } from "./usage";
import type { TerminalCall } from "../WorkspaceTerminal";

const Terminal = lazy(()=>import("../WorkspaceTerminal"));

export function ProfileLogin({provider,count,invoke,refresh,close,added}:{
  provider:ProfileProvider;count:number;invoke:Invoke;refresh:Refresh;close:()=>void;added:(id?:string)=>void;
}) {
  const t=useLanguage();
  const name=providerNames[provider];
  const [label,setLabel]=useState(name+" "+(count+1));
  const [activate,setActivate]=useState(!count);
  const [started,setStarted]=useState(false);
  const [error,setError]=useState("");
  const profile=useRef("");
  const call=useCallback<TerminalCall>(async (...[operation,payload])=>{
    if (operation==="panelTerminalStart") {
      setError("");
      const session=await invoke("startProfileLogin",{provider,label:label.trim(),...payload});
      profile.current=session.profileId;
      return session;
    }
    if (operation==="panelAgentStart" || operation==="panelTerminalStop") throw new Error("Invalid login operation");
    return invoke("profileLoginTerminal",operation==="panelTerminalInput"
      ? {provider,operation,id:payload.id,input:payload.input} : {provider,operation,...payload});
  },[invoke,provider,label]);
  async function finish(code?:number|null) {
    try {
      const state=await refresh();
      const account=state.accounts.find(a=>a.id===profile.current && a.provider===provider);
      if (code!==0 || !account) {
        setError(t("登录未完成或未找到有效凭据。请重新启动终端再试。","Sign-in did not save a valid login. Restart the terminal to try again."));
        return;
      }
      added(activate ? account.id : undefined);
    } catch(err) {setError(errorText(err));}
  }
  const title=t("添加 "+name+" 账户","Add "+name+" account");
  if (started) return <Modal title={title} wide onClose={close}
    subtitle={t("请在官方 CLI 中完成登录。关闭窗口会取消本次登录。","Finish signing in with the official CLI. Closing this window cancels sign-in.")}>
    <div className="wp-tab-body agent-install-terminal">
      <Suspense fallback={<Spinner/>}><Terminal call={call} active onExit={finish}/></Suspense>
    </div>
    <Notice>{error}</Notice>
  </Modal>;
  return <Modal title={title} onClose={close} subtitle={t(
    (provider==="opencode"?"OpenCode 2":"Devin")+" 将使用独立目录登录。切换只影响新聊天，已有会话保留原账户。",
    (provider==="opencode"?"OpenCode 2":"Devin")+" signs in to its own directory. Switching applies to new chats. Existing sessions keep their original login.")}>
    <form onSubmit={event=>{event.preventDefault();if (label.trim()) setStarted(true);}}>
      <Field label={t("账户名称","Account name")}>
        <input data-autofocus value={label} maxLength={80} required onChange={e=>setLabel(e.target.value)}/>
      </Field>
      <label className="pa-check"><input type="checkbox" checked={activate} onChange={e=>setActivate(e.target.checked)}/>
        {t("添加后设为当前账户","Use this account after adding it")}</label>
      <div className="form-actions">
        <Button onClick={close}>{t("取消","Cancel")}</Button>
        <Button variant="primary" type="submit" disabled={!label.trim()}>{t("打开登录终端","Open sign-in terminal")}</Button>
      </div>
    </form>
  </Modal>;
}
