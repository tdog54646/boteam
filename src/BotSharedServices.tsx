import type { Bot, BotTemplate, Invoke, ShareServices, SharedSetup } from "./model.ts";
import {useEffect, useState} from "react";
import { useLanguage } from "./preferences";
import { Button, Field, Notice, errorText } from "./ui";

import { useBotService } from "./botServices";

export function ShareServiceChoices({botId,invoke,selection,update}: {botId: string, invoke: Invoke, selection: ShareServices, update: (selection: ShareServices) => void}) {
  const t=useLanguage();
  const action=useBotService(invoke,botId);
  const [choices,setChoices]=useState<Partial<ShareServices> | null>(null),[error,setError]=useState("");
  useEffect(()=>{
    let live=true;
    action("shareChoices").then(data=>{if(live)setChoices(data);}).catch((err: unknown)=>{if(live)setError(errorText(err));});
    return ()=>{live=false;};
  },[action]);
  return <>{(["tools","connectors"] as const).map(type=>(choices?.[type] || []).map(row=>{
    const name="name" in row ? row.name : row.kind;
    const selected=selection[type].some(s=>("name" in s ? s.name : s.kind)===name);
    return <label key={type+name} className="bot-option bot-share-choice"><span>
      {type==="tools" ? "MCP · "+name : t("连接器提示","Connector suggestion")+" · "+name}
      {"url" in row && row.url && <small className="bot-settings-note">{row.url}{row.headerNames?.length ? " · "+row.headerNames.join(", ") : ""}</small>}</span>
      <input type="checkbox" checked={selected} onChange={e=>update({...selection,[type]:e.target.checked ? [...selection[type],row] : selection[type].filter(s=>("name" in s ? s.name : s.kind)!==name)})}/>
    </label>;
  }))}<Notice>{error}</Notice></>;
}
export function SharedServicesPreview({template}: {template: BotTemplate}) {
  const t=useLanguage();
  return <>{(template.tools || []).map(tool=><details key={tool.name} className="bot-template-preview">
    <summary>MCP · {tool.name}</summary><code>{tool.url}</code>
    {!!tool.headerNames?.length && <p>{t("接收方需提供","Required on this computer")} · {tool.headerNames.join(", ")}</p>}
    <p>{t("创建后可在此 Bot 的工具设置中启用。","Enable this in the bot’s tool settings after creation.")}</p>
  </details>)}
    {!!template.connectors?.length && <small>{t("建议连接","Suggested connectors")} · {template.connectors.map(c=>c.kind).join(", ")}</small>}
  </>;
}
export function SharedToolSetup({bot,invoke,onInstalled}: {bot: Bot, invoke: Invoke, onInstalled: () => void}) {
  const t=useLanguage();
  const action=useBotService(invoke,bot.id);
  const [rows,setRows]=useState<SharedSetup[]>([]),[headers,setHeaders]=useState<Record<string, Record<string, string>>>({}),[busy,setBusy]=useState(false),[error,setError]=useState("");
  useEffect(()=>{
    let live=true;
    action("sharedSetup").then(data=>{if(live)setRows(data);}).catch((e: unknown)=>{if(live)setError(errorText(e));});
    return ()=>{live=false;};
  },[action]);
  async function handle(row: SharedSetup,install: boolean) {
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
      {row.headerNames?.map(name=><Field key={name} label={name}><input required autoComplete="off" type="password"
        value={headers[row.id]?.[name] || ""} onChange={e=>setHeaders({...headers,[row.id]:{...headers[row.id],[name]:e.target.value}})}/></Field>)}
      <div className="form-actions"><Button type="submit" variant="primary" disabled={busy}>{t("启用工具","Enable tool")}</Button>
        <Button disabled={busy} onClick={()=>handle(row,false)}>{t("忽略","Dismiss")}</Button></div>
    </form>
  </div>)}<Notice>{error}</Notice></>;
}
