import type { BotBinding, Timer, Translate } from "./model.ts";
import React, { useEffect, useEffectEvent, useRef, useState } from "react";
import { useBotService, type ConnectorItem, type ConnectorSetupProps } from "./botServices";
import { ChevronDown, ChevronLeft, ExternalLink, Link2 } from "lucide-react";
import { mcpAppHost, mcpAppUrl } from "../shared/bot-connector-catalog.mts";
import { authMessage, ConnectorOutcomeBadge } from "./BotOAuthFeedback";
import { ConnectorBrand } from "./ConnectorBrand";
import { useLanguage } from "./preferences";
import { Button, Field, Modal, Notice, Spinner, errorText } from "./ui";

import type { NewTool } from "../desktop/bot-service-types.mts";

interface Header { id: string; name: string; value: string }
interface ToolProps extends BotBinding { name: string }
type ToolPhase = "variable" | "edit" | "adding" | "key" | "signing" | "elsewhere" | "failed" | "done";

function suggestedName(address: string) {
  try {
    const skip=new Set(["mcp","server","servers","api","www","app","com","io","dev","ai"]);
    return new URL(address).hostname.split(".").map(s=>s.toLowerCase().replace(/[^a-z0-9]/g,""))
      .filter(s=>s && !skip.has(s)).join("-").slice(0,64) || "tool";
  } catch {return "";}
}

function HeaderFields({rows,onChange}: {rows: Header[]; onChange: (rows: Header[]) => void}) {
  const t=useLanguage();
  function update(row: Header,key: "name" | "value",value: string) {
    onChange(rows.map(r=>r===row ? {...r,[key]:value} : r));
  }
  return <div className="connector-header-fields">
    {rows.map(row=><div key={row.id} className="connector-header-pair">
      <Field label={t("请求头名称","Header name")}><input required autoComplete="off" spellCheck={false} placeholder="X-API-Key"
        value={row.name} onChange={e=>update(row,"name",e.target.value)}/></Field>
      <Field label={t("请求头值","Header value")}><input required type="password" autoComplete="off" value={row.value} onChange={e=>update(row,"value",e.target.value)}/></Field>
      <button type="button" aria-label={t("移除请求头","Remove header")} onClick={()=>onChange(rows.filter(r=>r!==row))}>×</button>
    </div>)}
    <button type="button" className="connector-link" disabled={rows.length>=16}
      onClick={()=>onChange([...rows,{id:crypto.randomUUID(),name:"",value:""}])}>{t("添加认证请求头","Add authentication header")}</button>
  </div>;
}
function authInput(rows: Header[],t: Translate) {
  const pairs=rows.map((r): [string,string] =>[r.name.trim().toLowerCase(),r.value.trim()]);
  if (new Set(pairs.map(([name])=>name)).size!==pairs.length) throw new Error(t("请求头名称重复。","Header names must be unique."));
  return pairs.length ? {headers:Object.fromEntries(pairs)} : {};
}

export function ToolKeyForm({bot,invoke,name,onSaved}: ToolProps & { onSaved: () => void }) {
  const t = useLanguage();
  const [key,setKey] = useState(""), [busy,setBusy] = useState(false), [error,setError] = useState("");
  const [headers,setHeaders]=useState<Header[]>([]);
  const action = useBotService(invoke,bot.id);
  return <form className="connector-url-form" onSubmit={async event=>{
    event.preventDefault();
    if ((!headers.length && !key.trim()) || busy) return;
    setBusy(true);setError("");
    try {
      await action("toolKey",{name,...(headers.length ? authInput(headers,t) : {key:key.trim()})});
      setKey("");setHeaders([]);onSaved();
    } catch(e) {setError(authMessage(e,t));} finally {setBusy(false);}
  }}>
    {!headers.length && <Field label={t("API 密钥","API key")}><input data-autofocus autoComplete="off" type="password" required value={key} onChange={e=>setKey(e.target.value)}/></Field>}
    <HeaderFields rows={headers} onChange={setHeaders}/>
    <Notice>{error}</Notice><Button variant="primary" type="submit" disabled={!headers.length && !key.trim()} busy={busy}>{t("连接","Connect")}</Button>
  </form>;
}

