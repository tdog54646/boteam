import type { BotBinding, Invoke, OpenChat, PickId, RendererState, RunCommand } from "./model.ts";
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ArrowLeft, ChevronRight, Plus } from "lucide-react";
import { channelPlatforms, platformType } from "../shared/channel-catalog.mts";
import {
  connectorApps, curatedComposioApps, matchMcpApp, mcpAppTag, type McpConnector,
} from "../shared/bot-connector-catalog.mts";
import { BotAppsCatalog } from "./BotAppsCatalog";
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
import {
  readServiceAccounts, useBotService, type ConnectorItem, type ServiceInventory, type ToolConfig,
  type ToolRow,
} from "./botServices";
import "./bot-connectors.css";

import type { ServiceReplies, ToolState } from "../desktop/bot-service-types.mts";
import type { ComposioState } from "../desktop/bot-composio-events.mts";
interface Inventory {
  webhooks?: ServiceReplies["webhooks"]["list"];
  native?: ServiceReplies["nativeStatus"];
  google?: ServiceReplies["googleStatus"];
  slack?: ServiceReplies["slackManaged"]["status"];
  composio?: ServiceInventory;
  tools?: ToolConfig;
  events?: ComposioState;
  loaded?: boolean;
  error?: string;
}
interface ConnectorsProps extends BotBinding {
  snapshot: RendererState;
  onConfigureChannel: PickId;
  onOpenChat: OpenChat;
  act: RunCommand<"channelSetBot">;
  busy: boolean;
}
interface ToolSetupProps extends BotBinding {
  tool: ToolRow;
  config?: ToolConfig;
  grant?: ToolState;
  preset: McpConnector | null;
  refresh: () => void;
  onDone: () => void;
}

const serviceNames = Object.fromEntries([...connectorApps.map(a=>[a.key,a.name] as const), ...curatedComposioApps.map(a=>[a.slug,a.name] as const),
  ["gmail","Gmail"], ["googledrive","Google Drive"], ["googlecalendar","Google Calendar"]]);

function useInventory(botId: string, invoke: Invoke) {
  const [data,setData] = useState<Inventory>({});
  const [revision,setRevision] = useState(0);
  const refresh = useCallback(() => setRevision(n => n+1),[]);
  const action = useBotService(invoke, botId);
  const webhooks = useBotService(invoke, botId, "webhooks");
  const slack = useBotService(invoke, botId, "slackManaged");
  useEffect(() => {
    let valid = true;
    const fetchers = {
      webhooks:() => webhooks("list"),
      native:() => action("nativeStatus"),
      google:() => action("googleStatus"),
      slack:() => slack("status"),
      tools:() => invoke("botOwnTools",{id:botId}),
      composio:async () => {
        const result = await readServiceAccounts(action, () => valid, status =>
          setData(previous=>({...previous,composio:{...status,accounts:status.hasSession ? previous.composio?.accounts : []}})));
        return result && { ...result.status, accounts: result.accounts };
      },
      events:async () => {
        const events = await invoke("botComposioEvents",{id:botId,action:"state"});
        return "rules" in events ? events : undefined;
      },
    };
    const errors: string[] = [];
    void Promise.all(Object.entries(fetchers).map(async ([key,read]) => {
      try {
        const value = await read();
        if (valid) setData(previous => ({...previous,[key]:value}));
      } catch(e) {errors.push(errorText(e));}
    })).then(() => {
      if (valid) setData(previous => ({...previous,loaded:true,error:[...new Set(errors)].join(" · ")}));
    });
    return () => {valid = false;};
  },[action,botId,invoke,revision,slack,webhooks]);
  useEffect(() => {
    if (!data.composio?.pending) return;
    const timer=setTimeout(refresh,4000);
    return ()=>clearTimeout(timer);
  },[data.composio,refresh]);
  useEffect(()=>{
    window.addEventListener("focus",refresh);
    return ()=>window.removeEventListener("focus",refresh);
  },[refresh]);
  return [data,refresh] as const;
}

function ConnectorRow({item,onOpen}: { item: ConnectorItem; onOpen: (item: ConnectorItem) => void }) {
  return <button type="button" className="connector-row" onClick={() => onOpen(item)}>
    <ConnectorBrand brand={item.brand}/><span className="connector-copy"><strong>{item.name}</strong>
      {item.detail && <small>{item.detail}</small>}</span><ChevronRight size={15}/>
  </button>;
}

