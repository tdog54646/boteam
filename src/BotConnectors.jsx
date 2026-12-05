import React, { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ArrowLeft, ChevronRight, Link2, Plus, Search, Settings } from "lucide-react";
import { channelPlatforms, platformType } from "../desktop/channels/catalog.mjs";
import { connectorApps, curatedComposioApps, connectorCategories as categoryLabels, matchMcpApp, mcpAppTag } from "../shared/bot-connector-catalog.mjs";
import { BotConnectorTool } from "./BotConnectorTool";
import { BotComposioConnect } from "./BotComposioConnect";
import { BotConnectorWebhooks } from "./BotConnectorWebhooks";
import { BotNativeConnector } from "./BotNativeConnector";
import { BotGoogleSettings } from "./BotGoogleSettings";
import { BotManagedSlack } from "./BotManagedSlack";
import { BotServiceConnections, BotToolSignIn } from "./BotServiceConnections";
import { BotComposioEvents } from "./BotComposioEvents";
import { channelBotRestriction, statusLabel } from "./ChannelPlatform";
import { ConnectorBrand } from "./ConnectorBrand";
import { Button, Modal, Notice, errorText } from "./ui";
import { useLanguage } from "./preferences";
import "./bot-connectors.css";

const serviceNames = Object.fromEntries([...connectorApps.map(a=>[a.key,a.name]), ...curatedComposioApps.map(a=>[a.slug,a.name]),
  ["gmail","Gmail"], ["googledrive","Google Drive"], ["googlecalendar","Google Calendar"]]);

function useInventory(botId, invoke) {
  const [data,setData] = useState({});
  const [revision,setRevision] = useState(0);
  const refresh = useCallback(() => setRevision(n => n+1),[]);
  useEffect(() => {
    let valid = true;
    const action = (action,extra) => invoke("botServices",{id:botId,action,...extra});
    const fetchers = {
      webhooks:() => action("webhooks",{operation:"list"}),
      native:() => action("nativeStatus"),
      google:() => action("googleStatus"),
      slack:() => action("slackManaged",{operation:"status"}),
      tools:() => invoke("botOwnTools",{id:botId}),
      composio:async () => {
        const status = await action("status");
        if (valid) setData(previous=>({...previous,composio:{...status,accounts:status.hasSession ? previous.composio?.accounts : []}}));
        const accounts = status.hasKey && status.hasSession ? await action("accounts") : [];
        return {...(status.pending ? await action("status") : status), accounts};
      },
      events:() => invoke("botComposioEvents",{id:botId,action:"state"}),
    };
    const errors = [];
    void Promise.all(Object.entries(fetchers).map(async ([key,read]) => {
      try {
        const value = await read();
        if (valid) setData(previous => ({...previous,[key]:value}));
      } catch(e) {errors.push(errorText(e));}
    })).then(() => {
      if (valid) setData(previous => ({...previous,loaded:true,error:[...new Set(errors)].join(" · ")}));
    });
    return () => {valid = false;};
  },[botId,invoke,revision]);
  useEffect(() => {
    if (!data.composio?.pending) return;
    const timer=setTimeout(refresh,4000);
    return ()=>clearTimeout(timer);
  },[data.composio,refresh]);
  useEffect(()=>{
    window.addEventListener("focus",refresh);
    return ()=>window.removeEventListener("focus",refresh);
  },[refresh]);
  return [data,refresh];
}

function ConnectorRow({item,onOpen}) {
  return <button type="button" className="connector-row" onClick={() => onOpen(item)}>
    <ConnectorBrand brand={item.brand}/><span className="connector-copy"><strong>{item.name}</strong>
      {item.detail && <small>{item.detail}</small>}</span><ChevronRight size={15}/>
  </button>;
}

