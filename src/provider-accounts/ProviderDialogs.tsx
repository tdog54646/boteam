import { useState } from "react";
import { ArrowDown, ArrowUp, Cloud, FolderOpen, KeyRound, ScanSearch } from "lucide-react";
import type { Account, Invoke, WorkspaceProps } from "../model";
import type { AccountCandidate } from "../../shared/contracts/accounts.mts";
import { ProfileLogin } from "./ProfileLogin";
import { CloudLogin } from "./CloudLogin";
import { cloudAccount, isProfileProvider, type ManagedProvider, orderedAccounts, type ProviderAccountChange, type RunningPolicy } from "../../shared/provider-accounts.mts";
import { useLanguage } from "../preferences";
import { Button, errorText, Field, IconButton, Modal, Notice, ProviderIcon } from "../ui";
import { LoginDialog } from "../Accounts";
import { accountEmail, accountName, providerNames } from "./usage";

export type Dialog =
  | {kind:"add" | "settings"; provider: ManagedProvider}
  | {kind:"reauth" | "remove" | "rename"; account: Account}
  | {kind:"terminals"; provider:"claude" | "antigravity"; accountId:string|null}
  | {kind:"automatic"};

export function Switch({label,checked,busy,toggle}: {
  label:string; checked:boolean; busy:boolean; toggle:()=>void
}) {
  return <button type="button" role="switch" className="settings-switch" aria-label={label}
    aria-checked={checked} disabled={busy} onClick={toggle}><span/></button>;
}

interface AddProps {
  provider: ManagedProvider;
  saved: Account[];
  invoke: Invoke;
  close: () => void;
  done: (id:string, activate:boolean)=>Promise<void>;
}

function AddAccount({ provider, saved, invoke, close, done }: AddProps) {
  const t = useLanguage();
  const [activate, setActivate] = useState(!saved.length);
  const [cloud,setCloud] = useState(false);
  const [login, setLogin] = useState<{candidateId?:string} | null>(null);
  const [candidates, setCandidates] = useState<AccountCandidate[]>();
  const [error,setError] = useState("");
  const [busy,setBusy] = useState("");
  const name = providerNames[provider];
  async function detect(custom:boolean) {
    setError("");
    setBusy(custom ? "folder" : "detect");
    try {
      const source = custom ? await invoke("pickDirectory") : null;
      if (custom && !source) return;
      setCandidates(await invoke("detect",{provider,source:source || undefined}));
    } catch (err) { setError(errorText(err)); }
    finally { setBusy(""); }
  }
  async function add(item:AccountCandidate) {
    if (item.requiresAuthorization && !item.canReuseBinding) {
      setLogin({candidateId:item.candidateId});
      return;
    }
    setBusy(item.candidateId);
    setError("");
    try {
      const [id] = await invoke("import",{candidateIds:[item.candidateId]});
      if (id) await done(id,activate);
    } catch (err) { setError(errorText(err)); }
    finally { setBusy(""); }
  }
  if (cloud) return <CloudLogin invoke={invoke} onClose={close} onDone={id=>done(id,activate)}/>;
  if (login) return <LoginDialog provider={provider} invoke={invoke} onClose={close}
    candidateId={login.candidateId} onDone={id=>done(id,activate)}/>;
  return <Modal title={t("添加 "+name+" 账户","Add "+name+" account")}
    subtitle={t("通过官方工具登录，或导入这台设备上已有的登录。","Sign in with the official CLI or import an existing login from this device.")}
    onClose={()=>{if (!busy || busy === "detect" || busy === "folder") close();}}>
    <div className="pa-add">
      <button type="button" className="pa-choice" data-autofocus disabled={!!busy} onClick={()=>setLogin({})}>
        <KeyRound size={17}/><span>{t("登录新账户","Sign in to a new account")}</span>
      </button>
      <button type="button" className="pa-choice" disabled={!!busy} onClick={()=>detect(false)}>
        <ScanSearch size={17}/><span>{busy === "detect" ? t("正在检测…","Detecting…") : t("检测本机账户","Find local accounts")}</span>
      </button>
      <button type="button" className="pa-choice" disabled={!!busy} onClick={()=>detect(true)}>
        <FolderOpen size={17}/><span>{t("选择配置目录","Choose a configuration folder")}</span>
      </button>
      {provider==="antigravity" && <button type="button" className="pa-choice" disabled={!!busy} onClick={()=>setCloud(true)}>
        <Cloud size={17}/><span>{t("其他登录方式","Other sign-in methods")}</span>
      </button>}
      {candidates?.length === 0 && <p className="pa-help" role="status">{t("没有找到可导入的账户。","No accounts found.")}</p>}
      {candidates?.map(item=>{
        const existing = saved.find(a=>a.id===item.existingAccountId || a.identity===item.identity);
        const authorize = item.requiresAuthorization && !item.canReuseBinding;
        const canAdd = authorize || item.canReuseBinding || item.status === "ready";
        return <div className="pa-candidate" key={item.candidateId}>
          <ProviderIcon provider={provider}/>
          <div><strong>{[item.email,item.organization].filter(Boolean).join(" · ") || name}</strong><small>{item.source}</small>
            {item.reason && <small>{item.reason}</small>}</div>
          <Button disabled={!!busy || !canAdd} busy={busy===item.candidateId} onClick={()=>add(item)}>
            {authorize ? t("授权","Authorize") : existing ? t("更新绑定","Update login") : t("导入","Import")}
          </Button>
        </div>;
      })}
      <label className="pa-check"><input type="checkbox" checked={activate} onChange={event=>setActivate(event.target.checked)}/>
        {t("添加后设为当前账户","Use this account after adding it")}</label>
      <p className="pa-help">{t("新登录会使用独立配置。导入会核对身份，同一身份只保留一个绑定。","New logins use separate profiles. Import verifies the identity and keeps one binding per identity.")}</p>
      <Notice>{error}</Notice>
    </div>
  </Modal>;
}

