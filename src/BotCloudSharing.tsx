import type { BotTemplate, CloudStatus, CommandArgs, CommandCall, Invoke, ShareSelection, ShareServices, ShareSkill } from "./model.ts";
import { selfHostedShareOrigin } from "../shared/bot-share-service.mts";
import { ShareServiceChoices } from "./BotSharedServices";
import { useEffect, useState } from "react";
import { Button, Field, Notice, errorText } from "./ui";
import { useLanguage } from "./preferences";

type CloudAction = "botCloudPublish" | "botCloudConnect" | "botCloudStop" | "botCloudCopy";

export function BotCloudSharing({invoke,botId,selection,pictureRevision}: {invoke: Invoke, botId: string, selection: ShareSelection | null, pictureRevision: number}) {
  const t = useLanguage();
  const [includePicture,setIncludePicture]=useState(true);
  const [serviceSelection,setServiceSelection]=useState<ShareServices>({tools:[],connectors:[]});
  const [state,setState] = useState<CloudStatus | null>(null), [error,setError] = useState(""), [busy,setBusy] = useState(false);
  const [connecting,setConnecting] = useState(false), [origin,setOrigin] = useState(""), [token,setToken] = useState("");
  const [stopping,setStopping] = useState(false), [copied,setCopied] = useState(false), [revision,reload] = useState(0);
  const [skills,setSkills]=useState<ShareSkill[]>([]),[selectedSkills,setSelectedSkills]=useState<NonNullable<CommandArgs<"botCloudPublish">["selectedSkills"]>>([]);
  useEffect(()=>{
    let active=true;
    if(state?.signedIn) invoke("botShareSkillChoices",{id:botId}).then(rows=>{
      if(active){setSkills(rows);setSelectedSkills(old=>old.filter(s=>rows.some(r=>r.name===s.name && r.revision===s.revision)));}
    }).catch((err: unknown)=>{if(active)setError(errorText(err));});
    return ()=>{active=false;};
  },[botId,state?.signedIn,invoke,revision]);
  useEffect(() => {
    let active = true;
    setState(null);
    setError("");
    invoke("botCloudStatus",{id:botId}).then(value => {if (active) setState(value);})
      .catch((err: unknown) => {if (active) setError(errorText(err));});
    return () => {active = false;};
  },[invoke,botId,revision]);
  async function act(...call: CommandCall<CloudAction> | ["botCloudDisconnect"]) {
    if (busy) return;
    setBusy(true); setError(""); setCopied(false);
    try {
      await invoke(...call);
      if (call[0] === "botCloudCopy") setCopied(true);
      else {setConnecting(false);setStopping(false);reload(value => value + 1);}
    } catch (err) {setError(errorText(err));}
    finally {setToken("");setBusy(false);}
  }
  return <section className="bot-sharing">
    <h3>{t("云分享","Cloud sharing")}</h3>
    {state?.signedIn && <ShareServiceChoices botId={botId} invoke={invoke} selection={serviceSelection} update={setServiceSelection}/>}
    {state?.signedIn && <label className="bot-option bot-share-choice">{t("包含当前头像","Include current picture")}<input type="checkbox" checked={includePicture} disabled={busy} onChange={e=>setIncludePicture(e.target.checked)}/></label>}
    {state?.signedIn && skills.map(skill=><div key={skill.name} className="bot-template-preview">
      <label className="bot-option bot-share-choice"><span>{skill.name}{skill.unavailable && t(" · 无法分享"," · Unavailable")}</span>
        <input type="checkbox" disabled={busy||skill.unavailable} checked={selectedSkills.some(s=>s.name===skill.name)}
          onChange={e=>setSelectedSkills(old=>e.target.checked && !skill.unavailable?[...old,{name:skill.name,revision:skill.revision}]:old.filter(s=>s.name!==skill.name))}/>
      </label>
      {selectedSkills.some(s=>s.name===skill.name) && skill.files?.map(f=><details key={f.path}><summary>{f.path}</summary><pre>{f.text}</pre></details>)}
    </div>)}
    {state?.share && <p className="bot-settings-note">{state.share.url}</p>}
    <div className="bot-share-actions">
      {state?.signedIn && <>
        <Button disabled={!selection || busy} onClick={() => selection && act("botCloudPublish",{id:botId,...selection,serviceSelection,includePicture,pictureRevision,selectedSkills,expected:state.share})}>
          {state.share ? t("更新链接","Update link") : t("发布分享链接","Publish link")}</Button>
        {state.share && <><Button disabled={busy} onClick={() => act("botCloudCopy",{id:botId})}>{copied ? t("已复制","Copied") : t("复制链接","Copy link")}</Button>
          <Button disabled={busy} onClick={() => setStopping(true)}>{t("停止分享","Stop sharing")}</Button></>}
      </>}
      <Button disabled={busy} onClick={() => setConnecting(!connecting)}>
        {state?.signedIn ? t("管理云账号","Manage cloud account") : t("连接云分享服务","Connect sharing service")}</Button>
    </div>
    {stopping && <><p>{t("停止后，接收者将无法继续使用这个链接。","Stopping makes this link unavailable to recipients.")}</p>
      <Button disabled={busy} onClick={() => state?.share && act("botCloudStop",{id:botId,expected:state.share})}>{t("确认停止","Stop link")}</Button>
      <Button disabled={busy} onClick={() => setStopping(false)}>{t("取消","Cancel")}</Button></>}
    {connecting && <>
      <Field label={t("分享服务地址","Sharing service URL")}><input type="url" placeholder="https://" value={origin} onChange={e => setOrigin(e.target.value)}/></Field>
      <Field label={t("服务签发的访问令牌","Service access token")}><input type="password" autoComplete="off" value={token} onChange={e => setToken(e.target.value)}/></Field>
      <div className="bot-share-actions">
        <Button disabled={!origin.trim() || !token.trim() || busy} onClick={() => act("botCloudConnect",{origin,token})}>{t("验证并连接","Verify and connect")}</Button>
        {state?.signedIn && <Button disabled={busy} onClick={() => act("botCloudDisconnect")}>{t("断开账号","Disconnect account")}</Button>}
      </div>
    </>}
    <Notice>{error}</Notice>
    {error && <Button disabled={busy} onClick={() => reload(value => value + 1)}>{t("刷新状态","Refresh status")}</Button>}
  </section>;
}

