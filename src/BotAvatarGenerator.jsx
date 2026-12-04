import React, {useEffect,useRef,useState} from "react";
import {WandSparkles} from "lucide-react";
import {cropBotPicture} from "./botPictureFile";
import {useLanguage} from "./preferences";
import {Button,Notice,errorText} from "./ui";

const invoke=(method,payload)=>window.boteam.invoke(method,payload);
const requests=new Map();
const rememberKey="bot-avatar-image-agent";

export function BotAvatarGenerator({owner,apply,disabled=false,onRunningChange}) {
  const t=useLanguage();
  const [agents,setAgents]=useState([]),[agent,setAgent]=useState("");
  const [expanded,setExpanded]=useState(false),[description,setDescription]=useState("");
  const [pending,setPending]=useState(null),[error,setError]=useState("");
  const active=useRef(false);
  useEffect(()=>{
    active.current=true;
    let subscribed=true;
    invoke("botAvatarCapability").then(list=>{
      if(!subscribed) return;
      setAgents(list);
      const saved=localStorage.getItem(rememberKey);
      setAgent((list.find(a=>a.agent===saved) || list.find(a=>a.status==="ready") || list[0])?.agent || "");
    }).catch(e=>{if(subscribed)setError(errorText(e));});
    const request=requests.get(owner);
    if(request){
      setDescription(request.description);setExpanded(true);setPending(request.id);
      request.promise.then(()=>{if(subscribed)setPending(null);},e=>{
        if(subscribed){setPending(null);setError(errorText(e));}
      });
    }
    return ()=>{subscribed=false;active.current=false;};
  },[owner]);
  useEffect(()=>{onRunningChange?.(Boolean(pending));},[pending,onRunningChange]);
  async function start(){
    if(disabled || requests.has(owner) || !description.trim()) return;
    const id=crypto.randomUUID();
    setError("");setPending(id);localStorage.setItem(rememberKey,agent);
    const request={id,description,canceled:false};
    request.promise=(async()=>{
      const result=await invoke("botAvatarGenerate",{requestId:id,agent,description});
      const bytes=Uint8Array.from(atob(result.base64),c=>c.charCodeAt(0));
      const png=await cropBotPicture(new Blob([bytes],{type:result.mimeType}),t);
      if(!request.canceled) await apply(png);
    })().finally(()=>{requests.delete(owner);});
    requests.set(owner,request);
    try {await request.promise;}
    catch(e){if(active.current && !request.canceled)setError(errorText(e));}
    finally {if(active.current)setPending(null);}
  }
  async function cancel(){
    const current=requests.get(owner);
    if(!current) return;
    current.canceled=true;
    try {await invoke("botAvatarCancel",{requestId:current.id});}
    catch(e){setError(errorText(e));}
  }
  if(!agents.length && !pending) return <Notice>{error}</Notice>;
  return <div className="bot-avatar-generator">
    <Button icon={WandSparkles} aria-expanded={expanded} onClick={()=>setExpanded(!expanded)}>{t("生成头像","Generate picture")}</Button>
    {expanded && <div className="avatar-generation-controls">
      <textarea aria-label={t("描述 Bot 的形象","Describe your bot’s look")} placeholder={t("描述 Bot 的形象…","Describe your bot’s look…")}
        value={description} maxLength={500} disabled={!!pending} onChange={e=>setDescription(e.target.value)}
        onKeyDown={e=>{if(e.key==="Enter" && !e.shiftKey && !e.nativeEvent.isComposing){e.preventDefault();if(agents.some(a=>a.agent===agent && a.status==="ready")) start();}}}/>
      <div className="bot-picture-tools">
        <select aria-label={t("生图智能体","Image agent")} disabled={!!pending} value={agent} onChange={e=>setAgent(e.target.value)}>
          {agents.map(a=><option key={a.agent} value={a.agent}>{a.agent==="codex"?"Codex":"Grok"}{a.status==="signed-out"?t(" · 请登录"," · Sign in"):""}</option>)}
        </select>
        {pending ? <><span role="status">{t("正在生成…","Generating…")}</span><Button onClick={cancel}>{t("取消","Cancel")}</Button></>
          : <Button disabled={disabled||!description.trim()||!agents.some(a=>a.agent===agent && a.status==="ready")} onClick={start}>{t("生成","Generate")}</Button>}
      </div>
    </div>}
    <Notice>{error}</Notice>
  </div>;
}
