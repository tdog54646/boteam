import { useEffect, useState } from "react";
import type { PluginConnection, PluginInstall, PluginCapability, PluginGrant, PluginManifest, PluginScope } from "../../shared/contracts/plugins.mts";
import type { PluginReplies } from "../../shared/plugin-commands.mts";
import type { Chat, Invoke, OpenBotHome, RendererState, SelectPage, Translate } from "../model.ts";
import { useLanguage } from "../preferences.tsx";
import { Button, Field, Select, accountLabel, errorText } from "../ui.tsx";
import { pluginText, type Language } from "./catalog.ts";

export function capabilityName(id:PluginCapability, t:Translate) {
  switch (id) {
    case "draft.insert": return t("确认后插入草稿","Insert text after review");
    case "items.readCounts": return t("查看会话事项数量","Read chat item counts");
    case "panel.open": return t("打开独立插件面板","Open an isolated panel");
    case "file.open": return t("读取你选择的文件","Read a file you select");
    case "file.save": return t("保存到你选择的位置","Save a file you choose");
    case "storage.local": return t("保存插件数据","Store plugin data");
    case "worker.run": return t("执行本机代码","Run native code");
    case "events.task": return t("查看任务完成状态","Observe task outcomes");
    case "tool.use": return t("提供单次任务工具","Offer a per-task tool");
    case "service.check": return t("检查关联工具配置","Check linked tool configuration");
  }
}

function scopeName(chat:Chat | undefined, t:Translate) {
  if (!chat) return t("新建私聊草稿","New direct drafts");
  if (chat.homeBotId) return t("主聊天","Main chat");
  return (chat.kind==="group" ? t("群聊","Group") : t("私聊","Direct chat")) + " · " + chat.name;
}

interface PermissionProps {
  install: PluginInstall;
  manifest:PluginManifest;
  grants:PluginGrant[];
  language:Language;
  state:RendererState;
  invoke:Invoke;
  initialBot:string;
  openBotHome:OpenBotHome;
  select:SelectPage;
  busy:boolean;
  disabled:boolean;
  switching:boolean;
  needsTrust:boolean;
  onAllow:(grant?:PluginGrant)=>void;
  onRevoke:(scope:PluginScope)=>void;
}

function ServiceLinks({manifest,language,scope,invoke,openBotHome,links,onChange}: Pick<PermissionProps,"manifest"|"language"|"invoke"|"openBotHome"> & {
  scope:PluginScope; links:PluginGrant["bindings"]; onChange:(links:PluginGrant["bindings"])=>void;
}) {
  const t = useLanguage();
  const [services,setServices] = useState<PluginReplies["pluginServices"]>();
  const [error,setError] = useState("");
  const [reload,setReload] = useState(0);
  useEffect(() => {
    let active = true;
    setError("");
    setServices(undefined);
    invoke("pluginServices",{botId:scope.botId}).then(value => {
      if (active) setServices(value);
    }).catch(reason => { if (active) setError(errorText(reason)); });
    return () => { active=false; };
  },[invoke,scope.botId,reload]);
  return <section className="plugin-links">
    <p className="plugin-note">{t("仅读取已批准工具的本机配置状态。关联不会连接服务、导入密钥或改变 Bot 的工具权限。",
      "Only checks approved tools on this device. Linking does not connect to a server, import credentials or change Bot permissions.")}</p>
    {manifest.contributes.serviceRefs.map(ref => {
      const link = links.find(item=>item.ref===ref.id);
      const changed = link && services && (link.revision!==services.revision || !services.names.includes(link.name));
      return <Field key={ref.id} label={pluginText(ref.title,language)} hint={changed && t("配置已变化，请重新关联。","Configuration changed. Link the tool again.")}>
        <Select disabled={!services?.names.length && !link} value={changed ? ":stale" : link?.name ?? ""} onChange={event=>{
          const next = links.filter(item=>item.ref!==ref.id);
          if (services && event.target.value) next.push({ref:ref.id,name:event.target.value,revision:services.revision});
          onChange(next);
        }}>
          {changed && <option value=":stale" disabled>{t("配置已更改","Configuration changed")}</option>}
          <option value="">{t("暂不关联","No link")}</option>
          {services?.names.map(name=><option key={name} value={name}>{name}</option>)}
        </Select>
      </Field>;
    })}
    {error && <p className="plugin-note" role="alert">{error}</p>}
    <div className="plugin-inline">
      <Button onClick={()=>openBotHome(scope.botId,"settings","tools")}>{t("打开 Bot 工具设置","Open Bot tools")}</Button>
      <Button onClick={()=>setReload(n=>n+1)}>{t("重新检查","Check again")}</Button>
    </div>
  </section>;
}

