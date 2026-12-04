import React, {useEffect, useState} from "react";
import { useLanguage } from "./preferences";
import { Button, Field, Notice, errorText } from "./ui";

export function ShareServiceChoices({botId,invoke,selection,update}) {
  const t=useLanguage();
  const [choices,setChoices]=useState(null),[error,setError]=useState("");
  useEffect(()=>{
    let live=true;
    invoke("botServices",{id:botId,action:"shareChoices"}).then(data=>{if(live)setChoices(data);}).catch(err=>{if(live)setError(errorText(err));});
    return ()=>{live=false;};
  },[botId,invoke]);
  return <>{["tools","connectors"].map(type=>(choices?.[type] || []).map(row=>{
    const name=row.name || row.kind;
    const selected=selection[type].some(s=>(s.name || s.kind)===name);
    return <label key={type+name} className="bot-option bot-share-choice"><span>
      {type==="tools" ? "MCP · "+name : t("连接器提示","Connector suggestion")+" · "+name}
      {row.url && <small className="bot-settings-note">{row.url}{row.headerNames?.length ? " · "+row.headerNames.join(", ") : ""}</small>}</span>
      <input type="checkbox" checked={selected} onChange={e=>update({...selection,[type]:e.target.checked ? [...selection[type],row] : selection[type].filter(s=>(s.name || s.kind)!==name)})}/>
    </label>;
  }))}<Notice>{error}</Notice></>;
}
export function SharedServicesPreview({template}) {
  const t=useLanguage();
  return <>{(template.tools || []).map(tool=><details key={tool.name} className="bot-template-preview">
    <summary>MCP · {tool.name}</summary><code>{tool.url}</code>
    {tool.headerNames.length>0 && <p>{t("接收方需提供","Required on this computer")} · {tool.headerNames.join(", ")}</p>}
    <p>{t("创建后可在此 Bot 的工具设置中启用。","Enable this in the bot’s tool settings after creation.")}</p>
  </details>)}
    {template.connectors?.length>0 && <small>{t("建议连接","Suggested connectors")} · {template.connectors.map(c=>c.kind).join(", ")}</small>}
  </>;
}
export function SharedToolSetup({bot,invoke,onInstalled}) {
  const t=useLanguage();
  const [rows,setRows]=useState([]),[headers,setHeaders]=useState({}),[busy,setBusy]=useState(false),[error,setError]=useState("");
  const action=(name,p={})=>invoke("botServices",{id:bot.id,action:name,...p});
  useEffect(()=>{
    let live=true;
    invoke("botServices",{id:bot.id,action:"sharedSetup"}).then(data=>{if(live)setRows(data);}).catch(e=>{if(live)setError(errorText(e));});
    return ()=>{live=false;};
  },[bot.id,invoke]);
  async function handle(row,install) {
    setBusy(true);setError("");
    try {
      await action(install ? "installShared" : "dismissShared",{setupId:row.id,headers:headers[row.id] || {}});
      setHeaders(prev=>({...prev,[row.id]:{}}));setRows(prev=>prev.filter(r=>r.id!==row.id));onInstalled();
    } catch(e) {setError(errorText(e));} finally {setBusy(false);}
  }
  return <>{rows.filter(r=>r.kind==="tool").map(row=><div key={row.id} className="bot-option">
    <strong>{t("来自分享的 MCP 工具","Shared MCP tool")} · {row.name}</strong>
    <code className="bot-settings-note bot-mcp-command">{row.url}</code>
    <form onSubmit={e=>{e.preventDefault();handle(row,true);}}>
      {row.headerNames.map(name=><Field key={name} label={name}><input required autoComplete="off" type="password"
        value={headers[row.id]?.[name] || ""} onChange={e=>setHeaders({...headers,[row.id]:{...headers[row.id],[name]:e.target.value}})}/></Field>)}
      <div className="form-actions"><Button type="submit" variant="primary" disabled={busy}>{t("启用工具","Enable tool")}</Button>
        <Button disabled={busy} onClick={()=>handle(row,false)}>{t("忽略","Dismiss")}</Button></div>
    </form>
  </div>)}<Notice>{error}</Notice></>;
}
