import type { Chat, Invoke, NamedEntity, Timer } from "./model.ts";
import {useCallback,useEffect,useRef,useState} from "react";
import { useBotService, type ConnectorProps, type GroupArguments, type GroupCall } from "./botServices";
import { requestSequence } from "./requestSequence";
import {Check,ChevronDown,Copy,ExternalLink,Laptop,UserRound} from "lucide-react";
import {ConnectorBrand} from "./ConnectorBrand";
import {Button,Field,Notice,errorText} from "./ui";
import {useLanguage} from "./preferences";
import "./managed-slack.css";

import type { ManagedSlackTeam, ManagedSlackStatus, ServiceReplies, SlackPostingIdentity } from "../desktop/bot-service-types.mts";

type SlackReplies = ServiceReplies["slackManaged"];
interface TeamProps {
  team: ManagedSlackTeam;
  perform: <K extends keyof SlackReplies>(operation: K, ...extra: GroupArguments<"slackManaged", K>) =>
    Promise<NonNullable<SlackReplies[K]> | true | undefined>;
}

function ReplyIdentity({team,setupState,perform}: TeamProps & {setupState?: string}) {
  const t=useLanguage();
  const [open,setOpen]=useState(false), [asked,setAsked]=useState<SlackPostingIdentity | "">("");
  const identity=team.postAs;
  if(!identity)return null;
  const name={person:team.posterName || team.installerName || team.installerUserId,computer:team.computerName || t("这台电脑","This computer")};
  const waiting=[asked,team.postAsPending].find(value=>value && value!==identity);
  async function pick(choice: SlackPostingIdentity) {
    setOpen(false);
    if(choice===identity){await cancel();return;}
    if(setupState) {
      const next=await perform("postAs",{teamId:team.teamId,postAs:choice,setupState,open:false});
      if(next && (next===true || !("authorizeUrl" in next) || !next.authorizeUrl)){setAsked("");return;}
      if(!next)return;
    }
    setAsked(choice);
  }
  async function cancel() {
    if(team.postAsPending && !await perform("postAs",{teamId:team.teamId,cancel:true}))return;
    setAsked("");
  }
  return <div className="slack-identity">{t("从 BoTeam 回复 Slack 线程时，显示为","When you reply to a Slack thread from BoTeam, it posts as")}{" "}
    <button type="button" className="slack-picker-button" aria-expanded={open} onClick={()=>setOpen(!open)}>{name[identity]} <ChevronDown size={12}/></button>
    {open && <div className="slack-picker" role="group" aria-label={t("发帖身份","Post as")}>{(["person","computer"] as const).map(id=>{
      const Icon=id==="person"?UserRound:Laptop;
      return <button type="button" key={id} aria-pressed={id===identity} onClick={()=>pick(id)}>
        <Icon size={19}/><span><strong>{name[id]} {t("（通过 BoTeam）","(via BoTeam)")}</strong><small>{t("之后就发布吧","Ship it after that")}</small></span>
        {id===identity && <Check size={14}/>}</button>;
    })}</div>}
    {waiting && <div className="slack-pending"><p>{team.oauthFailure==="other_user" ? t("请用最初安装此应用的 Slack 账号批准。","Approve with the Slack account that originally installed this app.") :
      t("切换为 "+name[waiting]+" 需要在 Slack 中批准。","Switching to "+name[waiting]+" needs approval in Slack.")}</p>
      <Button icon={ExternalLink} onClick={()=>perform("postAs",{teamId:team.teamId,postAs:waiting})}>{t("在 Slack 中批准","Approve in Slack")}</Button>
      <Button onClick={cancel}>{t("取消","Cancel")}</Button></div>}
  </div>;
}