function AppCatalog({bot,apps,entries,onChoose,onOpenEntry,onClose,onCustom,manage}) {
  const t = useLanguage();
  const [query,setQuery] = useState(""), [view,setView] = useState("all");
  const q = query.trim().toLocaleLowerCase();
  const owned = entry => entries.some(item => item.catalogKey === entry.key);
  const matches = item => [item.name,item.detail,item.brand].some(term => term?.toLocaleLowerCase().includes(q));
  const filtered = view === "mine" ? entries.filter(matches) :
    apps.filter(item => (view === "all" || view === item.category) && matches(item));
  return <Modal title={t(`向 ${bot.name} 添加应用`,`Add apps to ${bot.name}`)} wide className="connector-catalog" onClose={onClose}>
    <div className="connector-catalog-tools">
      <div className="connector-search-line"><label className="connector-search"><Search size={16}/>
        <input data-autofocus type="search" aria-label={t("搜索应用","Search apps")} placeholder={t("搜索应用","Search apps")}
          value={query} onChange={e => setQuery(e.target.value)}/></label>
        <Button icon={Link2} onClick={onCustom}>{t("通过 URL 添加","Add by URL")}</Button></div>
      <div className="connector-filters" aria-label={t("筛选应用","Filter apps")}>
        {Object.entries(categoryLabels).map(([key,label]) => <button key={key} aria-pressed={key === view}
          onClick={() => setView(key)}>{t(...label)}</button>)}
        {!!entries.length && <button aria-pressed={view === "mine"} onClick={() => setView("mine")}>{t("已添加","Added")} {entries.length}</button>}
      </div>
    </div>
    <div className="connector-catalog-body">
      {view === "mine" && filtered.length > 0 && <section><h3>{t("已添加","Added")} <span>{filtered.length}</span></h3>
        <ul>{filtered.map(item => <li key={item.key}><ConnectorRow item={item} onOpen={onOpenEntry}/></li>)}</ul></section>}
      {view !== "mine" && Object.entries(categoryLabels).map(([key,label]) => {
        const rows = filtered.filter(item => item.category === key);
        if (!rows.length) return null;
        return <section key={key}><h3>{t(...label)} <span>{rows.length}</span></h3>
          <ul>{rows.map(item => <li key={item.key}>
            <ConnectorBrand brand={item.brand}/><div className="connector-copy"><strong>{item.name}</strong><small title={item.detail}>{item.detail}</small></div>
            <button type="button" className="connector-pill" aria-label={t("打开","Open")+" "+item.name}
              onClick={() => onChoose(item)}>{owned(item) ? t("管理","Manage") : t("添加","Add")}</button>
          </li>)}</ul></section>;
      })}
      {!filtered.length && <div className="connector-no-match"><Search size={22}/><p>{t("没有匹配的应用","No matching apps")}</p>
        <Button onClick={() => {setQuery("");setView("all");}}>{t("查看全部应用","See all apps")}</Button></div>}
    </div>
    <div className="connector-catalog-footer"><button type="button" onClick={manage}><Settings size={14}/>{t("管理连接器权限","Manage connector permissions")}</button></div>
  </Modal>;
}

function ToolSetup({bot,invoke,tool,config,grant,preset,refresh,onDone}) {
  const t = useLanguage();
  const [busy,setBusy] = useState(false), [error,setError] = useState("");
  async function remove() {
    if (!config?.active || !window.confirm(t(`从 ${bot.name} 移除 ${tool.name}？`,`Remove ${tool.name} from ${bot.name}?`))) return;
    setBusy(true);setError("");
    try {
      await invoke("botSetOwnTool",{id:bot.id,revision:config.revision,previous:tool.name});
      onDone();
    } catch(e) {setError(errorText(e));} finally {setBusy(false);}
  }
  return <div className="connector-tool-detail"><code>{tool.url}</code>
    {config?.active && <BotToolSignIn {...{bot,invoke}} row={tool} connected={grant || (preset?.signIn === "none" ? "public" : undefined)} onChange={refresh}/>}
    <Button disabled={!config?.active || busy} onClick={remove}>{t("移除应用","Remove app")}</Button><Notice>{error}</Notice></div>;
}