type Props = WorkspaceProps & {dialog:Dialog; close:()=>void; added:(provider:ManagedProvider,id?:string)=>void};

export function ProviderDialogs({dialog,close,added,state,invoke,refresh}:Props) {
  const t = useLanguage();
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState("");
  const [note,setNote] = useState("account" in dialog ? dialog.account.note : "");
  const settings = state.agentSettings.providerAccounts!;
  const save = (change:ProviderAccountChange) => invoke("configureProviderAccounts",change);
  async function submit(action:()=>Promise<unknown>, dismiss=true) {
    setBusy(true);
    setError("");
    try {
      await action();
      await refresh();
      if (dismiss) close();
    } catch (err) { setError(errorText(err)); }
    finally { setBusy(false); }
  }
  const cancel = () => {if (!busy) close();};
  const actions = (label:string, onClick:()=>void, danger=false) => <>
    <Notice>{error}</Notice>
    <div className="form-actions">
      <Button disabled={busy} onClick={cancel}>{t("取消","Cancel")}</Button>
      <Button busy={busy} variant={danger ? "danger" : "primary"} onClick={onClick}>{label}</Button>
    </div>
  </>;
  if (dialog.kind === "automatic") return <Modal title={t("开启自动切换账户？","Switch accounts automatically?")} onClose={cancel}>
    <div className="pa-description">
      <p>{t("当普通聊天达到订阅用量上限时，BoTeam 会按顺序查找同一提供商的可用账户，并将对话上下文交给新账户继续回复。","When a regular chat reaches a subscription limit, BoTeam looks for the next available login for that provider and passes it the conversation context to continue.")}</p>
      <p>{t("可核实的独立终端可能会在新账户上重启并继续。其他终端会保留原登录。","Eligible stand-alone terminals may restart and continue on the new account. Other terminals keep their login.")}</p>
      <p>{t("只添加可以共享这段对话的账户。系统默认、单独计费的云连接、已暂停和已达上限的账户不会被自动选中。固定绑定的 Bot 保持原账户。","Only include accounts that can share this conversation. The system default, separately billed cloud connections, paused and exhausted accounts are skipped. Bots keep their fixed login.")}</p>
    </div>
    {actions(t("开启自动切换","Enable auto-switching"),()=>submit(()=>save({action:"automatic",enabled:true})))}
  </Modal>;
  if (dialog.kind==="terminals") {
    const {provider,accountId} = dialog;
    const count = settings.terminals?.filter(item=>item.provider===provider && item.accountId!==accountId).length || 0;
    const name = providerNames[provider];
    const choose = (terminals:"keep"|"restart")=>submit(()=>save({action:"select",provider,accountId,terminals}));
    return <Modal title={t("切换 "+name+" 账户","Switch "+name+" accounts")} onClose={cancel}>
      <div className="pa-description">
        <p>{t("有 "+count+" 个终端仍在使用原账户。保留运行时，新账户只用于后续聊天和新终端。",
          count+" terminals are using another login. Keep them running to use this account only for future turns and new terminals.")}</p>
        <p>{t("立即重启会中断正在执行的工作。可核实的 Claude 会话和空闲的 Antigravity 会话会从已有记录继续，其他终端将开启新会话。",
          "Restarting interrupts current work. Verified Claude and idle Antigravity sessions can resume. Other terminals start a new session.")}</p>
      </div>
      <Notice>{error}</Notice>
      <div className="form-actions">
        <Button onClick={cancel} disabled={busy}>{t("取消","Cancel")}</Button>
        <Button onClick={()=>choose("restart")} disabled={busy}>{t("立即重启","Restart now")}</Button>
        <Button onClick={()=>choose("keep")} variant="primary" busy={busy}>{t("保留运行","Keep running")}</Button>
      </div>
    </Modal>;
  }
  if ("provider" in dialog) {
    const { provider } = dialog;
    const saved = orderedAccounts(state.accounts,provider,settings.order[provider]);
    if (dialog.kind==="add" && isProfileProvider(provider)) return <ProfileLogin
      {...{provider,invoke,refresh,close}} count={saved.length} added={id=>added(provider,id)}/>;
    if (dialog.kind === "add") return <AddAccount provider={provider} saved={saved} invoke={invoke} close={close}
      done={async (id,activate)=>{
        await refresh();
        added(provider,activate?id:undefined);
      }}/>;
    const reorder = (index:number,delta:number) => {
      const accountIds = saved.map(a=>a.id);
      accountIds.splice(index+delta,0,accountIds.splice(index,1)[0]!);
      void submit(()=>save({action:"order",provider,accountIds}),false);
    };
    const name = providerNames[provider];
    return <Modal title={t(name+" 设置",name+" settings")} onClose={cancel}>
      <div className="pa-description">
        {isProfileProvider(provider) ? <p>{t("此提供商单独保存各账户的会话。切换后，新聊天和新终端使用所选账户，已有聊天留在原账户。","Each account has its own session store. Switching affects new chats and terminals. Existing chats stay with their owner.")}</p>
        : <p>{t("正在生成的回复会继续使用原账户。下一轮聊天和新开的终端使用当前账户。","Active replies finish on the original account. The next chat turn and new terminals use the current account.")}
          {provider==="codex" && t("已打开的 Codex 终端保留原登录。"," Open Codex terminals keep their login.")}</p>}
        {(provider==="claude" || provider==="antigravity") && <label className="pa-option">
          <div><strong>{t("正在运行的终端","Running terminals")}</strong>
            <small>{t("自动重启仅适用于可核实历史的空闲会话。其他终端继续运行。","Only idle sessions with a verified transcript can restart automatically. Other terminals keep running.")}</small></div>
          <select className="pa-running" value={settings.running[provider]} disabled={busy}
            aria-label={t("切换账户时的终端行为","On account change")}
            onChange={event=>{const mode = event.target.value as RunningPolicy; void submit(()=>save({action:"running",provider,mode}),false);}}>
            <option value="ask">{t("每次询问","Ask each time")}</option>
            <option value="keep">{t("保留运行","Keep running")}</option>
            <option value="restart">{t("重启空闲会话","Restart idle sessions")}</option>
          </select>
        </label>}
        {provider==="claude" && <div className="pa-option">
          <div><strong>{t("查询 Claude 订阅用量","Check Claude subscription usage")}</strong>
            <small>{t("关闭后只显示聊天返回的用量和已有记录。","Turn off to show only existing readings and usage reported during chats.")}</small></div>
          <Switch label={t("查询 Claude 订阅用量","Check Claude subscription usage")} checked={settings.claudeUsage}
            busy={busy} toggle={()=>submit(()=>save({action:"claudeUsage",enabled:!settings.claudeUsage}),false)}/>
        </div>}
        <h3>{t("参与自动切换的账户","Include in automatic switching")}</h3>
        <p>{t("从当前账户的下一个开始，依次尝试，到末尾后从头继续。暂停的账户仍可手动选择。","Start after the current account and wrap at the end. Paused accounts can still be selected manually.")}</p>
        {!saved.length && <p className="pa-help">{t("添加账户后可在这里调整顺序。","Add accounts to set their order here.")}</p>}
        {saved.map((account,index)=>{
          const paused = !!settings.paused[provider]?.includes(account.id);
          const label = accountName(account);
          return <div className="pa-option" key={account.id}>
            <span className="pa-position">{index+1}</span>
            <div><strong>{label}</strong>{(account.note || account.organization) &&
              <small>{[account.note && accountEmail(account),account.organization].filter(Boolean).join(" · ")}</small>}</div>
            {saved.length>1 && <span className="pa-move">
              <IconButton icon={ArrowUp} label={t("上移 "+label,"Move up "+label)} disabled={busy || index===0} onClick={()=>reorder(index,-1)}/>
              <IconButton icon={ArrowDown} label={t("下移 "+label,"Move down "+label)} disabled={busy || index===saved.length-1} onClick={()=>reorder(index,1)}/>
            </span>}
            {cloudAccount(account) ? <span className="pa-muted">{t("仅手动","Manual only")}</span> :
              <Switch label={t("自动切换时使用 "+label,"Include "+label+" in auto-switching")} checked={!paused}
              busy={busy} toggle={()=>submit(()=>save({action:"pause",provider,accountId:account.id,paused:!paused}),false)}/>}
          </div>;
        })}
      </div>
      <Notice>{error}</Notice>
      <div className="form-actions"><Button variant="primary" disabled={busy} onClick={close}>{t("完成","Done")}</Button></div>
    </Modal>;
  }
  const {account} = dialog;
  if (dialog.kind === "reauth") return <LoginDialog account={account} invoke={invoke} onClose={close} onDone={async()=>{await refresh();close();}}/>;
  if (dialog.kind === "rename") {
    const saveNote = ()=>submit(()=>invoke("note",{id:account.id,note:note.trim()}));
    return <Modal title={t("修改备注","Edit label")} onClose={cancel}>
      <form onSubmit={e=>{e.preventDefault(); if (!busy) void saveNote();}}>
        <Field label={t("账户备注","Account label")}>
          <input data-autofocus maxLength={80} value={note} placeholder={accountEmail(account)} onChange={e=>setNote(e.target.value)}/>
        </Field>
        {actions(t("保存","Save"),saveNote)}
      </form>
    </Modal>;
  }
  const linked = state.bots.filter(b=>b.accountId===account.id && !b.archived);
  const active = settings.selected[account.provider]===account.id;
  return <Modal title={t("移除账户","Remove account")} subtitle={accountName(account)} onClose={cancel}>
    <div className="pa-description">
      {linked.length ? <p>{t("请先在「我的 Bot」中更换或归档以下 Bot 的账户。","Change the login of these bots or archive them in My bots first.")} {linked.map(b=>b.name).join("、")}</p> : <>
        <p>{t("这会删除 BoTeam 为该账户保存的独立配置和本地登录。外部工具的配置和 BoTeam 聊天记录会保留。","This removes the login and profile saved by BoTeam. External CLI profiles and BoTeam chat history are kept.")}</p>
        {active && <p>{t("后续聊天将使用系统默认登录。","Future chats will use the system default.")}</p>}
      </>}
    </div>
    {linked.length ? <div className="form-actions"><Button onClick={close}>{t("关闭","Close")}</Button></div> :
      actions(t("确认移除","Confirm removal"),()=>submit(()=>invoke("removeAccount",{id:account.id,onlyUnbound:true})),true)}
  </Modal>;
}