function RemoteService({invoke,install,language,scope,busy,disabled,state}: Pick<PermissionProps,"invoke"|"install"|"language"|"busy"|"disabled"|"state"> & {scope:PluginScope}) {
  const t=useLanguage();
  const {id,revision}=install;
  const {chatId,botId}=scope;
  const [url,setUrl]=useState("");
  const [token,setToken]=useState("");
  const [service,setService]=useState<PluginConnection|null>();
  const [changing,setChanging]=useState(false);
  const [error,setError]=useState("");
  const [reload,setReload]=useState(0);
  useEffect(()=>{
    let live=true;
    invoke("pluginServiceAccess",{id,revision,scope:{chatId,botId},language,operation:"status"})
      .then(value=>{if(live)setService(value);})
      .catch(reason=>{if(live)setError(errorText(reason));});
    return ()=>{live=false;};
  },[invoke,id,revision,chatId,botId,language,reload,state.pluginRevision]);
  async function change(operation:"connect"|"disconnect"){
    setError("");
    setChanging(true);
    try{
      const target={id,revision,scope,language};
      if (operation==="connect") {
        const next=await invoke("pluginServiceAccess",{...target,operation,url:url.trim(),token,expected:service?.revision??null});
        if(next){setUrl("");setService(next);}
      } else if(service) await invoke("pluginServiceAccess",{...target,operation,expected:service.revision});
    }catch(reason){setError(errorText(reason));}
    finally{setChanging(false);setToken("");setReload(n=>n+1);}
  }
  const locked=busy||disabled||changing||service===undefined;
  return <section className="plugin-service">
    <h4>{t("仅供插件使用 · HTTPS MCP","Plugin-only HTTPS MCP")}</h4>
    {service && <div className="plugin-inline"><code>{service.destination}</code>
      <Button disabled={locked} onClick={()=>change("disconnect")}>{t("断开","Disconnect")}</Button></div>}
    <p className="plugin-note">{t("只为此 Bot 和会话登记。仅接收 query 字符串，需逐次批准。撤销授权、更新或卸载时删除关联和密钥。",
      "Only for this Bot and chat. Each query requires approval. Revoking, updating or uninstalling removes the link and credential.")}</p>
    <Field label={t("服务地址","Service URL")}><input type="url" autoComplete="off" value={url}
      placeholder="https://docs.example.org/mcp" onChange={e=>setUrl(e.target.value)} disabled={locked}/></Field>
    <Field label={t("Bearer 令牌（可选，仅保存在本机）","Bearer token (optional, device only)")}>
      <input type="password" autoComplete="new-password" value={token} onChange={e=>setToken(e.target.value)} disabled={locked}/></Field>
    <div className="plugin-inline end">
      <Button disabled={locked||!url.trim()} busy={changing} onClick={()=>change("connect")}>
        {service?t("检查并替换","Inspect & replace"):t("检查并关联","Inspect & link")}
      </Button>
    </div>
    {error && <p role="alert">{error}</p>}
  </section>;
}