function SlackPeople({team,request,perform}: TeamProps & {request: GroupCall<"slackManaged">}) {
  const t=useLanguage(), [open,setOpen]=useState(false), [query,setQuery]=useState(""), [rows,setRows]=useState<NamedEntity[]>([]), [cursor,setCursor]=useState(""), [error,setError]=useState(""), [busy,setBusy]=useState(false);
  const current=useRef(true), inFlight=useRef(false);
  useEffect(()=>{current.current=true;return ()=>{current.current=false;};},[]);
  async function load(next?: string) {
    if(inFlight.current)return;
    inFlight.current=true;setBusy(true);
    try{
      const page=await request("members",{teamId:team.teamId,cursor:next});
      if(current.current){setRows(old=>next?[...old,...page.people]:page.people);setCursor(page.next);setError("");}
    }catch(e){if(current.current)setError(errorText(e));}
    finally{inFlight.current=false;if(current.current)setBusy(false);}
  }
  const members=team.people||[], needle=query.trim().toLowerCase();
  const available=rows.filter(m=>!members.some(listed=>listed.id===m.id) && (m.name+" "+m.id).toLowerCase().includes(needle));
  return <section className="slack-people"><h4>{t("谁可以提问","Who can ask")}</h4>
    <div className="slack-person"><span>{team.installerName||team.installerUserId}</span><small>{t("主人","Owner")}</small></div>
    {members.map(m=><div className="slack-person" key={m.id}><span>{m.name}</span>
      <button type="button" onClick={()=>perform("setMember",{teamId:team.teamId,userId:m.id,enabled:false})} aria-label={t("移除 ","Remove ")+m.name}>×</button></div>)}
    <button type="button" className="connector-link" aria-expanded={open} onClick={()=>{setOpen(!open);if(!open)void load("");}}>{t("添加成员","Add people")}</button>
    {open && <div className="slack-directory"><input type="search" aria-label={t("搜索工作区成员","Search workspace members")} placeholder={t("搜索姓名或成员 ID","Search name or member ID")} value={query} onChange={e=>setQuery(e.target.value)}/>
      {available.map(m=><button type="button" key={m.id} onClick={()=>perform("setMember",{teamId:team.teamId,userId:m.id,enabled:true})}>{m.name}<small>{m.id}</small></button>)}
      {!busy && !available.length && <p>{t("没有匹配的成员","No matching members")}</p>}
      {cursor && <Button disabled={busy} onClick={()=>load(cursor)}>{t("载入更多成员","Load more people")}</Button>}<Notice>{error}</Notice>
    </div>}</section>;
}

