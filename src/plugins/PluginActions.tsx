import { useLayoutEffect, useRef, useState } from "react";
import { Blocks, ChartNoAxesColumn, ChevronRight, PenLine, Plug, RefreshCw } from "lucide-react";
import type { PluginButton, PluginCounts, PluginMenu, PluginResult, PluginText } from "../../shared/contracts/plugins.mts";
import type { Invoke, Participant, Session } from "../model.ts";
import { usePreferences } from "../preferences.tsx";
import { Button, IconButton, Modal, Notice, errorText } from "../ui.tsx";
import { PluginStage, type Stage } from "./PluginStage.tsx";
import { pluginText } from "./catalog.ts";
import "./plugin-actions.css";

interface Props {
  entries:PluginMenu[];
  bot:Participant;
  session:Session;
  invoke:Invoke;
  onInsert:(value:string,apply:boolean)=>string;
  onUse:(entry:PluginMenu)=>void;
  openBotPanel?:(view:"items"|"tools")=>void;
  onClose:()=>void;
}
type Selection = {entry:PluginMenu; button:PluginButton; result:PluginResult};

function Counts({counts,showCompleted}: {counts:PluginCounts; showCompleted?:boolean}) {
  const {t} = usePreferences();
  const labels:Record<keyof PluginCounts,string> = {
    planned:t("待开始","Planned"),working:t("进行中","In progress"),waiting:t("等待中","Waiting"),
    needs_you:t("需要你","Needs you"),done:t("已完成","Done"),canceled:t("已取消","Canceled"),
  };
  return <dl className="plugin-counts">
    {(Object.keys(labels) as (keyof PluginCounts)[]).filter(key=>showCompleted || (key!=="done" && key!=="canceled"))
      .map(key=><div key={key}><dt>{labels[key]}</dt><dd>{counts[key]}</dd></div>)}
  </dl>;
}