function ScopeForm({scope,grant,privateChat,...props}: PermissionProps & {scope:PluginScope; grant?:PluginGrant; privateChat:boolean}) {
  const {manifest,language,busy,disabled,switching,onAllow} = props;
  const t = useLanguage();
  const [allowed,setAllowed] = useState<PluginCapability[]>(()=>grant?.capabilities ?? manifest.capabilities.filter(c=>c.required).map(c=>c.id));
  const [links,setLinks] = useState<PluginGrant["bindings"]>(()=>grant?.bindings ?? []);
  const incompatible = !privateChat && manifest.capabilities.some(cap=>cap.id!=="draft.insert" && cap.required);
  const button = switching ? t("切换版本并启用","Switch version and enable") : grant ? t("更新授权","Update permissions") : t("启用插件","Enable plugin");
  return <>
    <div className="plugin-grant-list">
      {manifest.capabilities.map(cap=>{
        const unavailable = !privateChat && cap.id!=="draft.insert";
        return <label key={cap.id}>
          <input type="checkbox" checked={!unavailable && allowed.includes(cap.id)} disabled={cap.required || unavailable}
            onChange={event=>{
              if (!event.target.checked && cap.id==="service.check") setLinks([]);
              setAllowed(event.target.checked ? [...allowed,cap.id] : allowed.filter(id=>id!==cap.id));
            }}/>
          <span><strong>{capabilityName(cap.id,t)}</strong> · {cap.required ? t("必需","Required") : t("可选","Optional")}
            <small>{unavailable ? t("仅限主人私聊。","Private chats only.") : pluginText(cap.reason,language)}</small></span>
        </label>;
      })}
    </div>
    {grant && privateChat && manifest.runtime?.tool?.backend==="https" && <RemoteService {...props} scope={scope}/>}
    {allowed.includes("service.check") && privateChat && <ServiceLinks {...props} scope={scope} links={links} onChange={setLinks}/>}
    <div className="plugin-inline end">
      {grant && <Button disabled={busy} onClick={()=>props.onRevoke(scope)}>{t("撤销此授权","Revoke access")}</Button>}
      <Button variant="primary" disabled={busy || disabled || props.needsTrust || incompatible || !allowed.length}
        onClick={()=>onAllow({scope,capabilities:allowed,bindings:links})}>{button}</Button>
    </div>
  </>;
}

