import type { Timer } from "./model.ts";
import React, { useEffect, useEffectEvent, useRef, useState } from "react";
import { useBotService, type ConnectorItem, type ConnectorSetupProps } from "./botServices";
import { ArrowLeft, ExternalLink } from "lucide-react";
import { ConnectorBrand } from "./ConnectorBrand";
import { useLanguage } from "./preferences";
import { Button, Field, Modal, Notice, Spinner, errorText } from "./ui";

import type { ServiceStatus, ConnectionResult } from "../desktop/bot-service-types.mts";

const project = "https://dashboard.composio.dev/~/project";
export function BotComposioConnect({bot,item,invoke,onBack,onClose,onChange,onBrowse}: ConnectorSetupProps & {item: Extract<ConnectorItem, {route: "service" | "composio-key"}>; onBrowse: () => void}) {
  const t = useLanguage(), mounted = useRef(true);
  const [phase,setPhase] = useState("loading"), [wait,setWait] = useState<string | null>(null);
  const [error,setError] = useState(""), [key,setKey] = useState(""), [busy,setBusy] = useState(false);
  const action = useBotService(invoke,bot.id);
  async function start(status: ServiceStatus) {
    if (!mounted.current) return;
    setError("");
    if (!status.hasKey) {setPhase("key");return;}
    if (!item.slug) {onBrowse();return;}
    let next: ServiceStatus["waits"][number] | ConnectionResult | undefined = status.waits.find(w=>w.app===item.slug);
    if (!next) {
      setPhase("starting");
      next = await action("connect",{slug:item.slug});
      onChange();
      if (!mounted.current) return;
      if (next.ready) {onClose();return;}
      if (next.setup) {setPhase("setup");return;}
    }
    setWait(next.accountId);setPhase("waiting");
  }
  function failed(e: unknown) {if(mounted.current){setPhase("failed");setError(errorText(e));}}
  const beginSetup = useEffectEvent(start);
  useEffect(()=>{
    let current=true;
    mounted.current=true;
    action("status").then(status => current ? beginSetup(status) : undefined).catch((e: unknown)=>{if(current)failed(e);});
    return ()=>{current=false;mounted.current=false;};
  },[action]);
  const callbacks = useRef({onChange,onClose});
  callbacks.current={onChange,onClose};
  useEffect(()=>{
    if (phase !== "waiting" || !wait) return;
    let active=true, timer: Timer | undefined;
    async function check() {
      try {
        const rows=await action("accounts");
        if (!active) return;
        const status=await action("status");
        if (!active) return;
        if (!status.waits.some(w=>w.accountId===wait)) {
          callbacks.current.onChange();
          if (rows.some(a=>a.id===wait && a.status==="active")) {callbacks.current.onClose();return;}
          failed(t("登录被拒绝、失败或已超时。","The sign-in was turned down, failed or took too long."));return;
        }
        setError("");
      } catch(e) {if(active)setError(errorText(e));}
      if(active)timer=setTimeout(check,2500);
    }
    void check();
    return ()=>{active=false;clearTimeout(timer);};
  },[action,phase,wait,t]);
  async function save(event: React.FormEvent) {
    event.preventDefault();
    if (busy || !key.trim())return;
    setBusy(true);setError("");
    try {
      const status=await action("projectKey",{key:key.trim()});
      onChange();
      if (mounted.current) {
        setKey("");
        try {await start(status);} catch(e) {failed(e);}
      }
    } catch(e) {if (mounted.current)setError(errorText(e));}
    finally {if(mounted.current)setBusy(false);}
  }
  const open = (path: string)=>invoke("openChatLink",{url:project+path}).catch((e: unknown)=>setError(errorText(e)));
  return <Modal title={item.name} className="connector-step connector-tool-step" onClose={onClose}>
    {["key","setup"].includes(phase) && <button type="button" className="connector-back" onClick={onBack}><ArrowLeft size={14}/>{t("返回","Back")}</button>}
    <div className={phase==="key" ? "connector-form-heading" : "connector-outcome"}><ConnectorBrand brand={phase==="key" ? "composio" : item.brand}/>
      <div><h3>{phase==="key" ? t("连接你的 Composio 账号","Connect your Composio account") : phase==="failed" ? t(`未能登录 ${item.name}`,`Couldn’t sign in to ${item.name}`) :
        phase==="setup" ? t("设置 OAuth 客户端","Set up an OAuth client") : phase==="waiting" ? t("在浏览器中完成","Finish in your browser") : t("正在连接…","Connecting…")}</h3>
      {phase==="setup" && <p>{t(`为 ${item.name} 在 Composio 添加 OAuth 客户端，然后返回并继续。`,`Set up an OAuth client for ${item.name} in Composio, then return to continue.`)}</p>}
      {phase==="waiting" && <p role="status"><Spinner size={14}/> {t(`在 Composio 页面登录 ${item.name}。`,`Sign in to ${item.name} on Composio’s page.`)}</p>}
      {phase==="key" && <p>{item.slug ? t(`连接账号后即可登录 ${item.name}。`,`Connect your account to sign in to ${item.name}.`) :
        t("连接账号以浏览所有 Composio 应用。","Connect your account to browse all Composio apps.")}</p>}</div></div>
    {phase==="key" && <form className="connector-url-form" onSubmit={save}><Field label={t("项目 API 密钥","Project API key")}>
      <input data-autofocus type="password" autoComplete="off" required value={key} onChange={e=>setKey(e.target.value)}/></Field>
      <div className="form-actions"><Button icon={ExternalLink} onClick={()=>open("/settings/api-keys")}>{t("获取 API 密钥","Get API key")}</Button>
        <Button type="submit" variant="primary" busy={busy} disabled={!key.trim()}>{t("保存并继续","Save and continue")}</Button></div></form>}
    <Notice>{error}</Notice>
    {phase==="setup" && <div className="connector-outcome-actions">
      <Button icon={ExternalLink} onClick={()=>open("/auth-configs")}>{t("重新打开页面","Open page again")}</Button>
      <Button variant="primary" onClick={()=>{setPhase("starting");action("status").then(start).catch(failed);}}>{t("继续","Continue")}</Button>
    </div>}
    {phase==="failed" && <div className="connector-outcome-actions">
      <Button onClick={()=>{setKey("");setPhase("key");setError("");}}>{t("更换密钥","Change key")}</Button>
      {/Auth Configs/.test(error) && <Button icon={ExternalLink} onClick={()=>open("/auth-configs")}>{t("打开授权配置","Open auth configs")}</Button>}
      <Button onClick={()=>{setPhase("starting");action("status").then(start).catch(failed);}}>{t("重试","Try again")}</Button></div>}
    {phase==="waiting" && wait && <div className="connector-outcome-actions"><Button onClick={onClose}>{t("关闭","Close")}</Button>
      <Button icon={ExternalLink} onClick={()=>action("reopenConnect",{accountId:wait}).catch((e: unknown)=>setError(errorText(e)))}>{t("重新打开页面","Open page again")}</Button></div>}
  </Modal>;
}
