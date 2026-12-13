import type { CommandCall, Invoke, PeerRoster, PeerSettings, Timer } from "./model.ts";
import {useEffect, useState} from "react";
import {Button, Field, Notice, Select, errorText} from "./ui";
import {useLanguage} from "./preferences";

export function BotPeerSettings({invoke,onChange}: {invoke: Invoke, onChange?: (updated: PeerSettings) => void}) {
  const t=useLanguage();
  const [settings,setSettings]=useState<PeerSettings | null>(null), [address,setAddress]=useState(""), [adding,setAdding]=useState(false);
  const [invite,setInvite]=useState(""), [name,setName]=useState(""), [input,setInput]=useState(""), [copied,setCopied]=useState(false);
  const [busy,setBusy]=useState(false), [error,setError]=useState(""), [roster,setRoster]=useState<{id: string, bots: PeerRoster["bots"]} | null>(null);
  useEffect(()=>{
    let active=true;
    invoke("botPeerSettings").then(value=>{
      if (active) {setSettings(value);setAddress(value.address || value.addresses[0] || "");}
    }).catch((err: unknown)=>{if (active) setError(errorText(err));});
    return ()=>{active=false;};
  },[invoke]);
  useEffect(()=>{
    if(!invite) return;
    let active=true, timer: Timer;
    async function refresh(){
      try {
        const value=await invoke("botPeerSettings");
        if(!active) return;
        setSettings(value);
        if(!value.inviteExpiresAt){setInvite("");setCopied(false);return;}
        timer=setTimeout(refresh,Math.min(2000,Math.max(100,value.inviteExpiresAt-Date.now())));
      } catch(err){if(active)setError(errorText(err));}
    }
    void refresh();
    return ()=>{active=false;clearTimeout(timer);};
  },[invite,invoke]);
  async function act(...call: CommandCall<"botPeerOffer" | "botPeerStop" | "botPeerRoster" | "botPeerPair" | "botPeerRemove" | "botPeerRevoke">) {
    if (busy) return;
    const [method,payload] = call;
    setError("");setBusy(true);setCopied(false);
    try {
      if (method==="botPeerOffer") setInvite((await invoke(method,payload)).link);
      else if (method==="botPeerRoster") setRoster({id:payload.id,bots:(await invoke(method,payload)).bots});
      else if (method==="botPeerStop") await invoke(method);
      else await invoke(...call);
      if (method==="botPeerStop") setInvite("");
      if (method==="botPeerPair") {setInput("");setName("");setAdding(false);}
      if (method==="botPeerRemove") setRoster(null);
      const updated=await invoke("botPeerSettings");
      setSettings(updated);
      if (method==="botPeerPair" || method==="botPeerRemove") onChange?.(updated);
    } catch(err){setError(errorText(err));}
    finally{setBusy(false);}
  }
  return <section className="bot-sharing">
    <h3>{t("BoTeam 计算机","BoTeam computers")}</h3>
    {settings?.hosts.map(host=><div className="bot-inset" key={host.id}>
      <div className="bot-option"><strong className="bot-option-content">{host.name}</strong>
        <Button disabled={busy} onClick={()=>act("botPeerRoster",{id:host.id})}>{t("连接","Connect")}</Button>
        <Button disabled={busy} onClick={()=>act("botPeerRemove",{id:host.id})}>{t("移除","Remove")}</Button></div>
      {roster?.id===host.id && (roster.bots.length ? roster.bots.map(bot=><div className="bot-option" key={bot.id}>
        <span className="bot-option-content">{bot.name}</span>{bot.paused ? t("已暂停","Paused") : bot.provider}</div>) :
        <p className="bot-settings-note">{t("这台电脑还没有 Bot。","No bots on this computer yet.")}</p>)}
    </div>)}
    {adding ? <>
      <Field label={t("电脑名称","Computer name")}><input value={name} maxLength={120} onChange={e=>setName(e.target.value)}/></Field>
      <Field label={t("BoTeam 访问链接","BoTeam access link")}><input type="password" autoComplete="off" value={input} onChange={e=>setInput(e.target.value)}/></Field>
      <div className="bot-share-actions"><Button busy={busy} disabled={!name.trim() || !input.trim()} onClick={()=>act("botPeerPair",{name,link:input})}>{t("配对","Pair")}</Button>
        <Button disabled={busy} onClick={()=>{setAdding(false);setInput("");}}>{t("取消","Cancel")}</Button></div>
    </> : <Button disabled={busy} onClick={()=>setAdding(true)}>{t("添加 BoTeam 计算机","Add BoTeam computer")}</Button>}
    {settings && <details className="bot-inset">
      <summary>{t("共享这台电脑","Share this computer")}</summary>
      <Field label={t("网络地址","Network address")} hint={t("配对后，对方可在这台电脑创建 Bot，并在群聊中向它的 Bot 提问。访问链接五分钟内可用一次。","A paired computer can create bots here and ask them questions in a group. An access link is valid once for five minutes.")}>
        <Select value={address} disabled={busy || settings.sharing} onChange={e=>setAddress(e.target.value)}>{settings.addresses.map(addr=><option value={addr} key={addr}>{addr}</option>)}</Select>
      </Field>
      <div className="bot-share-actions">
        <Button disabled={busy || !address} onClick={()=>act("botPeerOffer",{address})}>{t("创建访问链接","Create access link")}</Button>
        {settings.sharing && <Button disabled={busy} onClick={()=>act("botPeerStop",{})}>{t("停止共享","Stop sharing")}</Button>}
      </div>
      {invite && <div className="bot-share-actions"><input readOnly value={invite} aria-label={t("访问链接","Access link")} onFocus={e=>e.target.select()}/>
        <Button onClick={async()=>{try{await invoke("botPeerCopyOffer");setCopied(true);}catch(err){setError(errorText(err));}}}>{copied?t("已复制","Copied"):t("复制","Copy")}</Button></div>}
      {settings.clients.map(client=><div className="bot-option" key={client.id}>
        <span className="bot-option-content">{client.name}</span><Button disabled={busy} onClick={()=>act("botPeerRevoke",{id:client.id})}>{t("撤销访问","Revoke access")}</Button></div>)}
      <Notice>{settings.error}</Notice>
    </details>}
    <Notice>{error}</Notice>
  </section>;
}