export function BotCloudImport({invoke,onImport,disabled}: {invoke: Invoke, onImport: (template: BotTemplate) => void, disabled: boolean}) {
  const t = useLanguage();
  const [open,setOpen] = useState(false), [link,setLink] = useState(""), [busy,setBusy] = useState(false), [error,setError] = useState("");
  const serviceOrigin=selfHostedShareOrigin(link);
  async function load() {
    setBusy(true);setError("");
    try { onImport(await invoke("botCloudReceive",{link,serviceOrigin})); setOpen(false); setLink(""); }
    catch (err) {setError(errorText(err));}
    finally {setBusy(false);}
  }
  return <>{!open ? <Button disabled={disabled} onClick={() => setOpen(true)}>{t("从分享链接导入","Import share link")}</Button> :
    <><Field label={t("Bot 分享链接","Bot share link")}><input value={link} onChange={e => setLink(e.target.value)}/></Field>
      {serviceOrigin && <p className="bot-settings-note">{t("匿名预览服务","Preview anonymously from")} · {serviceOrigin}</p>}
      <div className="bot-share-actions">
        <Button busy={busy} disabled={disabled || !link.trim()} onClick={load}>{t("预览分享","Preview share")}</Button>
        <Button disabled={busy} onClick={() => setOpen(false)}>{t("取消","Cancel")}</Button></div></>}
    <Notice>{error}</Notice></>;
}
