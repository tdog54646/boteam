import React, {useState} from "react";
import {createPortal} from "react-dom";
import {Copy} from "lucide-react";
import {webhookSigners} from "../shared/bot-webhook-signers.mts";
import {useLanguage} from "./preferences";
import {Button,Field,Modal,Notice,Select,errorText} from "./ui";

import { useBotService, type ConnectorProps, type Webhook } from "./botServices";

export function WebhookSecretDialog({bot,hook,invoke,onClose,onChange}: ConnectorProps & {hook: Webhook; onClose: () => void}) {
  const t=useLanguage();
  const [adapter,setAdapter]=useState(hook.adapter || "standard");
  const [mode,setMode]=useState("generate"),[pasted,setPasted]=useState("");
  const [generated,setGenerated]=useState(""),[copied,setCopied]=useState(false);
  const [busy,setBusy]=useState(false),[error,setError]=useState("");
  const action=useBotService(invoke,bot.id,"webhooks");
  const signer=webhookSigners.find(item=>item.id===adapter) || webhookSigners[0];
  const choosesMode=signer.generate && signer.paste;
  const generate=signer.generate && (!choosesMode || mode==="generate");

  async function save(event: React.FormEvent) {
    event.preventDefault();
    if(busy || (!generate && !pasted.trim()))return;
    setBusy(true);setError("");
    try {
      const result=await action("secret",{
        hookId:hook.id,expectedGeneration:hook.generation,adapter,...(generate ? {generate:true} : {secret:pasted.trim()})});
      setPasted("");
      if(generate && result.secret)setGenerated(result.secret);
      onChange();
      if(!generate)onClose();
    } catch(e){setError(errorText(e));}
    finally{setBusy(false);}
  }

  async function copy() {
    setBusy(true);setError("");
    try{await invoke("copyConnectorSecret",{text:generated});setCopied(true);}
    catch{setError(t("复制失败，请重试。","Couldn’t copy. Try again."));}
    finally{setBusy(false);}
  }
  const title=generated ? t("签名密钥已就绪","Signing secret ready") : hook.adapter
    ? t("更改签名密钥","Change signing secret") : t("添加签名密钥","Add signing secret");
  const description=generated
    ? t(`请将密钥复制到 ${signer.name} 的 Webhook 设置中。`,`Copy the secret into the webhook settings for ${signer.name}.`)
    : t(`配置后，只有使用此密钥签名的调用才能启动“${hook.name}”。`,`Only calls signed with this secret can start “${hook.name}”.`);
  return createPortal(<Modal title={title} subtitle={description} onClose={()=>{if(!busy)onClose();}}>
    {generated ? <div className="form-actions">
      <Button onClick={onClose} disabled={busy}>{t("完成","Done")}</Button>
      <Button variant="primary" icon={Copy} busy={busy} onClick={copy}>
        {copied ? t("已复制密钥","Secret copied") : t("复制密钥","Copy secret")}
      </Button>
    </div> : <form className="connector-url-form" onSubmit={save}>
      <Field label={t("发送方","Sender")}>
        <Select value={adapter} disabled={busy} data-autofocus onChange={event=>{
          setAdapter(event.target.value);setMode("generate");setPasted("");setError("");
        }}>{webhookSigners.map(item=><option key={item.id} value={item.id}>{item.name}</option>)}</Select>
      </Field>
      {choosesMode && <div role="radiogroup" aria-label={t("密钥来源","Where the secret comes from")} className="form-actions">
        <label><input type="radio" name="webhook-secret-mode" value="generate" checked={mode==="generate"} disabled={busy}
          onChange={()=>{setMode("generate");setPasted("");}}/>{t("由 BoTeam 生成","BoTeam makes one")}</label>
        <label><input type="radio" name="webhook-secret-mode" value="paste" checked={mode==="paste"} disabled={busy}
          onChange={()=>setMode("paste")}/>{t("粘贴发送方的密钥","Paste the sender’s")}</label>
      </div>}
      {generate ? <p>{t(`BoTeam 会生成密钥。接下来请将其复制到 ${signer.name} 中。`,`BoTeam generates the secret for you to copy into ${signer.name}.`)}</p>
        : <Field label={t(`${signer.name} 密钥`,`${signer.name} secret`)} hint={choosesMode ? t("当发送方提供了自己的密钥时使用此项。","Use this when the sender gives you its own secret.") : undefined}>
          <input type="password" autoComplete="off" maxLength={1024} required value={pasted} disabled={busy}
            onChange={event=>setPasted(event.target.value)}/>
        </Field>}
      <div className="form-actions"><Button onClick={onClose} disabled={busy}>{t("取消","Cancel")}</Button>
        <Button type="submit" variant="primary" busy={busy} disabled={!generate && !pasted.trim()}>
          {generate ? t("生成密钥","Generate secret") : t("保存","Save")}
        </Button></div>
    </form>}
    <Notice>{error}</Notice>
  </Modal>,document.body);
}
