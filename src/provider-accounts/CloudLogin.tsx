import { useCallback, useEffect, useRef, useState } from "react";
import type { AntigravityAccess } from "../../shared/provider-accounts.mts";
import type { Account, Invoke } from "../model";
import { useLanguage } from "../preferences";
import { Button, errorText, Field, Modal, Notice } from "../ui";

type Method = AntigravityAccess["method"];
const methods: Record<Method,string> = {
  "oauth-business":"Gemini Enterprise",
  "agent-platform":"Google Agent Platform",
  "gemini-api-key":"Gemini API",
};

export function cloudName(account:Account) {
  return methods[account.sourceKind as Method] || "Antigravity";
}

interface Props {
  account?: Account;
  invoke: Invoke;
  onClose: () => void;
  onDone: (id:string) => Promise<void>;
}

export function CloudLogin({account,invoke,onClose,onDone}:Props) {
  const t = useLanguage();
  const [method,setMethod] = useState<Method>(account?.sourceKind as Method || "oauth-business");
  const [name,setName] = useState(account?.note || "");
  const [project,setProject] = useState(account?.organization?.split(" · ")[0] || "");
  const [location,setLocation] = useState(account?.organization?.split(" · ")[1] || "");
  const [key,setKey] = useState("");
  const [environment,setEnvironment] = useState(false);
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState("");
  const active = useRef<string|null>(null);
  const cancel = useCallback(() => {
    const requestId = active.current;
    active.current = null;
    if (requestId) void invoke("cancelLogin",{requestId}).catch(()=>{});
  },[invoke]);
  useEffect(()=>cancel,[cancel]);
  const close = () => { cancel(); setKey(""); onClose(); };
  const api = method==="gemini-api-key";
  const enterprise = method==="oauth-business";
  const ready = name.trim() && (api ? environment || key.trim() : !enterprise || project.trim() && location.trim());
  async function submit() {
    if (!ready || active.current) return;
    const requestId = crypto.randomUUID();
    active.current=requestId;
    setBusy(true);
    setError("");
    const cloud:AntigravityAccess = {
      method, label:name.trim(),
      ...(api ? (environment ? {useEnvironment:true} : {key:key.trim()})
        : {project:project.trim()||undefined,location:location.trim()||undefined}),
    };
    setKey("");
    try {
      const id = await invoke("login",{provider:"antigravity",accountId:account?.id,requestId,cloud});
      if (active.current===requestId) await onDone(id);
    } catch (err) {
      if (active.current===requestId) setError(errorText(err));
    } finally {
      if (active.current===requestId) { active.current=null; setBusy(false); }
    }
  }
  return <Modal title={account?t("重新授权 Antigravity","Reauthorize Antigravity"):t("连接 Antigravity","Connect Antigravity")}
    onClose={close} subtitle={t("这些连接可能单独计费，只能手动选择，不参与自动切换。","These connections may incur separate charges. They are manual only and excluded from auto-switching.")}>
    <form className="pa-cloud" onSubmit={event=>{event.preventDefault();void submit();}}>
      <Field label={t("登录方式","Sign-in method")}>
        <select disabled={busy || !!account} value={method} onChange={e=>{setMethod(e.target.value as Method);setKey("");setError("");}}>
          {Object.entries(methods).map(([id,title])=><option key={id} value={id}>{title}</option>)}
        </select>
      </Field>
      <Field label={t("账户名称","Account name")}>
        <input value={name} data-autofocus maxLength={80} disabled={busy} placeholder={t("例如，研发项目","e.g. Research")}
          onChange={e=>setName(e.target.value)} />
      </Field>
      {api ? <>
        {!environment && <Field label={t("Gemini API 密钥","Gemini API key")} hint={t("通过 Google 模型列表验证密钥，并在本机加密保存。","Checks access to Google's model list and saves the key encrypted on this device.")}>
          <input type="password" autoComplete="off" spellCheck={false} maxLength={8192} disabled={busy} value={key}
            onChange={e=>setKey(e.target.value)} />
        </Field>}
        <label className="pa-check">
          <input type="checkbox" disabled={busy} checked={environment} onChange={e=>{setEnvironment(e.target.checked);setKey("");}}/>
          {t("使用环境变量 GEMINI_API_KEY","Use the GEMINI_API_KEY environment variable")}
        </label>
      </> : <>
        <Field label={t("Google Cloud 项目 ID","Google Cloud project ID")}>
          <input disabled={busy} value={project} autoComplete="off" spellCheck={false} onChange={e=>setProject(e.target.value)}
            placeholder={enterprise ? "my-project" : "GOOGLE_CLOUD_PROJECT"} maxLength={30}/>
        </Field>
        <Field label={t("区域","Location")} hint={enterprise
          ? t("使用组织指定的项目和区域，然后在浏览器中登录 Google。","Enter the project and location from your organization and sign in with Google in your browser.")
          : t("使用应用默认凭据。可先运行 gcloud auth application-default login。","Uses Application Default Credentials. Run gcloud auth application-default login to set them up.")}>
          <input disabled={busy} value={location} autoComplete="off" spellCheck={false} onChange={e=>setLocation(e.target.value)}
            placeholder={enterprise ? "us-central1" : "GOOGLE_CLOUD_LOCATION / global"} maxLength={62}/>
        </Field>
      </>}
      <Notice>{error}</Notice>
      <div className="form-actions">
        <Button onClick={close}>{t("取消","Cancel")}</Button>
        <Button type="submit" variant="primary" busy={busy} disabled={!ready}>{busy?t("正在连接…","Connecting…"):t("连接账户","Connect account")}</Button>
      </div>
    </form>
  </Modal>;
}