export function BotManagedSlack({bot,invoke,onChange,teamId,onSocketSetup}: ConnectorProps & {teamId?: string; onSocketSetup: () => void}) {
  const t=useLanguage();
  const [view,setView]=useState<ManagedSlackStatus | null>(null), [active,setActive]=useState(teamId||""), [busy,setBusy]=useState(""), [error,setError]=useState("");
  const [origin,setOrigin]=useState(""), [token,setToken]=useState(""), [refreshToken,setRefreshToken]=useState("");
  const [assistTeam,setAssistTeam]=useState(""), [offer,setOffer]=useState<(SlackReplies["handoff"] & {teamId: string}) | null>(null), [code,setCode]=useState(""), [copied,setCopied]=useState(false);
  const [setup,setSetup]=useState<Record<string, string>>({}), [adding,setAdding]=useState(false);
  const pending=useRef(false), version=useRef(""), mounted=useRef(false);
  const [reads]=useState(requestSequence);
  const request=useBotService(invoke,bot.id,"slackManaged");
  const reload=useCallback(async()=>{
    if(!mounted.current)return;
    const current=reads.begin();
    let result: SlackReplies["status"];
    try { result=await request("status"); }
    catch (error) { if(current())throw error; return; }
    if(!current())return;
    const signature=JSON.stringify(result);
    if(version.current && version.current!==signature)onChange?.();
    version.current=signature;
    setView(result);
  },[request,onChange,reads]);
  useEffect(()=>{mounted.current=true;void reload().catch((e: unknown)=>{if(mounted.current)setError(errorText(e));});
    return ()=>{mounted.current=false;reads.cancel();};},[reload,reads]);
  const awaiting=view?.teams.some(team=>team.state==="created" || team.postAsPending) || !!offer;
  useEffect(()=>{
    if(!awaiting)return;
    let active=true, timer: Timer | undefined;
    async function poll() {
      if(!pending.current)await reload().catch((e: unknown)=>{if(active)setError(errorText(e));});
      if(active)timer=setTimeout(poll,2000);
    }
    timer=setTimeout(poll,2000);
    return ()=>{active=false;clearTimeout(timer);};
  },[awaiting,reload]);
  async function perform<K extends keyof SlackReplies>(operation: K, ...extra: GroupArguments<"slackManaged", K>) {
    if(pending.current)return;
    reads.cancel();
    pending.current=true;setBusy(operation);setError("");
    try {
      const result=await request(operation,...extra);
      await reload();
      return result ?? true as const;
    } catch(e){
      if(operation==="install")await reload().catch(()=>{});
      if(mounted.current)setError(errorText(e));
    } finally{pending.current=false;if(mounted.current)setBusy("");}
    return undefined;
  }
  const options=new Map([...(view?.grants||[]),...(view?.teams||[])].map(row=>[row.teamId,row.teamName||row.teamId]));
  const selected=active && options.has(active) ? active : (teamId || options.keys().next().value || "");
  const team=view?.teams.find(item=>item.teamId===selected);
  const grant=view?.grants.find(item=>item.teamId===selected);
  async function install(){
    const uncertain=team?.state==="uncertain" && !team.appId;
    if(uncertain && !window.confirm(t("Slack 可能已创建应用。确认检查过工作区中的应用，仍要创建另一个吗？","Slack may have created an app. Have you checked the workspace and still want to create another app?")))return;
    const r=await perform("install",{teamId:selected,...(uncertain && {confirmRecreate:true})});
    if(r && r!==true && r.setupState){const {setupState}=r;setSetup(prev=>({...prev,[selected]:setupState}));}
  }
  return <section className="managed-slack" data-managed-slack aria-busy={!!busy}>
    <Notice>{error}</Notice>
    {!view && !error && <p>{t("正在读取工作区…","Loading workspaces…")}</p>}
    {view && !view.configured && <>
      <p>{t(`选择工作区，在 Slack 中创建并安装 ${bot.name}。返回填写 Bot Token（xoxb-）和带 connections:write 权限的 App Token（xapp-）。`,
        `Choose a workspace, create and install ${bot.name} in Slack, then enter the Bot Token (xoxb-) and an App Token (xapp-) with connections:write here.`)}</p>
      <Button variant="primary" icon={ExternalLink} disabled={!!busy || bot.paused} onClick={async()=>{
        if(await perform("socketAppPage"))onSocketSetup();
      }}>{t("添加到 Slack","Add to Slack")}</Button>
      <details><summary>{t("使用托管服务安装","Install through a Slack host")}</summary><div className="slack-setup-fields">
      <Field label={t("Slack 托管服务地址","Slack host URL")}><input type="url" placeholder="https://" value={origin} onChange={e=>setOrigin(e.target.value)}/></Field>
      <Field label={t("服务访问令牌","Host access token")}><input type="password" autoComplete="off" value={token} onChange={e=>setToken(e.target.value)}/></Field>
      <Button variant="primary" disabled={!!busy || !origin || !token} onClick={async()=>{if(await perform("configure",{origin,token}))setToken("");}}>{t("连接托管服务","Connect host")}</Button>
      </div></details>
    </>}
    {view?.configured && <>
      {!!options.size && <Field label={t("工作区","Workspace")}><select value={selected} onChange={e=>setActive(e.target.value)}>
        {[...options].map(([id,name])=><option key={id} value={id}>{name}</option>)}</select></Field>}
      {team?.state==="installed" && <>
        <p>{t("在频道中 @"+bot.name+"，或给它发私信。","Mention @"+bot.name+" in a channel, or send it a DM.")}</p>
        <SlackPeople key={selected} team={team} request={request} perform={perform}/>
        <Button icon={ExternalLink} onClick={()=>perform("openApp",{teamId:selected})}>{t("在 Slack 中打开","Open in Slack")}</Button>
        {team.postAs && <ReplyIdentity key={selected} team={team} setupState={setup[selected]} perform={perform}/>}
        <Button onClick={()=>{if(window.confirm(t("从该工作区移除此 Bot 的 Slack 应用？","Remove this bot’s Slack app from this workspace?")))void perform("remove",{teamId:selected});}}>{t("移除 Slack 应用","Remove Slack app")}</Button>
      </>}
      {team?.state!=="installed" && team?.oauthFailure==="other_user" && <p>{t("另一 Slack 账号打开了安装链接。请获取新链接并使用授权工作区的账号批准。","A different Slack account opened the link. Get another link and approve with the account that authorized the workspace.")}</p>}
      {team && team.state!=="installed" && <p>{({
        not_created:null,
        created:t("正在等待 Slack 批准。","Waiting for approval in Slack."),
        grant_expired:t("工作区授权已过期，请重新连接。","Reconnect this workspace to renew its authorization."),
        uncertain:t("无法确认 Slack 是否创建了应用，请检查 Slack 的应用列表。","Check Slack’s app list to see whether the app was created."),
      })[team.state]}</p>}
      {team?.state!=="installed" && grant && <Button variant="primary" icon={ExternalLink} disabled={!!busy} onClick={install}>
        {team?.state==="created" ? t("在 Slack 中批准","Approve in Slack") : t("添加到 Slack","Add to Slack")}</Button>}
      {(!view.grants.length || adding || team?.state==="grant_expired") ? <div className="slack-setup-fields">
        <Field label={t("工作区配置刷新令牌","Workspace configuration refresh token")}><input type="password" autoComplete="off" placeholder="xoxe-…" value={refreshToken} onChange={e=>setRefreshToken(e.target.value)}/></Field>
        <div className="form-actions"><Button icon={ExternalLink} onClick={()=>perform("tokenPage")}>{t("获取配置令牌","Get configuration token")}</Button>
          <Button disabled={!!busy || !refreshToken} onClick={async()=>{const res=await perform("grant",{refreshToken});if(res && res!==true){setRefreshToken("");setActive(res.teamId);setAdding(false);}}}>{t("连接工作区","Connect workspace")}</Button></div>
      </div> : <button type="button" className="connector-link" onClick={()=>setAdding(true)}>{t("添加其他工作区","Add another workspace")}</button>}
      <details><summary>{t("请工作区管理员协助安装","Get help from a workspace admin")}</summary><div className="slack-setup-fields">
        <Field label={t("Slack 工作区 ID","Slack workspace ID")}><input placeholder="T…" value={assistTeam} onChange={e=>setAssistTeam(e.target.value.trim())}/></Field>
        <Button disabled={!!busy || !(assistTeam||selected)} onClick={async()=>{const r=await perform("handoff",{teamId:assistTeam||selected});if(r && r!==true){setOffer({...r,teamId:assistTeam||selected});setCopied(false);}}}>{t("生成安装协助码","Create setup code")}</Button>
        {offer && <div className="slack-handoff"><code>{offer.code}</code><Button icon={Copy} onClick={async()=>{try{await invoke("copyConnectorSecret",{text:offer.code});setCopied(true);}catch(e){setError(errorText(e));}}}>{copied?t("已复制","Copied"):t("复制","Copy")}</Button>
          <Button disabled={!!busy} onClick={async()=>{if(await perform("cancelHandoff",{teamId:offer.teamId}))setOffer(null);}}>{t("撤回协助码","Cancel setup code")}</Button>
          <small>{t("有效至","Expires at")} {new Date(offer.expiresAt).toLocaleTimeString()}</small></div>}
        <Field label={t("收到的安装协助码","Setup code from another owner")}><input value={code} onChange={e=>setCode(e.target.value)}/></Field>
        <Button icon={ExternalLink} disabled={!!busy||!code.trim()} onClick={async()=>{
          if(await perform("redeem",{code}))setCode(current=>current===code?"":current);
        }}>{t("兑换并在 Slack 中批准","Redeem and approve in Slack")}</Button>
      </div></details>
      <details><summary>{t("管理授权","Manage authorization")}</summary><p>{view.origin}</p>
        {grant && <Button onClick={()=>{if(window.confirm(t("移除此电脑账号的工作区安装授权？","Forget this account’s installation grant for this workspace?")))void perform("forget",{teamId:selected});}}>{t("移除工作区授权","Forget workspace grant")}</Button>}
        <Button onClick={()=>{if(window.confirm(t("断开此电脑上所有 Bot 的托管 Slack 连接？","Disconnect hosted Slack for every bot on this computer?")))void perform("disconnect");}}>{t("断开托管服务","Disconnect host")}</Button>
      </details>
    </>}
  </section>;
}

