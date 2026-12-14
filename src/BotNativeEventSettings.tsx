import { useEffect, useState } from "react";
import { ExternalLink } from "lucide-react";
import { Button, Notice, errorText } from "./ui";
import { useLanguage } from "./preferences";

import type { NativeEventOperation, NativeProvider, ServiceReplies } from "../shared/contracts/services.mts";
import type { NativeFields, NativeRequest } from "./botServices";

interface EventSettingsProps {
  provider: NativeProvider;
  accountId: string;
  accountLabel: string;
  request: NativeRequest;
  paused: boolean;
}

export function BotNativeEventSettings({provider,accountId,request,paused,accountLabel}: EventSettingsProps) {
  const t=useLanguage();
  const [view,setView]=useState<ServiceReplies["nativeConnector"]["eventStatus"] | null>(null),[busy,setBusy]=useState(false),[secret,setSecret]=useState(""),[error,setError]=useState("");
  useEffect(()=>{
    let live=true;
    request("eventStatus",{accountId}).then(value=>{if(live)setView(value);}).catch((e: unknown)=>{if(live)setError(errorText(e));});
    return ()=>{live=false;};
  },[request,accountId]);
  async function perform(operation: NativeEventOperation,extra?: NativeFields) {
    setBusy(true);setError("");
    try {setView(await request(operation,{accountId,...extra}));if(operation==="configureEvents")setSecret("");}
    catch(e){setError(errorText(e));} finally {setBusy(false);}
  }
  const github=provider==="github";
  return <details className="bot-provider-event-settings">
    <summary>{t("提及与分配事件","Mentions and assignments")}{view?.enabled ? " · "+t("已启用","Enabled") : ""}</summary>
    <Notice>{error}</Notice>
    {view && (view.url ? <>
      <p>{github ? t("此 Bot 的 GitHub App 共用一个事件入口。你可以在 Issue 或 PR 中提及","This bot’s GitHub App shares one endpoint. Mention it in an issue or pull request using")
        : t("工作区管理员可在 Linear 的 API 设置创建 Webhook，选择 Issues 和 Issue comments。在议题中提及","A workspace admin can add a webhook for Issues and Issue comments in Linear API settings. Mention the bot in an issue using")}{" "}
        <code>{view.mention}</code>。</p>
      <label>{t("公网 Webhook 地址","Public webhook URL")}<input readOnly value={view.url} onFocus={event=>event.target.select()}/></label>
      <p>{t("HTTPS 反向代理应转发到本机端口","Forward the HTTPS reverse proxy to local port")} <code>{view.port}</code>。</p>
      <Button disabled={busy} icon={ExternalLink} onClick={()=>perform("eventSettingsPage")}>{github?t("打开 GitHub App 设置","Open GitHub App settings"):t("打开 Linear API 设置","Open Linear API settings")}</Button>
      {!github && <div><p>{t("要用标签触发，请在 Linear 创建标签后同步。","To trigger by label, create this label in Linear and sync it here.")} <code>bot:{view.handle}</code></p>
        <Button disabled={busy || paused} onClick={()=>perform("syncEventLabel")}>{view.labelId?t("重新同步标签","Sync label again"):t("同步标签","Sync label")}</Button></div>}
      <label className="provider-reply-option"><input type="checkbox" checked={view.replyEnabled} disabled={busy || paused}
        onChange={e=>perform("toggleEventReplies",{enabled:e.target.checked})}/>{t("以 "+accountLabel+" 的身份回复原议题或评论","Reply to the originating issue or comment as "+accountLabel)}</label>
      <label>{t("Webhook 签名密钥","Webhook signing secret")}<input type="password" autoComplete="new-password" value={secret} onChange={e=>setSecret(e.target.value)}
        placeholder={view.configured?t("输入新密钥以更换","Enter a new secret to rotate"):t("粘贴服务提供的密钥","Paste the provider’s signing secret")}/></label>
      <div className="form-actions">
        <Button disabled={!secret.trim() || busy || paused} onClick={()=>perform("configureEvents",{secret})}>{t("保存并启用","Save and enable")}</Button>
        {view.configured && <Button disabled={busy || (!view.enabled && paused)} onClick={()=>perform(view.enabled?"disableEvents":"enableEvents")}>
          {view.enabled?t("暂停接收","Pause events"):t("恢复接收","Resume events")}</Button>}
      </div>
    </> : <p>{t("请将 BOTEAM_WEBHOOK_ORIGIN 设置为公网 HTTPS 反向代理地址，然后重新启动应用。","Set BOTEAM_WEBHOOK_ORIGIN to your public HTTPS reverse proxy origin and restart the app.")}</p>)}
  </details>;
}