export function PluginPermissions(props:PermissionProps) {
  const {manifest,grants,initialBot,state,select,invoke,onAllow,switching,busy,disabled} = props;
  const t = useLanguage();
  const bots = state.bots.filter(bot=>!bot.archived);
  const [botId,setBotId] = useState(()=>initialBot || grants[0]?.scope.botId || bots.find(b=>!b.paused)?.id || "");
  const bot = bots.find(b=>b.id===botId);
  const chats = state.chats.filter(c=>!c.archived && !c.channelBotId && c.members.includes(botId)
    && ((!manifest.runtime && c.kind==="group") || c.homeBotId===botId || c.sideBotId===botId));
  const [selected,setSelected] = useState<string | null | undefined>();
  const [creating,setCreating] = useState(false);
  const [homeError,setHomeError] = useState("");
  async function createHome() {
    setCreating(true);
    setHomeError("");
    try { setSelected(await invoke("botHome",{id:botId})); }
    catch (error) { setHomeError(errorText(error)); }
    finally { setCreating(false); }
  }
  const existing = grants.find(g=>g.scope.botId===botId)?.scope;
  const chatId = selected!==undefined ? selected : existing ? existing.chatId : bot?.homeChatId ?? undefined;
  const chat = chats.find(c=>c.id===chatId);
  const grant = grants.find(g=>g.scope.botId===botId && g.scope.chatId===chatId);
  if (manifest.execution==="data") return <section className="plugin-block">
    <p>{t("静态模板仅在插件详情中展示，启用后可以复制。无需绑定 Bot。","Static templates can be copied from this page after activation. No Bot is required.")}</p>
    <Button variant="primary" disabled={busy || disabled} onClick={()=>onAllow()}>
      {switching ? t("切换版本并启用","Switch version and enable") : t("启用插件","Enable plugin")}</Button>
  </section>;
  if (manifest.runtime?.scope==="workspace") return <section className="plugin-block">
    <p>{t("启用后即可从插件目录打开，不需要 Bot 或模型账号。","Open from Plugins after enabling. No Bot or model account required.")}</p>
    <div className="plugin-grant-list">{manifest.capabilities.map(cap=>
      <label key={cap.id}><input type="checkbox" disabled checked/><span>{capabilityName(cap.id,t)}
        <small>{pluginText(cap.reason,props.language)}</small></span></label>)}</div>
    <Button variant="primary" disabled={busy || disabled || props.needsTrust} onClick={()=>onAllow()}>
      {switching?t("切换版本并启用","Switch version and enable"):t("启用插件","Enable plugin")}</Button>
  </section>;
  if (!bots.length) return <div className="plugin-block">
    <p>{t("插件已保存在本机。创建 Bot 后即可为会话授权。","Saved locally. Create a Bot to grant access to a chat.")}</p>
    <Button onClick={()=>select("bots")}>{t("Bot 管理","Manage bots")}</Button>
  </div>;
  return <section className="plugin-block">
    {grants.length>0 && <div className="plugin-scopes">
      {grants.map(({scope})=>{
        const actor = bots.find(item=>item.id===scope.botId);
        const target = state.chats.find(item=>item.id===scope.chatId);
        return <button key={JSON.stringify(scope)} type="button" disabled={creating}
          aria-pressed={scope.botId===botId && scope.chatId===chatId}
          onClick={()=>{setBotId(scope.botId);setSelected(scope.chatId);}}>
          {actor?.name} · {scopeName(target,t)}
        </button>;
      })}
    </div>}
    <div className="plugin-choice">
      <Field label="Bot">
        <Select value={botId} disabled={creating} onChange={event=>{setBotId(event.target.value); setSelected(undefined); setHomeError("");}}>
          {!bot && <option value="">{t("选择 Bot","Choose a Bot")}</option>}
          {bots.map(item=><option key={item.id} value={item.id} disabled={item.paused}>
            {item.name} · {accountLabel(state.accounts.find(a=>a.id===item.accountId))}{item.paused && t("（已暂停）"," (paused)")}
          </option>)}
        </Select>
      </Field>
      <Field label={t("会话范围","Chat scope")}>
        <Select value={chatId===undefined ? "choose" : chatId ?? ""} disabled={!bot || creating} onChange={event=>setSelected(event.target.value || null)}>
          {chatId===undefined && <option value="choose" disabled>{t("选择会话","Choose a chat")}</option>}
          {chatId && !chat && <option value={chatId} disabled>{t("会话不可用","Unavailable chat")}</option>}
          {chats.map(c=><option key={c.id} value={c.id}>{scopeName(c,t)}</option>)}
          {!manifest.runtime && <option value="">{scopeName(undefined,t)}</option>}
        </Select>
      </Field>
    </div>
    {bot && !bot.paused && !chats.some(item=>item.id===bot.homeChatId) &&
      <Button onClick={createHome} busy={creating} disabled={busy || disabled}>
        {bot.homeChatId ? t("恢复主聊天","Restore main chat") : t("创建主聊天","Create main chat")}
      </Button>}
    {homeError && <p role="alert">{homeError}</p>}
    {bot && !bot.paused && chatId!==undefined && (chat || chatId===null) ?
      <ScopeForm key={JSON.stringify([botId,bot.accountId,chatId,grant])} {...props}
        scope={{botId,chatId}} grant={grant} privateChat={chat?.kind==="direct"}/> :
      <p className="plugin-note">{t("请选择可用的 Bot 和会话。","Choose an available Bot and chat.")}</p>}
    {grant && chat && <Button onClick={()=>select(chat.id)} disabled={disabled || busy}>{t("前往会话","Go to chat")}</Button>}
    {grant && manifest.runtime && <p className="plugin-note">{t("在所选会话的「+ → 工作台插件」打开应用。","Open from + → Workbench plugins in this chat.")}</p>}
    {grant && !manifest.runtime && <p className="plugin-note">{t("在所选会话的「+」菜单里打开「工作台插件」。插入草稿后仍需手动发送。",
      "In this chat, choose + → Workbench plugins. Drafts are never sent automatically.")}</p>}
  </section>;
}