export function PluginActions({entries,bot,session,invoke,onInsert,onUse,onClose,openBotPanel}:Props) {
  const {language:locale,t} = usePreferences();
  const language = locale==="en" ? "en" : "zh";
  const local = (text:PluginText) => pluginText(text,language);
  const [offer,setOffer] = useState<PluginMenu>();
  const [stage,setStage] = useState<Stage>();
  const [selection,setSelection] = useState<Selection>();
  const [error,setError] = useState("");
  const [busy,setBusy] = useState(false);
  const sequence = useRef(0);
  const insert = useRef(onInsert);
  const view = useRef<HTMLDivElement>(null);
  useLayoutEffect(()=>{insert.current=onInsert;},[onInsert]);
  useLayoutEffect(()=>{
    setSelection(undefined);
    setBusy(false);
    return ()=>{ sequence.current++; };
  },[language]);
  useLayoutEffect(()=>{ view.current?.querySelector<HTMLButtonElement>("button")?.focus(); },[selection]);
  const status = {
    unbound:t("尚未关联。请到插件的「权限与 Bot」中选择工具。","No link. Select a tool in Access & Bots."),
    changed:t("工具配置已更改，请重新关联。","Tool configuration changed. Link it again."),
    login:t("请到 Bot 工具设置中登录。","Sign in through this Bot’s tools."),
    unsupported:t("当前原生工具暂不支持检查。","This agent cannot check configuration."),
    configured:t("本机配置已确认。服务可用性与检索权限仍由原生工具决定。","Local configuration confirmed. The agent determines connectivity and search access."),
  };
  const provenance = (entry:PluginMenu) => entry.source==="builtin" ? t("BoTeam 内置","Bundled") :
    entry.source==="local"?t("本地文件 · 未验证","Local · Unverified"):t("签名订阅源","Signed catalog")+" · "+entry.source.slice(9,19);
  function close() {
    sequence.current++;
    onClose();
  }
  async function run(entry:PluginMenu,button:PluginButton,proposal?:PluginResult) {
    if (busy) return;
    const request = ++sequence.current;
    setBusy(true);
    setError("");
    try {
      if (proposal?.text) {
        const blocked = insert.current(proposal.text,false);
        if (blocked) throw new Error(blocked);
      }
      const result = await invoke("pluginAction",{ref:proposal?.confirm ?? button.ref,language,confirm:!!proposal});
      if (sequence.current!==request) return;
      if (proposal) {
        if (!result.text || result.text!==proposal.text) throw new Error(t("模板已变化，请重新预览。","Template changed. Preview it again."));
        const failed = insert.current(result.text,true);
        if (failed) throw new Error(failed);
      } else {
        setSelection({entry,button,result});
      }
    } catch (reason) {
      if (sequence.current===request) setError(errorText(reason));
    } finally {
      if (sequence.current===request) setBusy(false);
    }
  }
  const target = session.homeBotId ? t("主聊天","Main chat") : session.name || t("新建私聊草稿","New direct draft");
  if (offer?.tool) return <Modal title={t("仅本轮使用","Use for one turn")} className="plugin-actions" onClose={close}
    subtitle={bot.name+" · "+target}>
    <section className="plugin-result">
      <h3>{local(offer.name)} · {offer.tool.selection.name}</h3>
      <p>{provenance(offer)} · {offer.tool.selection.version}</p>
      <div className="plugin-proposal">{offer.tool.description}</div>
      <p>{t("查询目标","Destination")} · {offer.tool.destination ?? t("本机受信进程","Trusted local process")}</p>
      <p>{t("仅发送下一条普通消息时挂载。每次调用前会展示查询内容，需你逐次批准，结果会提供给当前智能体。",
        "Only attached to your next regular message. Review and approve each query. Results go to the current agent.")}</p>
      <p>{t("选择有效至 ","Selection expires at ")}{new Date(offer.tool.expires).toLocaleTimeString(locale)}
        {t("，发送后最多 30 分钟。已有常驻工具权限不受影响。"," and lasts up to 30 minutes after sending. Existing tool access is unchanged.")}</p>
      <div className="plugin-action-buttons">
        <Button onClick={()=>setOffer(undefined)}>{t("返回","Back")}</Button>
        <Button variant="primary" onClick={()=>onUse(offer)}>{t("添加到本轮","Add to this turn")}</Button>
      </div>
    </section>
  </Modal>;
  if (stage) return <PluginStage stage={stage} invoke={invoke} onClose={close}/>;
  return <Modal wide className="plugin-actions" title={t("工作台插件","Workbench plugins")}
    subtitle={bot.name+" · "+target} onClose={close}>
    <div ref={view}>
      {!selection ? entries.map(entry=><section key={entry.id} className="plugin-command-group">
        <h3>{local(entry.name)} <span>{provenance(entry)}</span></h3>
        {entry.panel && <button type="button" disabled={busy} onClick={()=>setStage({launch:entry.panel!,name:entry.name,source:entry.source})}>
          <Blocks size={16}/><span>{t("打开","Open")} {local(entry.name)}</span><ChevronRight size={15}/></button>}
        {entry.tool && <button type="button" disabled={busy} onClick={()=>setOffer(entry)}>
          <Plug size={16}/><span>{t("仅本轮使用","Use for one turn")} · {entry.tool.selection.name}</span><ChevronRight size={15}/></button>}
        {([ [entry.cards,ChartNoAxesColumn], [entry.commands,PenLine], [entry.services,Plug] ] as const)
          .flatMap(([buttons,Icon])=>buttons.map(button=>
            <button type="button" key={button.ref} disabled={busy} onClick={()=>run(entry,button)}>
              <Icon size={16}/><span>{local(button.title)}</span><ChevronRight size={15}/>
            </button>))}
      </section>) : <section className="plugin-result">
        <p>{local(selection.entry.name)} · {provenance(selection.entry)}</p>
        <h3>{local(selection.button.title)}</h3>
        {selection.result.text && <><p className="plugin-proposal" dir="auto">{selection.result.text}</p>
          <p>{t("仅替换选区或插入光标处，不会自动发送。","Replaces the selection or inserts at the cursor. Nothing is sent.")}</p></>}
        {selection.result.counts && <Counts counts={selection.result.counts} showCompleted={selection.result.showCompleted}/>}
        {selection.result.status && <div className="plugin-proposal">{status[selection.result.status]}</div>}
        {selection.result.time && <div className="plugin-result-time">
          {t("更新于 ","Checked at ")}{new Date(selection.result.time).toLocaleTimeString(locale)}
          <IconButton label={t("刷新","Refresh")} icon={RefreshCw} disabled={busy} onClick={()=>run(selection.entry,selection.button)}/>
        </div>}
        <div className="plugin-action-buttons">
          <Button onClick={()=>{setSelection(undefined);setError("");}} disabled={busy}>{t("返回","Back")}</Button>
          {openBotPanel && selection.result.counts && <Button onClick={()=>{close();openBotPanel("items");}}>{t("查看事项","View items")}</Button>}
          {openBotPanel && selection.result.status && <Button onClick={()=>{close();openBotPanel("tools");}}>{t("打开 Bot 工具设置","Open Bot tools")}</Button>}
          {selection.result.button && <Button variant="primary" disabled={busy} onClick={()=>run(selection.entry,selection.result.button!)}>
            {local(selection.result.button.title)}</Button>}
          {selection.result.confirm && <Button variant="primary" busy={busy} onClick={()=>run(selection.entry,selection.button,selection.result)}>
            {t("插入草稿","Insert draft")}</Button>}
        </div>
      </section>}
      <Notice>{error}</Notice>
    </div>
  </Modal>;
}
