import { useState } from "react";
import { ArrowDown, ArrowUp, Check, ChevronRight, GripVertical, KeyRound, MoreHorizontal, Pause,
  Pencil, Play, RefreshCw, Trash2 } from "lucide-react";
import type { Account, MenuAnchor, MenuItem, Quota, Invoke } from "../model";
import { AccountReset } from "./AccountReset";
import { cloudName } from "./CloudLogin";
import { cloudAccount, isProfileProvider } from "../../shared/provider-accounts.mts";
import type { ManagedProvider, ProviderAccountSettings, ProviderAccountChange } from "../../shared/provider-accounts.mts";
import { isSystemAccount } from "../../shared/auth-errors.mts";
import { usePreferences } from "../preferences";
import { ActionMenu } from "../ActionMenu";
import { IconButton, Spinner } from "../ui";
import { accountEmail, accountName, liveUsage, activeLimit, waitingForReset, type Reading, type useProviderUsage } from "./usage";
import type { Dialog } from "./ProviderDialogs";

export function Meter({value,compact=false}:{value:Pick<Reading,"minutes"|"remainingPercent"> & Partial<Reading>; compact?:boolean}) {
  const {t,language} = usePreferences();
  const used = Math.round((100-value.remainingPercent)*10)/10;
  const minutes = value.minutes;
  const period = value.label || (minutes===43200 ? t("每月","Monthly") : minutes===10080 ? t("每周","Weekly")
    : minutes===1440 ? t("每天","Daily") : !minutes ? t("配额","Quota")
    : minutes%60===0 ? t(minutes/60+" 小时",minutes/60+" h") : t(minutes+" 分钟",minutes+" min"));
  const reset = value.resetsAt && new Date(value.resetsAt).toLocaleString(language,{month:"short",day:"numeric",hour:"2-digit",minute:"2-digit"});
  const title = [value.group || value.model,period,reset && t(reset+" 重置","Resets "+reset)].filter(Boolean).join(" · ");
  return <span className={"pa-meter"+(compact ? " compact" : "")} title={title}>
    <span>{period}</span>
    <span className="pa-track" role="meter" aria-label={title} aria-valuemin={0} aria-valuemax={100} aria-valuenow={used}>
      <span style={{width:used+"%",background:used>=100 ? "var(--danger)" : used>=85 ? "var(--warning)" : "var(--success)"}}/>
    </span>
    <span>{t("已用 "+used+"%",used+"% used")}</span>
  </span>;
}

interface Props {
  provider:ManagedProvider;
  invoke:Invoke;
  account?:Account;
  index:number;
  settings:ProviderAccountSettings;
  quotas:Quota[];
  usage:ReturnType<typeof useProviderUsage>;
  busy:boolean;
  total:number;
  change:(value:ProviderAccountChange)=>void;
  show:(dialog:Dialog)=>void;
  reorder:(from:number,to:number)=>void;
  drag:number|null;
  setDrag:(index:number|null)=>void;
}

