import React, { useEffect, useState } from "react";
import { Laptop } from "lucide-react";
import { Button, Field, Notice, errorText } from "./ui";
import { BotPeerSettings } from "./BotPeerSettings";
import { useLanguage } from "./preferences";

export function BotComputers({invoke}) {
  const t = useLanguage();
  const [list,setList] = useState(null), [error,setError] = useState(""), [busy,setBusy] = useState(false);
  const [adding,setAdding] = useState(false), [name,setName] = useState(""), [link,setLink] = useState("");
  const [selected,setSelected] = useState(""), [bots,setBots] = useState(null), [confirm,setConfirm] = useState("");
  useEffect(() => {
    let active = true;
    invoke("botComputerList").then(value => {if (active) setList(value);}).catch(err => {if (active) setError(errorText(err));});
    return () => {active = false;};
  },[invoke]);
  async function run(method,payload) {
    if (busy) return;
    setBusy(true);setError("");setConfirm("");
    try {
      const value = await invoke(method,payload);
      if (method === "botComputerRoster") {setSelected(payload.id);setBots(value);}
      else {setList(value);setAdding(false);setLink("");setName("");setSelected("");setBots(null);}
    } catch (err) {setError(errorText(err));}
    finally {setBusy(false);}
  }
  return <><BotPeerSettings invoke={invoke}/><section className="bot-sharing">
    <h3>{t("Orca 服务器","Orca servers")}</h3>
    {list?.hosts.map(host => <div className="bot-inset" key={host.id}>
      <div className="bot-option"><Laptop size={16}/><strong className="bot-option-content">{host.name}</strong>
        <Button disabled={busy} onClick={() => run("botComputerRoster",{id:host.id})}>{t("连接","Connect")}</Button>
        <Button disabled={busy} onClick={() => setConfirm(host.id)}>{t("移除","Remove")}</Button>
      </div>
      {confirm === host.id && <div className="bot-option"><span>{t("从此工作台移除配对？","Remove this pairing from the workspace?")}</span>
        <Button onClick={() => run("botComputerRemove",{id:host.id})}>{t("移除","Remove")}</Button>
        <Button onClick={() => setConfirm("")}>{t("取消","Cancel")}</Button></div>}
      {selected === host.id && bots && (bots.length ? bots.map(bot => <div key={bot.id} className="bot-option">
        <span className="bot-option-content">{bot.name}<small>{bot.specialty || bot.agent}</small></span>
        <span>{bot.paused ? t("已暂停","Paused") : bot.agent}</span>
      </div>) : <p className="bot-settings-note">{t("这台电脑还没有 Bot。","No bots on this computer yet.")}</p>)}
    </div>)}
    {list?.available === false && <p>{t("此电脑需要安装 Orca CLI 才能配对 Orca 服务器。","Install the Orca CLI on this computer to pair an Orca server.")}</p>}
    {adding ? <>
      <Field label={t("电脑名称","Computer name")}><input value={name} maxLength={120} onChange={e => setName(e.target.value)}/></Field>
      <Field label={t("访问链接","Access link")} hint={t("在远端 Orca 的「设置 → 远程服务器」为另一台设备创建访问链接。","In the remote Orca's Settings → Remote servers, create an access link for another device.")}>
        <input type="password" autoComplete="off" value={link} onChange={e => setLink(e.target.value)}/></Field>
      <div className="bot-share-actions"><Button busy={busy} disabled={!name.trim() || !link.trim()} onClick={() => run("botComputerPair",{name,link})}>{t("保存","Save")}</Button>
        <Button disabled={busy} onClick={() => {setAdding(false);setLink("");}}>{t("取消","Cancel")}</Button></div>
    </> : <Button disabled={!list?.available || busy} onClick={() => setAdding(true)}>{t("添加远程服务器","Add remote server")}</Button>}
    <Notice>{error}</Notice>
  </section></>;
}