export function BotConnectors({bot,invoke,snapshot,onConfigureChannel,onSettings,onOpenChat,act,busy}) {
  const t = useLanguage();
  const [inventory,refresh] = useInventory(bot.id,invoke);
  const [page,setPage] = useState(null), [catalog,setCatalog] = useState(false), [step,setStep] = useState(null);
  const backButton = useRef(null);
  useEffect(() => {if(page) backButton.current?.focus();},[page]);
  const configured = (snapshot.channels || []).filter(c => c.configured);
  const platforms = channelPlatforms(snapshot.channels);
  const entries = [];
  for (const key of ["github","linear"]) for (const account of inventory.native?.[key] || []) {
    entries.push({key:key+":"+account.id,catalogKey:key,brand:key,route:key,accountId:account.id,name:serviceNames[key],detail:account.label});
  }
  const managed = (inventory.slack?.teams || []).filter(team => team.state === "installed");
  for (const team of managed) entries.push({key:"managed:"+team.teamId,catalogKey:"slack",route:"slack",name:"Slack",
    detail:team.teamName || team.teamId,brand:"slack",teamId:team.teamId});
  for (const c of configured.filter(c => c.botId === bot.id)) {
    if (platformType(c.id) === "slack" && managed.some(team => team.teamId === c.slack?.teamId)) continue;
    const p = platforms.find(p => p.id === c.id);
    if (p) entries.push({key:"channel:"+c.id,catalogKey:platformType(c.id),brand:platformType(c.id),route:"channel",
      name:platformType(c.id) === "slack" ? "Slack" : p.name,channel:c.id,detail:c.account || statusLabel(c.status,t)});
  }
  const selectedGoogle = (inventory.google?.accounts || []).filter(account => account.selected);
  if (selectedGoogle.length) entries.push({key:"google",catalogKey:"google",route:"google",brand:"google",name:"Google",detail:selectedGoogle.map(a => a.email).join(", ")});
  for (const a of inventory.composio?.accounts || []) {
    if (a.status === "pending") continue;
    entries.push({key:"account:"+a.id,catalogKey:"composio:"+a.app,brand:a.app,accountId:a.id,
      name:serviceNames[a.app] || a.app,slug:a.app,detail:a.label || "Composio",tag:t("通过 Composio","via Composio"),route:"service"});
  }
  if (inventory.webhooks?.length) entries.push({key:"webhooks",catalogKey:"webhooks",brand:"events",name:t("Webhook","Webhooks"),route:"webhooks",
    detail:t(`${inventory.webhooks.length} 个 Webhook`,`${inventory.webhooks.length} webhooks`)});
  if (inventory.events?.rules?.length) entries.push({key:"events",catalogKey:"events",brand:"events",name:t("Composio 项目事件","Composio project events"),route:"events"});
  for (const tool of inventory.tools?.servers || []) {
    if (!tool.url) continue;
    const preset=matchMcpApp(tool), key="tool:"+tool.name;
    const added={key,catalogKey:preset?.key || key,brand:preset?.brand || "custom",route:"tool",name:preset?.name || tool.name,
      detail:tool.url,tool,preset,tag:preset && mcpAppTag(preset,tool.url)};
    entries.push(added);
  }
  const apps = connectorApps.map(a=>({...a,detail:t(...a.description)}));
  for (const p of platforms.filter(p => platformType(p.id) !== "slack")) apps.push({key:p.id,brand:p.id,route:"channel",channel:p.id,
    name:p.name,detail:t(...p.description),category:"chat"});
  const custom = {key:"custom",route:"custom",brand:"custom",category:"custom",name:t("通过 URL 添加","Add by URL"),detail:t("使用 HTTP MCP 服务器连接应用","Connect an app using an HTTP MCP server")};
  apps.push({key:"composio",route:"service",brand:"composio",name:"Composio",category:"composio",detail:t("浏览并连接应用账号","Browse apps and connect accounts")},
    {key:"events",route:"events",brand:"events",category:"custom",name:t("Composio 项目事件","Composio project events"),detail:t("使用项目事件启动 Bot 工作","Start bot work from project events")},
    {key:"webhooks",route:"webhooks",brand:"events",category:"custom",name:t("Webhook","Webhooks"),detail:t("来自任何工具或脚本的事件","Events from any tool or script")},custom);
  function close() {setStep(null);setCatalog(false);refresh();}
  function choose(item) {
    const c = configured.find(c => c.id === item.channel);
    if (item.route === "channel" && !c) {close();onConfigureChannel(item.channel);return;}
    if (item.key === "custom") {setStep(item);return;}
    const added = entries.find(e => e.catalogKey === item.key);
    if (added && !["slack","service","github","linear"].includes(added.route)) {close();setPage(added);return;}
    setStep(item);
  }
  function backFromPage() {setPage(null);refresh();}
  function configureSlack() {
    close();
    onConfigureChannel("slack:"+crypto.randomUUID());
  }
  function content(item) {
    switch (item.route) {
      case "github":
      case "linear": return <BotNativeConnector {...{bot,invoke}} provider={item.brand} accountId={item.accountId} onChange={refresh}/>;
      case "slack": return <><BotManagedSlack {...{bot,invoke}} onSocketSetup={configureSlack} teamId={item.teamId} onChange={refresh}/>
        <details className="connector-manual"><summary>{t("使用自有 Slack 应用","Use your own Slack app")}</summary>
          {configured.filter(c => platformType(c.id) === "slack" && !c.fields?.managed).map(c => <button type="button" className="connector-link" key={c.id}
            onClick={() => {setCatalog(false);setStep(null);setPage({name:"Slack",brand:"slack",route:"channel",channel:c.id});}}>
            {c.slack?.teamName || c.account || c.id}</button>)}
          <Button onClick={configureSlack}>{t("配置 Bot Token 和 App Token","Configure Bot Token and App Token")}</Button></details></>;
      case "google": return <BotGoogleSettings {...{bot,invoke}} onChange={refresh}/>;
      case "service-settings":
      case "service": return <BotServiceConnections {...{bot,invoke}} initialApp={item.slug} accountId={item.accountId} onRemoved={backFromPage} onChange={refresh}
        onOpenGoogle={() => {const google=apps.find(a=>a.key==="google");if(catalog)setStep(google);else setPage(google);}}/>;
      case "webhooks": return <BotConnectorWebhooks {...{bot,invoke}} setup={catalog} onChat={onOpenChat} onClose={close} onChange={refresh}/>;
      case "events": return <>{!inventory.composio?.hasKey && <Button onClick={() => {
        const app=apps.find(a=>a.key==="composio");if(catalog)setStep(app);else setPage(app);
      }}>{t("设置 Composio 项目","Set up Composio project")}</Button>}<BotComposioEvents botId={bot.id} invoke={invoke}/></>;
      case "tool": return <ToolSetup {...{bot,invoke,refresh}} tool={item.tool} config={inventory.tools} preset={item.preset} grant={inventory.composio?.tools?.find(g=>g.name===item.tool?.name && g.url===item.tool?.url)?.state}
        onDone={() => {close();setPage(null);}}/>;
      case "channel": {
        const c = configured.find(c => c.id === item.channel);
        if (!c) return <Button onClick={() => {close();onConfigureChannel(item.channel);}}>{t("配置频道","Configure channel")}</Button>;
        const mine = c.botId === bot.id, owner = snapshot.bots.find(b=>b.id === c.botId);
        return <div className="connector-channel-detail"><dl><dt>{t("账号","Account")}</dt><dd>{c.account || item.name}</dd>
          <dt>{t("状态","Status")}</dt><dd>{statusLabel(c.status,t)}</dd>
          {owner && <><dt>{t("已绑定","Assigned to")}</dt><dd>{owner.name}</dd></>}
          {mine && channelBotRestriction(c,bot,t) && <><dt>{t("访问","Access")}</dt><dd>{channelBotRestriction(c,bot,t)}</dd></>}
        </dl>
        <Button onClick={() => {close();onConfigureChannel(c.id);}}>{t("频道设置","Channel settings")}</Button>
        <Button disabled={busy || (!mine && bot.paused)} onClick={async () => {
          if (await act("channelSetBot",{id:c.id,botId:mine ? "" : bot.id,grantConnector:!mine,expectedBotId:c.botId,expectedRevision:c.permissionRevision})) {close();setPage(null);}
        }}>{mine ? t("解除绑定","Unassign") : t(`绑定到 ${bot.name}`,`Assign to ${bot.name}`)}</Button></div>;
      }
    }
  }
  function renderStep() {
    const back = () => setStep(null);
    if (["mcp","custom"].includes(step.route)) return <BotConnectorTool key={step.key} {...{bot,invoke}} item={step} onBack={back} onClose={close} onChange={refresh}/>;
    if (step.route==="google") return <BotGoogleSettings key={step.key} {...{bot,invoke}} onBack={back} onClose={close} onChange={refresh}/>;
    if (step.route==="linear") return <BotNativeConnector key={step.key} {...{bot,invoke}} provider="linear" onBack={back} onClose={close} onChange={refresh}/>;
    if (step.route==="service" && step.slug) return <BotComposioConnect key={step.key} {...{bot,invoke}} item={step} onBack={back} onBrowse={back} onClose={close} onChange={refresh}/>;
    return <Modal key={step.key} title={step.name} className="connector-step" onClose={close}>
      <button className="connector-back" onClick={back}><ArrowLeft size={14}/>{t("返回","Back")}</button>
      <div className="connector-step-brand"><ConnectorBrand brand={step.brand}/></div>
      <div className="connector-setup bot-settings">{content(step)}</div>
    </Modal>;
  }
  const panel = page && (entries.find(e=>e.key===page.key) || page);
  const empty = !entries.length;
  return <div className="bwt-scroll bot-connector-surface" onKeyDown={e => {
    if (e.key === "Escape" && page && !catalog && !e.defaultPrevented) {e.preventDefault();backFromPage();}
  }}>
    {!panel && empty ? <div className="connector-empty" aria-busy={!inventory.loaded}>
      <div className="connector-logo-line">{["slack","google","linear","github"].map(brand=><ConnectorBrand key={brand} brand={brand}/>)}</div>
      <p>{t(`让大家在 Slack、GitHub 和 Linear 中联系 ${bot.name}，并让它在你的 Google 及其他应用中工作`,
        `Let people reach ${bot.name} in Slack, GitHub and Linear, and let it work in your Google and other apps.`)}</p>
      <Button icon={Plus} variant="primary" onClick={() => setCatalog(true)}>{t("添加连接器","Add a connector")}</Button>
    </div> : !panel ? <><div className="connector-list-header"><h3>{t("连接器","Connectors")}</h3>
      <Button icon={Plus} onClick={() => setCatalog(true)}>{t("添加","Add")}</Button></div>
      <div className="connector-list">{entries.map(item => <ConnectorRow key={item.key} item={item} onOpen={setPage}/>)}</div></> : <>
      <button ref={backButton} className="connector-back" onClick={backFromPage}><ArrowLeft size={14}/>{t("连接器","Connectors")}</button>
      <div className="connector-page-title"><ConnectorBrand brand={panel.brand}/><div className="connector-copy"><h3>{panel.name}</h3>{panel.detail && <small>{panel.detail}</small>}</div></div>
      <div className="connector-setup bot-settings" key={panel.key || panel.route}>{content(panel)}</div>
    </>}
    {inventory.error && <Notice>{inventory.error}</Notice>}
    {catalog && createPortal(step ? renderStep() : <AppCatalog {...{bot,apps,entries}} onChoose={choose} onOpenEntry={item => {close();setPage(item);}} onClose={close} onCustom={() => setStep(custom)}
      manage={() => {close();onSettings("connectors");}}/>,document.body)}
  </div>;
}
