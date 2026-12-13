import type { OpenChat, Timer } from "./model.ts";
import {useEffect,useState} from "react";
import {Copy} from "lucide-react";
import {appendComposerDraft} from "./composerDrafts";
import {Button,Notice,errorText} from "./ui";
import {useLanguage} from "./preferences";
import {WebhookSecretDialog} from "./WebhookSecretDialog";
import { useBotService, type ConnectorProps, type Webhook } from "./botServices";


export function BotConnectorWebhooks({bot,invoke,setup,onChat,onClose,onChange}: ConnectorProps & {setup: boolean; onChat: OpenChat; onClose: () => void}) {
  const t=useLanguage();
  const [hooks,setHooks]=useState<Webhook[] | null>(null),[busy,setBusy]=useState(false),[error,setError]=useState("");
  const [copied,setCopied]=useState(""),[sample,setSample]=useState(""),[signHook,setSignHook]=useState<Webhook | null>(null);
  const [revision,setRevision]=useState(0);
  const action=useBotService(invoke,bot.id,"webhooks");
  useEffect(()=>{
    if(setup || busy)return;
    let active=true,sequence=0,timer: Timer | undefined;
    function refresh(){
      if(document.hidden)return;
      const current=++sequence;
      action("list").then(rows=>{if(active && current===sequence)setHooks(rows);}).catch((e: unknown)=>{if(active && current===sequence)setError(errorText(e));});
    }
    const changed=()=>{if(!timer)timer=setTimeout(()=>{timer=undefined;refresh();},1000);};
    refresh();
    const unsubscribe=window.boteam?.subscribe(changed);
    const interval=setInterval(refresh,30000);
    document.addEventListener("visibilitychange",refresh);
    window.addEventListener("focus",refresh);
    return ()=>{active=false;unsubscribe?.();clearInterval(interval);clearTimeout(timer);window.removeEventListener("focus",refresh);document.removeEventListener("visibilitychange",refresh);};
  },[action,setup,busy,revision]);
  async function chat(ask: string) {
    setBusy(true);setError("");
    try {
      const id=await invoke("botHome",{id:bot.id});
      appendComposerDraft(id,ask);
      onClose();onChat(id);
    } catch(e) {setError(errorText(e));} finally {setBusy(false);}
  }
  async function run(operation: "list" | "url" | "toggle" | "sample" | "rotate" | "remove",hook: Webhook) {
    if (busy) return;
    if(operation==="remove" && !window.confirm(t(`移除“${hook.name}”？此地址将停止接收请求。`,`Remove “${hook.name}”? This URL will stop receiving requests.`)))return;
    if(operation==="rotate" && !window.confirm(t(`轮换“${hook.name}”的密钥？请更新发送端使用的地址。`,`Rotate the key for “${hook.name}”? Update the URL used by its senders.`)))return;
    setBusy(true);setError("");setSample("");setCopied("");
    try {
      const hookId=hook.id;
      if(operation==="url") {
        const result=await action(operation,{hookId});
        await invoke("copyConnectorSecret",{text:result.url});
        setCopied(hook.id);
      } else {
        const result=operation==="list" ? await action("list") : operation==="toggle" ? await action(operation,{hookId,enabled:!hook.enabled}) : await action(operation,{hookId});
        setHooks(result);
        if(operation==="sample") setSample(hook.id);
        if(operation==="remove" && !result.length)onClose();
        onChange();
      }
    } catch(e) {setError(errorText(e));} finally{setBusy(false);}
  }
  const add=()=>chat(t("设置一个 Webhook，用于 ","Set up a webhook that "));
  return <section className="connector-webhooks">
    {setup ? <><h3>{t("添加 Webhook","Add Webhooks")}</h3>
      <p>{t(`${bot.name} 会在聊天中询问要由什么事件启动，然后给你调用地址。`,`${bot.name} sets this up with you in chat. It asks what should start it, then gives you the address to call.`)}</p>
      <div className="form-actions"><Button variant="primary" disabled={busy || bot.paused} onClick={add}>{t("在聊天中设置","Set up in chat")}</Button></div></> : <>
      <p>{t("本机脚本可以向 Webhook 地址发送 POST 请求。为 BOTEAM_WEBHOOK_ORIGIN 配置 HTTPS 代理后，外部服务也可以调用。",
        "Local scripts can POST to the webhook URL. Configure an HTTPS proxy with BOTEAM_WEBHOOK_ORIGIN to accept calls from external services.")}</p>
      {hooks?.[0]?.port && <p>{t("本机监听地址","Local listener")} <code>127.0.0.1:{hooks[0].port}</code></p>}
      <Button disabled={busy || bot.paused} onClick={add}>{t("在聊天中添加","Add in chat")}</Button>
      {hooks?.map(hook=><article key={hook.id}>
        <h3>{hook.name}</h3><p>{hook.enabled ? t("已开启","On") : t("已暂停","Paused")}</p>
        <dl><dt>{t("启动","Starts")}</dt><dd>{hook.prompt}</dd><dt>{t("仅当","Only when")}</dt><dd>{[
          hook.textContains,...(hook.filters?.where || []).map(c=>[c.path,c.op,...(c.values || [])].join(" ")),
          hook.filters?.subject && hook.filters.subjectFrom+" = "+hook.filters.subject
        ].filter(Boolean).join(" · ") || t("每次调用","Every call")}</dd>
          {!!hook.filters?.pick?.length && <><dt>{t("引用字段","Quoted fields")}</dt><dd>{hook.filters.pick.join(", ")}</dd></>}</dl>
        <div className="form-actions">
          <Button icon={Copy} disabled={busy} onClick={()=>run("url",hook)}>{copied===hook.id ? t("已复制","Copied") : t("复制 URL","Copy URL")}</Button>
          <Button disabled={busy} onClick={()=>run("toggle",hook)}>{hook.enabled ? t("暂停","Pause") : t("启用","Enable")}</Button>
          <Button disabled={busy || !hook.enabled} onClick={()=>run("sample",hook)}>{sample===hook.id ? t("示例调用已发送","Sample call sent") : t("发送示例调用","Send a sample call")}</Button>
          <Button disabled={busy} onClick={()=>setSignHook(hook)}>{hook.adapter?t("更改签名密钥…","Change signing secret…"):t("添加签名密钥…","Add signing secret…")}</Button>
          <Button disabled={busy || bot.paused} onClick={()=>chat(t(`修改“${hook.name}”（Webhook ${hook.id}）的运行条件：`,`Change when “${hook.name}” (webhook ${hook.id}) runs: `))}>{t("在聊天中编辑","Edit in chat")}</Button>
          <Button disabled={busy} onClick={()=>run("rotate",hook)}>{t("轮换密钥…","Rotate key…")}</Button>
          <Button disabled={busy} onClick={()=>run("remove",hook)}>{t("移除","Remove")}</Button>
        </div>
        <details><summary>{t("最近调用","Recent calls")}</summary>
          {(hook.recent || []).length ? <ul>{hook.recent.map((r,i)=><li key={r.at+":"+i}>
            {new Date(r.at).toLocaleString()} · {r.foldedInto ? t("已并入运行","Folded into run") : ({
              done:t("已完成","Completed"),running:t("运行中","Running"),failed:t("失败","Failed"),interrupted:t("已中止","Stopped"),queued:t("待运行","Queued"),
            })[r.status || ""] || (r.matched ? t("已匹配","Matched") : t("未匹配","Not matched"))}
            {!!r.sample && <> · {t("示例调用","Sample call")}</>}
            {r.chatId && <button type="button" className="connector-link" onClick={()=>{if(r.chatId){onClose();onChat(r.chatId);}}}>{t("查看聊天","View chat")}</button>}
          </li>)}</ul> : <p>{t("尚无调用","No calls yet")}</p>}
          <Button disabled={busy} onClick={()=>run("list",hook)}>{t("刷新","Refresh")}</Button>
        </details></article>)}
    </>}
    {signHook && <WebhookSecretDialog bot={bot} hook={signHook} invoke={invoke} onClose={()=>setSignHook(null)}
      onChange={()=>{setRevision(value=>value+1);onChange();}}/>}
    <Notice>{error}</Notice>
  </section>;
}
