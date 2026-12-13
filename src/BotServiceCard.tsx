import type { CommandArgs, Invoke, ServiceCard } from "./model.ts";
import { useState } from "react";
import { Plug } from "lucide-react";
import { useLanguage } from "./preferences";
import { Button, errorText, Field, Notice } from "./ui";

export function BotServiceCard({card,invoke}: {card: ServiceCard, invoke: Invoke}) {
  const t=useLanguage();
  const [key,setKey]=useState(""),[pending,setPending]=useState(false),[error,setError]=useState("");
  const done=["connected","declined","expired"].includes(card.state);
  const opening=card.state==="opening",waiting=card.state==="waiting";
  async function reply(value: CommandArgs<"botServiceCard">["reply"],extra: {key?: string}={}) {
    setError("");setPending(true);
    try {await invoke("botServiceCard",{id:card.botId,cardId:card.id,reply:value,...extra});setKey("");}
    catch(e){setError(errorText(e));} finally {setPending(false);}
  }
  const labels: Record<string, string>={connected:t("已连接","Connected"),declined:t("暂不连接","Not connected"),expired:t("请求已失效","Request expired"),
    opening:t("正在打开登录","Opening sign-in"),waiting:t("等待浏览器登录","Waiting for sign-in")};
  const state = labels[card.state];
  return <div className="bot-service-chat-card">
    <div className="bot-service-title"><Plug size={16}/><strong>{card.kind==="composio" ? "Composio" : "MCP OAuth"} · {card.target}</strong></div>
    {state && <div className="bot-settings-note" role="status">{state}</div>}
    {!done && <>{card.needsKey ? <form onSubmit={event=>{event.preventDefault();reply("key",{key});}}>
      <Field label={t("添加此计算机的 Composio 项目密钥","Add this computer’s Composio project key")}>
        <input autoComplete="off" type="password" value={key} onChange={event=>setKey(event.target.value)}/>
      </Field><div className="form-actions"><Button type="submit" variant="primary" disabled={pending || !key.trim()}>{t("保存密钥","Save key")}</Button>
        <Button disabled={pending} onClick={()=>reply("decline")}>{t("以后再说","Not now")}</Button></div>
    </form> : <div className="form-actions">
      {waiting ? <Button disabled={pending} onClick={()=>reply("check")}>{t("检查登录状态","Check sign-in")}</Button> :
        <Button variant="primary" disabled={opening || pending} onClick={()=>reply("connect")}>{t("连接","Connect")}</Button>}
      <Button disabled={pending && !opening} onClick={()=>reply("decline")}>{t("暂不连接","Not now")}</Button>
    </div>}</>}
    <Notice>{error}</Notice>
  </div>;
}
