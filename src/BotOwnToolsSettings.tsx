import type { BotBinding, CommandArgs } from "./model.ts";
import { SharedToolSetup } from "./BotSharedServices";
import React, { useEffect, useState } from "react";
import { useLanguage } from "./preferences";
import { BotToolSignIn } from "./BotServiceConnections";
import { Button, errorText, Field, Notice, Select } from "./ui";

import { useBotService, type ToolConfig, type ToolRow } from "./botServices";
import type { ToolBinding } from "../desktop/bot-service-types.mts";

const blank = { name:"", transport:"stdio", command:"", args:"[]", url:"" };

export function BotOwnToolsSettings({bot,invoke}: BotBinding) {
  const t = useLanguage();
  const [config,setConfig] = useState<ToolConfig | null>(null);
  const [draft,setDraft] = useState<typeof blank | null>(null);
  const [previous,setPrevious] = useState<string | undefined>(undefined);
  const [pending,setPending] = useState(false);
  const [grants,setGrants]=useState<ToolBinding[]>([]);
  const service=useBotService(invoke,bot.id);
  const refreshGrants=()=>service("status").then(data=>setGrants(data.tools));
  const [error,setError] = useState("");
  const [reload,setReload] = useState(0);
  useEffect(()=>{
    let live = true;
    setPending(true); setError(""); setConfig(null); setDraft(null);
    service("status").then(data=>{if(live)setGrants(data.tools);}).catch((err: unknown)=>{if(live)setError(errorText(err));});
    invoke("botOwnTools",{id:bot.id}).then(data=>{if (live) setConfig(data);})
      .catch((err: unknown)=>{if (live) setError(errorText(err));}).finally(()=>{if (live) setPending(false);});
    return ()=>{live=false;};
  },[bot.id,invoke,reload,service]);

  function edit(row?: ToolRow) {
    setError(""); setPrevious(row?.name);
    setDraft(row ? {...blank,...row,transport:row.url ? "http" : "stdio",args:JSON.stringify(row.args || [],null,2)} : {...blank});
  }
  async function save(action: Omit<CommandArgs<"botSetOwnTool">, "revision" | "id">) {
    if (pending || !config) return;
    setPending(true); setError("");
    try {
      const data = await invoke("botSetOwnTool",{id:bot.id,revision:config.revision,...action});
      setConfig(data); setDraft(null);
    } catch (err) { setError(errorText(err)); }
    finally { setPending(false); }
  }
  function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!draft) return;
    const invalid = t("参数需要使用 JSON 字符串数组。","Enter arguments as a JSON array of strings.");
    try {
      const args: unknown = draft.transport === "http" ? [] : JSON.parse(draft.args || "[]");
      if (!Array.isArray(args) || !args.every((arg: unknown): arg is string => typeof arg === "string")) {
        setError(invalid);
        return;
      }
      const tool = draft.transport==="http" ? {name:draft.name,url:draft.url} :
        {name:draft.name,command:draft.command,args};
      void save({previous,tool});
    } catch {setError(invalid);}
  }
  function input(key: keyof typeof blank) {
    return {value:draft?.[key],onChange:(event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>)=>{
      if (draft) setDraft({...draft,[key]:event.target.value});
    },disabled:pending};
  }
  return <section className="bot-settings-group">
    <h2>{t("此 Bot 的 MCP 服务器","MCP servers for this bot")}</h2>
    <div className="bot-inset">
      <SharedToolSetup key={bot.id} {...{bot,invoke}} onInstalled={()=>setReload(n=>n+1)}/>
      {(config?.servers || []).map(row=><div key={row.name} className="bot-option">
        <div className="bot-option-content"><strong className="bot-option-label">{row.name}</strong>
          <span className="bot-option-value">{row.url ? "HTTP" : "stdio"}</span>
          <Button disabled={pending || !config?.active} onClick={()=>edit(row)}>{t("编辑","Edit")}</Button>
          <Button disabled={pending || !config?.active} onClick={()=>save({previous:row.name})}>{t("移除","Remove")}</Button>
        </div>
        <code className="bot-settings-note bot-mcp-command">{row.url || [row.command,...(row.args || []).map(arg=>JSON.stringify(arg))].join(" ")}</code>
        {row.url && config?.active && <BotToolSignIn {...{bot,invoke,row}} connected={grants.find(g=>g.name===row.name && g.url===row.url)?.state} onChange={refreshGrants}/>}
      </div>)}
      {config && !config?.active && <div className="bot-option">
        <p className="bot-settings-note">{t("工具文件已在设置外更改。核对以上命令和地址后，可以在下一次对话中启用。","The tool file changed outside Settings. Review the commands and addresses before enabling them for the next chat turn.")}</p>
        <Button disabled={pending} onClick={()=>save({activate:true})}>{t("采用此配置","Use this configuration")}</Button>
      </div>}
      {draft ? <form className="bot-mcp-editor" onSubmit={submit}>
        <Field label={t("名称","Name")}><input required pattern="[A-Za-z0-9_\-]+" maxLength={64} {...input("name")} /></Field>
        <Field label={t("连接方式","Transport")}><Select {...input("transport")}><option value="stdio">stdio</option><option value="http">HTTP</option></Select></Field>
        {draft.transport==="http" ? <Field label={t("HTTP MCP 地址","HTTP MCP URL")}><input type="url" required {...input("url")} /></Field> : <>
          <Field label={t("命令","Command")}><input required {...input("command")} /></Field>
          <Field label={t("参数 · JSON 数组","Arguments · JSON array")}><textarea {...input("args")} spellCheck={false} /></Field>
        </>}
        <div className="form-actions"><Button disabled={pending} onClick={()=>setDraft(null)}>{t("取消","Cancel")}</Button>
          <Button type="submit" variant="primary" busy={pending}>{t("保存","Save")}</Button></div>
      </form> : <div className="form-actions">
        <Button disabled={pending} onClick={()=>setReload(n=>n+1)}>{t("刷新","Refresh")}</Button>
        <Button disabled={pending || !config?.active} onClick={()=>edit()}>{t("添加 MCP 服务器","Add MCP server")}</Button>
      </div>}
      <Notice>{error}</Notice>
    </div>
  </section>;
}