export function SlackMirrorControl({chat,invoke}: {chat: Chat; invoke: Invoke}) {
  const t=useLanguage(), [error,setError]=useState(""), [open,setOpen]=useState(false), node=useRef<HTMLDivElement>(null);
  const mirror=chat.slackMirror;
  const request=useBotService(invoke,mirror?.botId || "","slackManaged");
  function action(...[operation,extra]: ["openThread"] | ["mirror",{enabled: boolean}]) {
    const chatId=chat.id;
    const result=operation==="openThread" ? request(operation,{chatId}) : request(operation,{chatId,...extra});
    return result.then(()=>setError("")).catch((e: unknown)=>setError(errorText(e)));
  }
  useEffect(()=>{
    if(!open)return;
    function outside(e: PointerEvent){if(!(e.target instanceof Node) || !node.current?.contains(e.target))setOpen(false);}
    document.addEventListener("pointerdown",outside);
    return ()=>document.removeEventListener("pointerdown",outside);
  },[open]);
  if(!mirror)return null;
  const dm=mirror.room.startsWith("D");
  const location=dm ? t("Slack 私信","Slack DM") : t("Slack 线程","Slack thread");
  return <div ref={node} className="slack-mirror-control" onKeyDown={e=>{if(e.key==="Escape"){e.stopPropagation();setOpen(false);node.current?.querySelector("button")?.focus();}}}>
    <button type="button" className="slack-picker-button" aria-expanded={open} onClick={()=>setOpen(!open)}>
      <ConnectorBrand brand="slack"/>{mirror.enabled ? (dm?t("同时发到 Slack 私信","Also posts to Slack DM"):t("同时发到 Slack 线程","Also posts to Slack thread")) : t("仅在 BoTeam 中","Only in BoTeam")} <ChevronDown size={12}/>
    </button>
    {open && <div className="slack-mirror-menu"><strong>{location}</strong>
      <label>{t("将此聊天发送到 Slack","Post this chat to Slack")}<input type="checkbox" role="switch" checked={!!mirror.enabled} onChange={e=>action("mirror",{enabled:e.target.checked})}/></label>
      <small>{mirror.enabled ? t("你的消息和 Bot 的回复也会发送到这里。","Your messages and the bot’s replies also post here.") : t("从这里发送的消息保留在这段聊天中。","Messages you send here stay in this chat.")}</small>
      <button type="button" onClick={()=>action("openThread")}>{t("在 Slack 中打开","Open in Slack")} <ExternalLink size={13}/></button>
    </div>}
    {mirror.posted==="unconfirmed" && <small>{t("Slack 尚未确认上一次投递","Last Slack delivery unconfirmed")}</small>}
    <Notice>{error}</Notice></div>;
}