export function ToolRemoteSignIn({bot,invoke,name}: ToolProps) {
  const t=useLanguage();
  const [address,setAddress]=useState(""), [busy,setBusy]=useState(false);
  const [error,setError]=useState(""), [copied,setCopied]=useState(false);
  const action=useBotService(invoke,bot.id);
  async function finish(event: React.FormEvent) {
    event.preventDefault();
    if (!address.trim() || busy) return;
    setBusy(true);setError("");
    try {await action("finishToolLogin",{name,address:address.trim()});setAddress("");}
    catch(e) {setError(authMessage(e,t));} finally {setBusy(false);}
  }
  async function copy() {
    setError("");
    try {
      await invoke("copyConnectorSecret",{text:await action("toolLoginPage",{name})});
      setCopied(true);
    } catch(e) {setError(authMessage(e,t));}
  }
  return <div className="connector-remote-signin">
    <button type="button" className="connector-link" onClick={copy}>{copied ? t("已复制登录链接","Sign-in link copied") : t("复制登录链接","Copy sign-in link")}</button>
    <form className="connector-url-form" onSubmit={finish}>
      <Field label={t("回调地址","Callback address")} hint={t("在另一台电脑上授权后，将浏览器最后停留的完整地址粘贴到这里。","After signing in on the other computer, paste the full address its browser ended on.")}>
        <input autoFocus type="text" autoComplete="off" autoCapitalize="none" spellCheck={false} aria-invalid={!!error}
          value={address} onChange={e=>{setAddress(e.target.value);setError("");}}/>
      </Field>
      <Notice>{error}</Notice>
      <Button type="submit" disabled={!address.trim() || busy} busy={busy}>{t("完成登录","Finish sign-in")}</Button>
    </form>
  </div>;
}