function ToolSetup({bot,invoke,tool,config,grant,preset,refresh,onDone}: ToolSetupProps) {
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

export function BotConnectors({bot,invoke,snapshot,onConfigureChannel,onOpenChat,act,busy}: ConnectorsProps) {
  const t = useLanguage();
  const [inventory,refresh] = useInventory(bot.id,invoke);
  const [page,setPage] = useState<ConnectorItem | null>(null), [catalog,setCatalog] = useState(false), [step,setStep] = useState<ConnectorItem | null>(null);
  const backButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {if(page) backButton.current?.focus();},[page]);
  const configured = (snapshot.channels || []).filter(c => c.configured);
  const platforms = channelPlatforms(snapshot.channels);
  const entries: ConnectorItem[] = [];
  const apps = connectorApps.map(a=>({...a,detail:t(...a.description)}));
  for (const key of ["github","linear"] as const) for (const account of inventory.native?.[key] || []) {
    entries.push({key:key+":"+account.id,catalogKey:key,brand:key,route:key,accountId:account.id,name:serviceNames[key] ?? key,detail:account.label});
  }
  const managed = (inventory.slack?.teams || []).filter(team => team.state === "installed");
  for (const team of managed) entries.push({key:"managed:"+team.teamId,catalogKey:"slack",route:"slack",name:"Slack",
    detail:team.teamName || team.teamId,brand:"slack",teamId:team.teamId});
  for (const c of configured.filter(c => c.botId === bot.id)) {
    if (platformType(c.id) === "slack" && managed.some(team => team.teamId === c.slack?.teamId)) continue;
    const p = platforms.find(p => p.id === c.id);
    if (p) entries.push({key:"channel:"+c.id,catalogKey:platformType(c.id) === "slack" ? "slack" : c.id,brand:platformType(c.id),route:"channel",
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
    const added: ConnectorItem={key,catalogKey:preset?.key || key,brand:preset?.brand || "custom",route:"tool",name:preset?.name || tool.name,
      detail:tool.url,tool,preset,tag:preset && mcpAppTag(preset,tool.url)};
    entries.push(added);
  }
  const channels: ConnectorItem[] = platforms.filter(p => platformType(p.id)!=="slack").map(p => ({
    key:p.id,brand:p.id,route:"channel",channel:p.id,name:p.name,detail:t(p.description[0],p.description[1]),
  }));
  const custom: ConnectorItem[] = [
    {key:"custom",route:"custom",brand:"custom",name:t("通过 URL 添加","Add by URL"),detail:t("任何 MCP 服务器","Any MCP server")},
    {key:"webhooks",route:"webhooks",brand:"events",name:t("Webhook","Webhooks"),detail:t("来自任何工具或脚本的事件","Events from any tool or script")},
  ];
  const events: ConnectorItem = {key:"events",route:"events",brand:"events",name:t("Composio 项目事件","Composio project events"),detail:t("使用项目事件启动 Bot 工作","Start bot work from project events")};
  function close() {setStep(null);setCatalog(false);setPage(null);refresh();}
  function choose(item: ConnectorItem | null) {
    if (item?.route === "channel" && !configured.some(c=>c.id===item.channel)) {close();onConfigureChannel(item.channel);return;}
    setStep(item?.route==="google" ? {...item,adding:true} : item);
  }
  function backFromPage() {setPage(null);refresh();}
  function configureSlack() {
    close();
    onConfigureChannel("slack:"+crypto.randomUUID());
  }
  function content(item: ConnectorItem) {
    switch (item.route) {
      case "github":
      case "linear": return <BotNativeConnector {...{bot,invoke}} provider={item.route} accountId={item.accountId} onChange={refresh}/>;
      case "slack": return <><BotManagedSlack {...{bot,invoke}} onSocketSetup={configureSlack} teamId={item.teamId} onChange={refresh}/>
        <details className="connector-manual"><summary>{t("使用自有 Slack 应用","Use your own Slack app")}</summary>
          {configured.filter(c => platformType(c.id) === "slack" && !c.fields?.managed).map(c => <button type="button" className="connector-link" key={c.id}
            onClick={() => {setCatalog(false);setStep(null);setPage({key:"channel:"+c.id,name:"Slack",brand:"slack",route:"channel",channel:c.id});}}>
            {c.slack?.teamName || c.account || c.id}</button>)}
          <Button onClick={configureSlack}>{t("配置 Bot Token 和 App Token","Configure Bot Token and App Token")}</Button></details></>;
      case "google": return <BotGoogleSettings {...{bot,invoke}} onChange={refresh}/>;
      case "service-settings":
      case "service": return <BotServiceConnections {...{bot,invoke}} initialApp={item.slug} accountId={item.accountId} onRemoved={backFromPage} onChange={refresh}
        onOpenGoogle={() => {const google=apps.find(a=>a.key==="google");if(google){if(catalog)setStep(google);else setPage(google);}}}/>;
      case "webhooks": return <BotConnectorWebhooks {...{bot,invoke}} setup={catalog} onChat={onOpenChat} onClose={close} onChange={refresh}/>;
      case "events": return <>{!inventory.composio?.hasKey && <Button onClick={() => {
        setCatalog(true);setStep({key:"composio-key",route:"composio-key",name:"Composio",brand:"composio",returnTo:events});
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
    return null;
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
    {catalog && createPortal(<BotAppsCatalog {...{bot,invoke,apps,custom,events,channels,entries,step}} composio={inventory.composio} onChoose={choose} onClose={close}
      renderStep={({step,back,browse})=>{
        if (step.route==="mcp" || step.route==="custom") return <BotConnectorTool key={step.key} {...{bot,invoke}} item={step} onBack={back} onClose={close} onChange={refresh}/>;
        if (step.route==="google" && step.adding) return <BotGoogleSettings key={step.key} {...{bot,invoke}} onBack={back} onClose={close} onChange={refresh}/>;
        if (step.route==="linear") return <BotNativeConnector key={step.key} {...{bot,invoke}} provider="linear" onBack={back} onClose={close} onChange={refresh}/>;
        if (step.route==="service" || step.route==="composio-key") return <BotComposioConnect key={step.key} {...{bot,invoke}} item={step} onBack={back} onBrowse={step.returnTo ? ()=>setStep(step.returnTo ?? null) : browse} onClose={close} onChange={refresh}/>;
        return <Modal key={step.key} title={step.name} className="connector-step" onClose={close}>
          <button className="connector-back" onClick={back}><ArrowLeft size={14}/>{t("返回","Back")}</button>
          <div className="connector-step-brand"><ConnectorBrand brand={step.brand}/></div>
          <div className="connector-setup bot-settings">{content(step)}</div>
        </Modal>;
      }}/>,document.body)}
  </div>;
}