export function AccountRow({ provider,invoke,account,index,settings,quotas,usage,busy,total,change,show,reorder,drag,setDrag }:Props) {
  const {t,language} = usePreferences();
  const [anchor,setAnchor] = useState<MenuAnchor|null>(null);
  const [details,setDetails] = useState(false);
  const [over,setOver] = useState(false);
  const system = !account || isSystemAccount(account);
  const id = system ? null : account.id;
  const key = id || provider;
  const cloud = cloudAccount(account);
  const profile = isProfileProvider(provider);
  const current = (settings.selected[provider] ?? null) === id;
  const paused = !!id && !!settings.paused[provider]?.includes(id);
  const name = system ? t("系统默认","System default") : accountName(account);
  const email = accountEmail(account);
  const plan = cloud && account ? cloudName(account) : account?.subscription?.plan || account?.plan;
  const secondary = [email !== name && email, account?.organization, !email && plan].filter(Boolean).join(" · ");
  const windows = liveUsage(quotas,account,usage.now);
  const cooldown = activeLimit(settings,account,usage.now,windows);
  const waiting = waitingForReset(cooldown,windows);
  const family = cooldown?.scope==="gemini" ? "Gemini " : cooldown?.scope==="fable" ? "Fable "
    : cooldown?.scope==="other" ? t("第三方模型","Third-party models ") : "";
  const issue = usage.issues[key] || account?.reason;
  const pending = usage.pending.has(key);
  const unusable = !!account && (account.status!=="ready" || account.loginState==="signed-out");
  const unready = unusable || (system && !account && !!issue);
  const movable = total>1 && !system;
  const format = (time:number) => new Date(time).toLocaleString(language,{month:"short",day:"numeric",hour:"2-digit",minute:"2-digit"});
  const select = () => change({action:"select",provider,accountId:id});
  const options:MenuItem[][] = [[
    {id:"info",text:details?t("收起详情","Hide details"):t("账户详情","Account details"),icon:ChevronRight},

  ]];
  if (!profile && !cloud) options[0]!.push({id:"refresh",text:t("刷新用量","Refresh usage"),icon:RefreshCw,disabled:pending});
  if (id) {
    options.push([
      {id:"rename",text:t("修改备注","Edit label"),icon:Pencil},
      ...(!profile ? [{id:"reauth",text:t("重新授权","Reauthorize"),icon:KeyRound}] : []),
      ...(!cloud ? [{id:"pause",text:paused?t("恢复自动切换","Include in auto-switching"):t("暂停自动切换","Pause auto-switching"),icon:paused?Play:Pause}] : []),
    ]);
    if (movable) options.push([
      {id:"up",text:t("上移","Move up"),icon:ArrowUp,disabled:index===0},
      {id:"down",text:t("下移","Move down"),icon:ArrowDown,disabled:index===total-1},
    ]);
    options.push([{id:"remove",text:t("移除账户","Remove account"),icon:Trash2,danger:true}]);
  }
  function action({id:action}:MenuItem) {
    setAnchor(null);
    if (action==="info") setDetails(!details);
    else if (action==="refresh") void usage.read(provider,account);
    else if (account && id) {
      if (action==="rename" || action==="reauth" || action==="remove") show({kind:action,account});
      if (action==="pause") change({action:"pause",provider,accountId:id,paused:!paused});
      if (action==="up" || action==="down") reorder(index,index+(action==="up"?-1:1));
    }
  }
  const target = !system && !profile && account?.organization ? name+" · "+account.organization : name;
  const more = t(target+" 的更多操作","More actions for "+target);
  return <div className={"pa-login"+(over && drag!==null && drag!==index ? (drag>index?" before":" after"):"")}
    onDragOver={event=>{if (movable && drag!==null) {event.preventDefault();setOver(true);}}}
    onDragLeave={event=>{if (!event.currentTarget.contains(event.relatedTarget as Node|null)) setOver(false);}}
    onDrop={event=>{
      if (!movable || drag===null) return;
      event.preventDefault();
      setDrag(null); setOver(false);
      if (drag!==index) reorder(drag,index);
    }}>
    <div className="pa-login-line">
      {movable && <button type="button" className="pa-grip" draggable={!busy} disabled={busy}
        aria-label={t("调整 "+name+" 顺序","Reorder "+name)}
        title={t("拖动或按上下方向键调整顺序","Drag or use the arrow keys to reorder")}
        onDragStart={e=>{e.dataTransfer.effectAllowed="move";e.dataTransfer.setData("text/plain",String(index+1));setDrag(index);}}
        onDragEnd={()=>setDrag(null)}
        onKeyDown={e=>{
          if (e.key!=="ArrowUp" && e.key!=="ArrowDown") return;
          e.preventDefault();
          const to = index+(e.key==="ArrowUp"?-1:1);
          if (to>=0 && to<total) reorder(index,to);
        }}><GripVertical size={15}/></button>}
      <button className="pa-identity" type="button" onClick={()=>setDetails(!details)} aria-expanded={details}
        title={[target,email && email!==name && email,t("查看账户详情","View account details")].filter(Boolean).join(" · ")}>
        <span className="pa-label"><strong>{name}</strong>
          {current && <span className="pa-current">{t("当前使用","Current")}</span>}
          {paused && <span className="pa-paused">{t("已暂停","Paused")}</span>}</span>
        {secondary && <small>{secondary}</small>}
        {cooldown && <small className="pa-warn">{family}{t("已达上限","Limit reached")} · {cooldown.estimated && t("预计 ","Est. ")}{format(cooldown.until)}</small>}
      </button>
      <div className="pa-usage">
        {unready ? <span className="pa-muted" title={issue}>{system ? (/安装|未找到.*CLI/.test(issue||"") ? t("未安装","Not installed") : t("未登录","Signed out")) : t("需重新授权","Sign in again")}</span>
          : cloud ? <span className="pa-muted">{t("仅手动","Manual only")}</span> : waiting ? <span className="pa-muted">{t("等待重置","Waiting for reset")}</span>
          : profile ? null : windows.length ? windows.map(value=><Meter key={value.minutes} value={value}/>)
          : pending ? <Spinner size={14}/> : <span className="pa-muted" title={issue}>{t("用量不可用","Usage unavailable")}</span>}
      </div>
      <div className="pa-select">
        {!current && (!unusable || system) && <button type="button" disabled={busy} onClick={select}
          aria-label={t("切换到 "+target,"Switch to "+target)}>{t("切换","Switch")}</button>}
        {unusable && !profile && !system && <button type="button" disabled={busy} onClick={()=>show({kind:"reauth",account})}>{t("授权","Sign in")}</button>}
      </div>
      <IconButton icon={MoreHorizontal} label={more} aria-haspopup="menu" aria-expanded={!!anchor}
        disabled={busy} onClick={e=>setAnchor(anchor?null:{anchor:e.currentTarget})}/>
      {anchor && <ActionMenu label={more} variant="provider" groups={options} anchor={anchor} onClose={()=>setAnchor(null)} onAction={action}/>}
    </div>
    {details && <div className="pa-details">
      {plan && <p><Check size={13}/>{plan}</p>}
      {waiting && windows.length>0 && <p>{t("上次用量读数","Last reported usage")}</p>}
      {liveUsage(quotas,account,usage.now,true).map(w=><p key={w.minutes+"/"+(w.group||w.model)}>{[
        w.group || (!w.shared && w.model),w.minutes===300?t("5 小时","5 hours"):w.minutes===43200?t("每月","Monthly"):t("每周","Weekly"),
        t("已用 "+Math.round((100-w.remainingPercent)*10)/10+"%",Math.round((100-w.remainingPercent)*10)/10+"% used"),
        w.resetsAt && t(format(w.resetsAt)+" 重置","Resets "+format(w.resetsAt)),t("更新于 ","Updated ")+format(w.updated)].filter(Boolean).join(" · ")}</p>)}
      {issue && <p className="pa-warn">{issue}</p>}
      {system && <p>{t("使用这台设备上原生工具的当前登录。自动切换不会选择系统默认。","Uses the CLI login on this device. Auto-switching never selects the system default.")}</p>}
      {account && !unusable && (provider==="codex" || provider==="claude") &&
        <AccountReset key={account.id+String(current)} {...{account,invoke,current,busy}}/>}
      {cloud && <p>{t("此连接可能单独计费，不参与自动切换。","This connection may incur separate charges and is excluded from auto-switching.")}</p>}
      {profile && !system && <p>{t("独立登录目录","Private profile")} · {account?.source}</p>}
      {!profile && !system && !issue && !windows.length && !plan && <p>{t("此账户暂未返回用量。","No usage has been reported for this account yet.")}</p>}
    </div>}
  </div>;
}