export function BotConnectorTool({bot,item,invoke,onBack,onClose,onChange}: ConnectorSetupProps & { item: ConnectorItem }) {
  const t = useLanguage();
  const preset = item.route === "mcp" ? item : null;
  const variable = preset?.variable;
  const [phase,setPhase] = useState<ToolPhase>(preset ? variable ? "variable" : "adding" : "edit");
  const [headers,setHeaders]=useState<Header[]>([]), [paste,setPaste]=useState(false);
  const nameEdited=useRef(false);
  const [name,setName] = useState(preset?.key || ""), [url,setUrl] = useState("");
  const [value,setValue] = useState(variable?.choices ? variable.default : ""), [advanced,setAdvanced] = useState(false);
  const [error,setError] = useState(""), [failedAt,setFailedAt] = useState("add");
  const [browser,setBrowser]=useState("opening");
  const phaseFocus = useRef<HTMLButtonElement>(null);
  useEffect(()=>{if (document.activeElement === document.body) phaseFocus.current?.focus();},[phase,paste]);
  const target = useRef<NewTool | null>(null), attempt = useRef(0), started = useRef(false), mounted = useRef(false);
  const action = useBotService(invoke,bot.id);
  const title = preset?.name || (phase === "edit" ? item.name : name);
  async function login() {
    if (!target.current) return;
    const id = ++attempt.current;
    setError("");setPaste(false);setBrowser("opening");setPhase("signing");
    try {
      await action("login",{name:target.current.name});
      if (mounted.current && id === attempt.current) setPhase("done");
    } catch(e) {
      if (mounted.current && id === attempt.current) {setFailedAt("login");setError(authMessage(e,t));setPhase("failed");}
    } finally {
      // A browser flow already started can finish in the background.
      if (id === attempt.current) onChange();
    }
  }
  const trip=attempt.current;
  useEffect(()=>{
    if (phase!=="signing") return;
    let stopped=false, timer: Timer | undefined;
    async function watch() {
      if (!target.current) return;
      try {
        const status=await action("toolLoginStatus",{name:target.current.name});
        if (stopped || trip!==attempt.current) return;
        if (status.active) {
          if (status.awaiting!==false) setBrowser("waiting");
          else setBrowser(previous=>previous==="opening" ? "opening" : "finishing");
        }
        timer=setTimeout(watch,status.awaiting ? 1000 : 250);
      } catch {
        // Older hosts only report the result of login.
        if (!stopped && trip===attempt.current) setBrowser("waiting");
      }
    }
    void watch();
    return ()=>{stopped=true;clearTimeout(timer);};
  },[phase,trip,action]);
  async function retry() {
    const tool=target.current;
    if (!tool) return;
    setError("");setPhase("adding");
    try {
      const {servers}=await invoke("botOwnTools",{id:bot.id});
      if (!mounted.current) return;
      const saved=servers.find(row=>row.name===tool.name);
      if (saved && (!saved.url || new URL(saved.url).href!==new URL(tool.url).href)) {
        setPhase(preset ? "elsewhere" : "edit");
        setError(preset ? t("请先在管理中移除已有的应用，再添加其他地址。","Remove the existing app in Manage to add another address.")
          : t("此名称已用于其他工具，请换一个名称。","Another tool uses this name. Choose a different name."));
      } else if (saved && failedAt==="login") await login();
      else if (preset) await add(tool);
      else setPhase("edit");
    } catch(e) {setPhase("failed");setError(authMessage(e,t));}
  }
  async function add(tool: NewTool) {
    target.current = tool;
    setError("");setPhase("adding");
    try {
      const result = await action("addTool",tool);
      onChange();
      if (!mounted.current) return;
      if (result.auth === "browser") await login();
      else setPhase(result.auth === "key" ? "key" : "done");
    } catch(e) {setFailedAt("add");setError(authMessage(e,t));setPhase("failed");onChange();}
  }
  const addPreset = useEffectEvent(add);
  useEffect(() => {
    mounted.current = true;
    if (preset && !variable && !started.current) {
      started.current = true;
      void addPreset({name:preset.key,url:mcpAppUrl(preset)});
    }
    return () => { mounted.current = false; };
  },[preset,variable]);
  function save(event: React.FormEvent) {
    event.preventDefault();
    if (!preset) {
      try {void add({name:name.trim(),url:url.trim(),...authInput(headers,t)});}
      catch(e) {setError(errorText(e));}
      return;
    }
    if (!variable) return;
    const host = variable.choices ? value : mcpAppHost(value);
    if (host == null) {
      setAdvanced(true);setError(t(`请输入主机名，例如 ${variable.placeholder}。`,`Enter a host name, like ${variable.placeholder}.`));return;
    }
    void add({name:preset.key,url:mcpAppUrl(preset,host)});
  }
  const form = ["variable","edit"].includes(phase);
  const signing=phase==="signing", waiting=signing && browser==="waiting";
  const remote=waiting && paste;
  const failed=phase==="failed" || phase==="elsewhere";
  const badge=failed ? "failed" : phase==="done" ? "done" : phase==="adding" || (signing && !waiting) ? "waiting" : null;
  const signInTitle=remote ? t("在另一台电脑上登录","Sign in on another computer") :
    browser==="opening" ? t("正在打开授权页…","Opening the sign-in page…") :
    browser==="finishing" ? t("正在完成登录…","Finishing sign-in…") : t("在浏览器中完成","Finish in your browser");
  return <Modal title={title} className="connector-step connector-tool-step connector-mcp-step" onClose={onClose}>
    {(form || remote || phase==="adding") && <button type="button" className="connector-back" onClick={remote ? ()=>setPaste(false) : onBack}><ChevronLeft size={14}/>{t("返回","Back")}</button>}
    <div className={form || remote || phase === "key" ? "connector-form-heading" : "connector-outcome"}>
      <span className="connector-logo-badge">
        {preset ? <ConnectorBrand brand={item.brand}/> : <span aria-hidden className="connector-brand"><Link2 size={20}/></span>}
        {badge && <ConnectorOutcomeBadge kind={badge}/>}
      </span>
      <div aria-live="polite"><h3>{({
        variable:t(`添加 ${title}`,`Add ${title}`),edit:t("通过 URL 添加应用","Add an app by URL"),adding:t(`正在添加 ${title}…`,`Adding ${title}…`),
        key:t(`连接 ${title}`,`Connect ${title}`),signing:signInTitle,
        elsewhere:t(`${bot.name} 已添加 ${title}`,`${title} is already on ${bot.name}`),
        failed:failedAt==="login" ? t(`无法登录 ${title}`,`Couldn’t sign in to ${title}`) : t(`无法连接到 ${title}`,`Can’t reach ${title}`),
        done:t(`${title} 已添加到 ${bot.name}`,`${title} is on ${bot.name}`),
      })[phase]}</h3>
        {phase === "variable" && <p>{item.detail}</p>}
        {phase === "edit" && <p>{t(`${bot.name} 要使用的任意 MCP 服务器`,`Any MCP server ${bot.name} should use.`)}</p>}
        {phase === "done" && <p>{t(`${bot.name} 从下一轮起即可使用它的工具`,`${bot.name} can use its tools from its next turn.`)}</p>}
        {waiting && !remote && <p role="status"><Spinner size={14}/> {t(`登录 ${title} 并允许访问`,`Sign in to ${title} and allow access.`)}</p>}
        {failed && <p role="alert">{error}</p>}
      </div>
    </div>
    {form && <form className="connector-url-form" onSubmit={save}>
      {variable?.choices ? <Field label={t(variable.labelZh,variable.label)}>
        <select data-autofocus value={value} onChange={e=>setValue(e.target.value)}>{variable.choices.map(site=><option key={site.value} value={site.value}>
          {site.name} · {t(site.placeZh,site.place)}</option>)}</select></Field> :
        variable ? <><button className="connector-advanced" type="button" aria-expanded={advanced} onClick={()=>setAdvanced(!advanced)}>{t("高级","Advanced")}<ChevronDown size={16}/></button>
          {advanced && <Field label={t(variable.labelZh,variable.label)} hint={error || !variable.hintZh ? undefined : t(variable.hintZh,variable.hint)}>
            <input autoFocus autoComplete="off" aria-invalid={!!error} placeholder={variable.placeholder} spellCheck={false} value={value} onChange={e=>{setValue(e.target.value);setError("");}}/></Field>}</> :
          <><Field label={t("MCP 服务器 URL","MCP server URL")}><input data-autofocus required type="url" placeholder="https://" value={url} onChange={e=>{
            setUrl(e.target.value);if (!nameEdited.current) setName(suggestedName(e.target.value));
          }}/></Field>
          <Field label={t("应用名称","App name")}><input required maxLength={64} placeholder="my-app" value={name} onChange={e=>{
            nameEdited.current=Boolean(e.target.value);setName(e.target.value);
          }}/></Field>
          <HeaderFields rows={headers} onChange={setHeaders}/></>}
      <Notice>{error}</Notice><Button type="submit" variant="primary" disabled={bot.paused || (!preset && (!name.trim() || !url.trim()))}>{preset ? t("添加","Add") : t("添加应用","Add app")}</Button>
    </form>}
    {phase === "key" && <ToolKeyForm {...{bot,invoke}} name={name} onSaved={()=>{setPhase("done");onChange();}}/>}
    {remote && target.current && <ToolRemoteSignIn {...{bot,invoke}} name={target.current.name}/>}
    {!remote && (signing || failed || phase==="done") && <div className="connector-outcome-actions">
      <Button ref={phaseFocus} variant={phase === "done" ? "primary" : "ghost"} onClick={onClose}
        title={signing ? t("登录会在浏览器中继续","Sign-in continues in your browser") : undefined}>{phase === "done" ? t("完成","Done") : t("关闭","Close")}</Button>
      {signing && <Button icon={ExternalLink} disabled={!waiting} onClick={login}>{t("重新打开页面","Open page again")}</Button>}
      {phase==="elsewhere" && <Button variant="primary" onClick={onClose}>{t("管理","Manage")}</Button>}
      {phase==="failed" && variable && failedAt==="add" && <Button onClick={()=>{setError("");setPhase("variable");}}>{t("修改地址","Edit address")}</Button>}
      {phase === "failed" && <Button variant="primary" onClick={retry}>{t("重试","Try again")}</Button>}
    </div>}
    {waiting && !remote && <button type="button" className="connector-link connector-remote-link" onClick={()=>setPaste(true)}>{t("在另一台电脑上登录","Sign in on another computer")}</button>}
  </Modal>;
}
