import type { AccountIdentity, Bot, BotTemplate, ChatDraft, CommandArgs, Invoke, NamedEntity, OpenDialog, PeerRoster, PickId, Session, WorkspaceSnapshot } from "./model.ts";
import { AutomationPreview } from './BotSharedAutomations';
import { BotPeerSettings } from './BotPeerSettings';
import { SharedServicesPreview } from "./BotSharedServices";
import { PeerGroupMembers } from './PeerGroupMembers';
import { agentsById } from "../shared/agent-catalog.mts";
import { defaultGroupMode } from "../shared/initial-recipients.mts";
import { BotAvatarGenerator } from "./BotAvatarGenerator";
import { MascotPicker } from "./BotIdentitySettings";
import { botPictureAccept,cropBotPicture } from "./botPictureFile";
import { botMascot } from "../shared/bot-avatar.mts";
import { BotAvatar } from "./BotAvatar";
import { availableBots } from "./agentAvailability";
import { useLanguage, usePreferences } from "./preferences";
import { rolePackage, roleTemplates } from "../shared/bot-roles.mts";
import React, { useEffect, useId, useRef, useState } from "react";
import { ChevronRight, Download, FolderOpen, MessageSquare, MoreHorizontal, Plus } from "lucide-react";
import { BotCloudImport } from "./BotCloudSharing";
import { TemplatePreview } from "./BotSharing";
import {
  accountLabel,
  Button,
  errorText,
  Field,
  IconButton,
  identityLabel,
  MemberList,
  Modal,
  needsAntigravityBinding,
  Notice,
  providerName,
  Select,
  Status,
} from "./ui";
import { NativeModelPicker } from "./NativeModelPicker";
import { useInstalledAgents } from "./useInstalledAgents";
import { useModelCatalog } from "./useModelCatalog";
import { isClaudeGateway, missingGatewayModel } from "./claudeGatewayForm";

type BotDirectory = Pick<WorkspaceSnapshot, "accounts" | "bots" | "agentSettings">;
interface BotFormProps extends Omit<BotDirectory, "bots"> {
  initial?: Bot;
  importedTemplate?: BotTemplate;
  manageAgents: () => void;
  reauthorize: PickId;
  invoke: Invoke;
  onDone: (id: string, sample?:string) => Promise<void>;
  onCancel: () => void;
  onRemove?: () => void;
}
interface ChatDialogProps extends BotDirectory {
  chat?: Session;
  projects?: WorkspaceSnapshot["projects"];
  initialProjectId?: string;
  invoke: Invoke;
  onEditDraft?: (changes: Partial<ChatDraft>) => void;
  onDone: (id: string) => Promise<void>;
  onClose: () => void;
  newBot: (draft: {kind: "group", projectId?: string}) => void;
}

export function BotDialog(props: BotFormProps) {
  const t = useLanguage();
  return <Modal title={props.initial ? t("编辑 Bot", "Edit bot") : t("创建 Bot", "Create bot")} onClose={props.onCancel}>
    <BotForm {...props} />
  </Modal>;
}

export function BotForm({
  accounts,
  initial,
  importedTemplate,
  agentSettings,
  manageAgents,
  reauthorize,
  invoke,
  onDone,
  onCancel,
  onRemove,
}: BotFormProps) {
  const { t:tr, language } = usePreferences();
  const { agents: installed, loading: scanning, error: scanError, retry } = useInstalledAgents(invoke, agentSettings);
  const agents = installed.filter(agent => agent.chat);
  const [selection, setSelection] = useState(initial?.accountId || "");
  const [hosts,setHosts] = useState<NamedEntity[]>([]),[pairing,setPairing]=useState(false);
  const [advanced, setAdvanced] = useState(Boolean(importedTemplate));
  const advancedId = useId();
  const [hostId,setHostId] = useState("");
  const [roster,setRoster] = useState<(Pick<PeerRoster, "agents"> & {error?: string}) | null>(null),[rosterRevision,reloadRoster]=useState(0);
  const [remoteAgent,setRemoteAgent] = useState(""),[remoteCreated,setRemoteCreated]=useState<{name: string, host: string} | null>(null);
  const [picturePending,setPicturePending]=useState(false);
  const lastRequest=useRef<{key: string, requestId: string} | null>(null);
  useEffect(()=>{
    if(initial) return;
    let current=true;
    invoke("botPeerList").then(result=>{if(current)setHosts(result.hosts);})
      .catch((err: unknown)=>{if(current)setError(errorText(err));});
    return ()=>{current=false;};
  },[initial,invoke]);
  useEffect(()=>{
    if(!hostId) return;
    let current=true;
    setRoster(null);setRemoteAgent("");
    invoke("botPeerRoster",{id:hostId}).then(result=>{
      if(!current)return;
      setRoster(result);
      const [only] = result.agents;
      if(only && result.agents.length===1)setRemoteAgent(only.provider);
    }).catch((err: unknown)=>{if(current)setRoster({agents:[],error:errorText(err)});});
    return ()=>{current=false;};
  },[hostId,invoke,rosterRevision]);
  const history = accounts.filter(account => account.id === initial?.accountId || (
    agentsById[account.provider]?.chat && !account.identity?.startsWith("native:") &&
    agentSettings?.agents?.[account.provider]?.enabled !== false));
  const localProvider = selection.startsWith("system:") ? selection.slice(7) : null;
  const [draftKey] = useState(()=>crypto.randomUUID());
  const draftPicture = useRef<{png: string | null, created: {id: string, expected: string, revision: number} | null}>({png:null,created:null});
  const [picture,setPicture] = useState<string | null>(null);
  const [mascot,setMascot] = useState<BotTemplate["appearance"] | null>(null),[pickMascot,setPickMascot] = useState(false);
  const uploadPicture=useRef<HTMLInputElement>(null);
  const [template, setTemplate] = useState(importedTemplate || null);
  const roles = roleTemplates(language);
  const [roleId,setRoleId] = useState("");
  const [draftSample,setDraftSample] = useState(false);
  const role = roles.find(item => item.id === roleId);
  const look=mascot || template?.appearance || {mascot:botMascot(draftKey)};
  const draftAvatar={id:draftKey,avatar:"mascot:"+(look.mascot || botMascot(draftKey)),avatarColor:look.color,avatarOutfit:look.outfit};
  const [name, setName] = useState(initial?.name || importedTemplate?.name || "");
  const [cwd, setCwd] = useState(initial?.cwd || "");
  const [model, setModel] = useState(initial?.model || "");
  const [effort, setEffort] = useState(initial?.effort || "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [preview, setPreview] = useState<{provider: string, account?: AccountIdentity, loading?: boolean, error?: string} | null>(null);
  const binding = accounts.find(a => localProvider ? a.identity === "native:" + localProvider : a.id === selection);
  const nativeProvider = localProvider || (binding && binding.identity === "native:" + binding.provider ? binding.provider : null);
  const loaded = nativeProvider && preview?.provider === nativeProvider ? preview : null;
  const account = binding?.status === "ready" ? binding : loaded?.account || binding;
  const { catalog, loading, refresh } = useModelCatalog(account, invoke);
  const gateway = !!account && isClaudeGateway(account);
  const gatewayUnavailable = gateway && (!initial || selection !== initial.accountId || model !== initial.model) &&
    (account.status !== "ready" || !catalog?.models?.some(row=>row.id === (model || account.model)) || !!catalog.reason);
  async function loadModels() {
    const provider = nativeProvider;
    if (!provider) return;
    setPreview({ provider, loading: true });
    try {
      const id = await invoke("agentLaunchAccount", { provider, systemDefault: true });
      setPreview({ provider, account: { id, provider, identity: "native:" + provider, status: "ready" } });
    } catch (err) { setPreview({ provider, error: errorText(err) }); }
  }
  function changeAccount(id: string) {
    setSelection(id);
    setError("");
    setModel("");
    setEffort("");
  }
  async function chooseTemplate() {
    setBusy(true);
    setError("");
    try {
      const next = await invoke("botShareImport", {language:document.documentElement.lang});
      if (next) importTemplate(next);
    } catch (err) { setError(errorText(err)); }
    finally { setBusy(false); }
  }
  function importTemplate(next: BotTemplate) {
    setRoleId("");setDraftSample(false);
    setTemplate(next);setName(next.name);setMascot(null);setPicture(null);draftPicture.current.png=null;
  }
  async function applyPicture(png: string) {
    draftPicture.current.png=png;setPicture(png);
    const created=draftPicture.current.created;
    if(created) await invoke("botSetPicture",{...created,png});
  }
  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (busy || !name.trim() || (hostId ? !remoteAgent || picturePending : !selection || gatewayUnavailable)) return;
    setBusy(true);
    setError("");
    try {
      const selected = role ? rolePackage(role,hostId ? remoteAgent : localProvider || binding?.provider || "") : template;
      if(hostId){
        const request={id:hostId,name:name.trim(),provider:remoteAgent,...(selected && {template:selected}),...(picture ? {picture} : look.mascot && {mascot:{...look,mascot:look.mascot}})};
        const key=JSON.stringify(request);
        if(lastRequest.current?.key!==key) lastRequest.current={key,requestId:crypto.randomUUID()};
        const result=await invoke("botPeerCreate",{...request,requestId:lastRequest.current.requestId});
        setRemoteCreated({name:result.name,host:hosts.find(h=>h.id===hostId)?.name || hostId});
        return;
      }
      const data: Pick<Bot, "name" | "cwd" | "model" | "effort"> & {provider?: string, accountId?: string} = { name: name.trim(), cwd: cwd.trim(), model, effort };
      if (localProvider) data.provider = localProvider;
      else if (selection !== initial?.accountId) data.accountId = selection;
      const requestedPicture = draftPicture.current.png;
      let expected="mascot:"+look.mascot;
      if (!initial && !requestedPicture && look.png) {
        const bytes=Uint8Array.fromBase64(look.png);
        expected="upload:"+Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",bytes)),n=>n.toString(16).padStart(2,"0")).join("");
      }
      const id = initial
        ? await invoke("editBot", { id: initial.id, ...data })
        : await invoke("createBot", { ...data, ...(selected && {template:selected}), ...(requestedPicture ? {picture:requestedPicture} : look.mascot && {mascot:{...look,mascot:look.mascot}}), access: { mode: "owner", members: [] }, connectors: [] });
      if (!initial) {
        draftPicture.current.created={id,expected,revision:1};
        if (!requestedPicture && draftPicture.current.png)
          await invoke("botSetPicture",{...draftPicture.current.created,png:draftPicture.current.png});
      }
      await onDone(initial?.id || id, draftSample ? role?.sample : undefined);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }
  if(remoteCreated) return <div className="bot-form">
    <p role="status">{tr("已在","Created on")} {remoteCreated.host} · {remoteCreated.name}</p>
    <div className="form-actions"><Button variant="primary" onClick={onCancel}>{tr("完成","Done")}</Button></div>
  </div>;
  return (
    <form onSubmit={save} className="bot-form">
      {!initial && <div className="field">
        <div className="bot-picture-tools">
          {picture || look.png ? <img src={"data:image/png;base64,"+(picture || look.png)} width="64" height="64" alt={tr("Bot 头像","Bot picture")}/>
            : <BotAvatar bot={draftAvatar} size={64}/>}
          <Button aria-expanded={pickMascot} disabled={busy || picturePending} onClick={()=>setPickMascot(!pickMascot)}>{tr("选择头像","Choose picture")}</Button>
          {pickMascot && <Button disabled={busy || picturePending} onClick={()=>uploadPicture.current?.click()}>{tr("上传图片","Upload picture")}</Button>}
        </div>
        <div hidden={!pickMascot}>
          <input type="file" hidden accept={botPictureAccept} ref={uploadPicture} onChange={async e=>{
            const file=e.target.files?.[0];e.target.value="";if(!file)return;
            setBusy(true);try{await applyPicture(await cropBotPicture(file,tr));}catch(err){setError(errorText(err));}finally{setBusy(false);}
          }}/>
          {pickMascot && <MascotPicker bot={draftAvatar} disabled={busy || picturePending} change={next=>{
            const {color,outfit}=look;
            setMascot({color:next.color===undefined ? color : next.color ?? undefined,outfit:next.outfit===undefined ? outfit : next.outfit ?? undefined,mascot:next.avatar.slice(7)});
            setPicture(null);draftPicture.current.png=null;
          }}/>}
          <BotAvatarGenerator owner={draftKey} disabled={busy} onRunningChange={setPicturePending} apply={applyPicture}/>
        </div>
      </div>}
      {!initial && !template && <>
        <Field label={tr("岗位模板", "Role template")}>
          <Select value={roleId} disabled={busy} onChange={event => {
            const next = roles.find(item => item.id === event.target.value);
            if (!name.trim() || name === role?.name) setName(next?.name || "");
            setRoleId(event.target.value);
            setDraftSample(false);
          }}>
            <option value="">{tr("自定义", "Custom")}</option>
            {roles.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
          </Select>
        </Field>
        {role && <div className="bot-role-preview">
          <p>{role.description}</p>
          <TemplatePreview files={{soul:role.soul}} t={tr}/>
          <strong>{tr("首条任务示例", "Example first task")}</strong>
          <p>{role.sample}</p>
          {!hostId && <label><input type="checkbox" checked={draftSample} disabled={busy}
            onChange={event => setDraftSample(event.target.checked)}/>
            {tr("创建后填入私聊草稿", "Add to a private draft after creation")}</label>}
          <small>{tr("仅写入岗位说明。不会自动发送、连接服务或启动计划。", "Only the role file is installed. No automatic messages, service connections or schedules.")}</small>
        </div>}
      </>}
      <Field label={tr("Bot 名称", "Bot name")}>
        <input
          data-autofocus
          value={name}
          required
          placeholder={tr("例如，代码助手", "For example, coding assistant")}
          onChange={(e) => setName(e.target.value)}
          maxLength={120}
        />
      </Field>
      {hostId ? <Field label={tr("智能体","Agent")} hint={tr("使用这台远端电脑上的登录和配置。","Uses the selected computer’s own sign-in and configuration.")}>
        <Select aria-label={tr("远端智能体","Remote agent")} value={remoteAgent} onChange={e=>setRemoteAgent(e.target.value)} disabled={busy || !roster?.agents.length} required>
          <option value="">{!roster ? tr("正在检测…","Detecting…") : roster.agents.length ? tr("选择智能体","Choose an agent") : tr("没有可用的智能体","No available agents")}</option>
          {roster?.agents.map(a=><option key={a.provider} value={a.provider}>{a.name||providerName(a.provider)}</option>)}
        </Select>
        {roster?.error && <><Notice>{roster.error}</Notice><Button onClick={()=>reloadRoster(n=>n+1)}>{tr("重试","Retry")}</Button></>}
      </Field> : <Field label={tr("智能体", "Agent")} hint={gateway
        ? tr("Claude Code 在本机执行工具，使用此连接提供的模型。","Claude Code runs tools on this computer and uses this connection for its model.")
        : tr("选择已保存的账户可固定此 Bot 的登录。普通聊天切换账户时，Bot 保持原绑定。","Choose a saved account to pin this bot to that login. Switching accounts in regular chats keeps this binding.")}>
        <Select aria-label={tr("智能体", "Agent")} value={selection} onChange={event => changeAccount(event.target.value)} disabled={busy} required>
          <option value="" disabled>{scanning ? tr("正在检测…", "Detecting…") : tr("选择智能体", "Choose an agent")}</option>
            {agents.filter(agent => !history.some(a => a.identity === "native:" + agent.id)).map(agent => <option key={agent.id} value={"system:" + agent.id}>
              {agent.label} · {tr("本机默认", "System default")}
            </option>)}
            {history.map(a => <option key={a.id} value={a.id}>
              {isClaudeGateway(a) ? tr("远程 Claude","Remote Claude")+" · "+a.name : providerName(a.provider)+" · "+accountLabel(a)+(a.note ? " · "+identityLabel(a) : "")}
            </option>)}
        </Select>
      </Field>}
      {!hostId && !initial && !scanning && !agents.length && !history.length && !scanError &&
        <Button onClick={manageAgents}>{tr("管理智能体", "Manage agents")}</Button>}
      {!hostId && scanError && <><Notice>{scanError}</Notice><Button onClick={retry}>{tr("重新检测", "Scan again")}</Button></>}
      {!hostId && account && account.status !== "ready" && (
        <div className="info-line">
          <Status status={account.status} />
          {needsAntigravityBinding(account)
            ? tr("派发任务前，请为此 Bot 原先绑定的账号重新授权。", "Reauthorize this bot’s original account before assigning work.")
            : account.identity === "native:" + account.provider
              ? tr("首次运行时将检查本机 CLI 的登录状态。", "The CLI’s sign-in is checked when the bot runs.")
              : account.reason || tr("派发任务前需要完成账号验证。", "Verify this account before assigning work.")}
          {initial && !gateway && account.identity !== "native:" + account.provider &&
            <Button onClick={() => reauthorize(account.id)}>{tr("重新授权", "Reauthorize")}</Button>}
        </div>
      )}
      {!initial && !hostId && !advanced && gatewayUnavailable && account.status === "ready" && !loading && (
        <p className="field-hint" role="status">{tr("请展开「高级」检查网关模型设置。", "Open Advanced to check the gateway model settings.")}</p>
      )}
      {!initial && <button type="button" className="bot-advanced-toggle" aria-expanded={advanced}
        aria-controls={advancedId} onClick={() => setAdvanced(open => !open)}>
        <ChevronRight size={15} aria-hidden="true"/>{tr("高级", "Advanced")}
      </button>}
      <div id={advancedId} hidden={!initial && !advanced}>
        {!initial && <Field label={tr("计算机","Computer")}>
          <Select aria-label={tr("计算机","Computer")} value={hostId} disabled={busy} onChange={e=>{
            setHostId(e.target.value);setRemoteAgent("");setRoster(null);setError("");
          }}>
            <option value="">{tr("这台电脑","This computer")}</option>
            {hosts.map(host=><option key={host.id} value={host.id}>{host.name}</option>)}
          </Select>
          <Button aria-expanded={pairing} disabled={busy} onClick={()=>setPairing(!pairing)}>{tr("配对计算机","Pair computers")}</Button>
          {pairing && <BotPeerSettings invoke={invoke} onChange={updated=>{
            setHosts(updated.hosts);
            if(hostId && !updated.hosts.some(h=>h.id===hostId)){setHostId("");setRemoteAgent("");}
          }}/>}
        </Field>}
        {!initial && <div className="field bot-import">
          <Button icon={Download} disabled={busy || picturePending} onClick={chooseTemplate}>{tr("导入分享文件", "Import shared file")}</Button>
          <BotCloudImport invoke={invoke} disabled={busy || picturePending} onImport={importTemplate}/>
          {template && <>
            {template.appearance?.png && <img src={"data:image/png;base64,"+template.appearance.png} width="48" height="48" alt={tr("分享的头像","Shared avatar")}/>}
            {template.appearance?.mascot && <BotAvatar bot={{id:"template",avatar:"mascot:"+template.appearance.mascot,avatarColor:template.appearance.color,avatarOutfit:template.appearance.outfit}} size={48}/>}
            <small>{tr("分享的智能体", "Shared agent")} · {providerName(template.provider)}</small>
            <TemplatePreview files={template.files} t={tr}/>
            <SharedServicesPreview template={template}/>
            <AutomationPreview parts={template}/>
            {template.skills?.map(skill=><details key={skill.name} className="bot-template-preview">
              <summary>{tr("技能","Skill")} · {skill.name}</summary>
              {skill.files.map(file=><details key={file.path}><summary>{file.path}</summary><pre>{file.text}</pre></details>)}
            </details>)}
            {!!template.omitted?.length && <small>{tr("此分享另含需要在目标电脑配置的项目：","Additional parts to configure on the destination computer: ")}{template.omitted.join("、")}</small>}
          </>}
        </div>}
        {!hostId && selection && <div className="field bot-native-options" role="group" aria-label={tr("模型与思考强度", "Model and reasoning effort")}>
          <span className="field-label">{tr("模型与思考强度", "Model and reasoning effort")}</span>
          {nativeProvider && account?.status !== "ready" ? <>
            <p className="field-hint">{tr("默认使用 CLI 当前的模型和思考强度。", "Uses the CLI’s current model and reasoning effort by default.")}</p>
            <Button disabled={busy} busy={loaded?.loading} onClick={loadModels}>{tr("读取原生模型", "Load CLI models")}</Button>
            <Notice>{loaded?.error}</Notice>
          </> : <NativeModelPicker
            key={selection}
            provider={localProvider || account?.provider}
            catalog={catalog}
            model={model}
            effort={effort}
            loading={loading}
            busy={busy || !account}
            refresh={refresh}
            onChange={(patch) => {
              if (patch.model !== undefined) setModel(patch.model);
              if (patch.effort !== undefined) setEffort(patch.effort);
            }}
            resetLabel={gateway ? tr("恢复连接默认设置", "Restore connection defaults") : tr("恢复原生默认设置", "Restore CLI defaults")}
            resetDisabled={!model && !effort}
            onReset={() => { setModel(""); setEffort(""); }}
          />}
          {gateway && missingGatewayModel(catalog, model || account.model || "") &&
            <span className="field-hint" role="status">{tr("网关已不再提供这个模型。请选择其他模型，或在「代理」中更新连接的默认模型。",
              "This model is no longer listed. Choose another model, or update the connection default in Agents.")}</span>}
          {gateway && refresh && <Button disabled={busy || loading} onClick={refresh}>{tr("刷新网关模型","Refresh gateway models")}</Button>}
        </div>}
      </div>
      {initial && <div className="field">
        <label htmlFor="bot-cwd" className="field-label">
          {tr("原有会话的备用工作目录", "Fallback directory for existing chats")} <span>{tr("可选", "Optional")}</span>
        </label>
        <div className="input-action">
          <input
            id="bot-cwd"
            value={cwd}
            onChange={(e) => setCwd(e.target.value)}
            placeholder={tr("使用默认工作目录", "Use default working directory")}
          />
          <IconButton
            icon={FolderOpen}
            label={tr("选择工作目录", "Choose working directory")}
            onClick={async () => {
              try {
                const path = await invoke("pickDirectory");
                if (path) setCwd(path);
              } catch (err) {
                setError(errorText(err));
              }
            }}
          />
        </div>
        <span className="field-hint">{tr("用于尚未确定目录的原有会话。Bot 专属会话使用该 Bot 的专属目录。", "Used by existing chats without an assigned directory. The bot’s home chat runs in its own directory.")}</span>
      </div>}
      <Notice>{error}</Notice>
      <div className={`form-actions ${onRemove ? "spread" : ""}`}>
        {onRemove ? (
          <button
            type="button"
            className="text-btn danger-text"
            onClick={onRemove}
            disabled={busy}
          >
            {tr("移除 Bot", "Remove bot")}
          </button>
        ) : (
          <button
            type="button"
            className="text-btn subtle"
            onClick={onCancel}
            disabled={busy}
          >
            {tr("取消", "Cancel")}
          </button>
        )}
        <Button
          variant="primary"
          busy={busy}
          disabled={!name.trim() || (hostId ? !remoteAgent || picturePending : !selection || gatewayUnavailable)}
          type="submit"
        >
          {initial ? tr("保存修改", "Save changes") : tr("创建 Bot", "Create bot")}
        </Button>
      </div>
    </form>
  );
}
export function BotList({ accounts, bots, agentSettings, open, openSettings, startDirect }: BotDirectory & {open: OpenDialog, openSettings: PickId, startDirect: PickId}) {
  const tr = useLanguage();
  const active = bots.filter((b) => !b.archived);
  return (
    <div className="settings-page">
      <header className="settings-heading">
        <h1>{tr("Bot 管理", "Bots")}</h1>
        <p>{tr("管理 Bot 的智能体、权限、计划和记忆。", "Manage each bot’s agent, permissions, schedule and memory.")}</p>
      </header>
      <section aria-label={tr("我的 Bot", "My bots")}>
        <div className="settings-section-heading">
          <h2>{tr("我的 Bot", "My bots")}</h2>
          <Button icon={Plus} onClick={() => open({ type: "bot" })}>
            {tr("创建 Bot", "Create bot")}
          </Button>
        </div>
        <div className="settings-group">
          {active.length ? (
            active.map((b) => {
              const a = accounts.find((x) => x.id === b.accountId);
              return (
                <div className="settings-row" key={b.id}>
                  <BotAvatar bot={b} size={30}/>
                  <div className="row-copy">
                    <strong>{b.name}</strong>
                    <small>
                      {b.paused && tr("已暂停 · ", "Paused · ")}{providerName(a?.provider)} · {accountLabel(a)}
                      {a?.note ? ` · ${identityLabel(a)}` : ""}
                      {b.model ? ` · ${b.model}` : ""}
                      {b.effort ? ` · ${b.effort}` : ""}
                    </small>
                  </div>
                  <IconButton
                    icon={MessageSquare}
                    disabled={!b.homeChatId && (!agentsById[a?.provider || ""]?.chat || agentSettings?.agents?.[a?.provider || ""]?.enabled === false)}
                    label={tr(`与 ${b.name} 开始私聊`, `Start a chat with ${b.name}`)}
                    onClick={() => startDirect(b.id)}
                  />
                  <IconButton
                    icon={MoreHorizontal}
                    label={tr(`管理 ${b.name}`, `Manage ${b.name}`)}
                    onClick={() => openSettings(b.id)}
                  />
                </div>
              );
            })
          ) : (
            <p className="settings-empty">{tr("尚未创建 Bot", "No bots yet")}</p>
          )}
        </div>
      </section>
    </div>
  );
}
export function ChatDialog({
  chat,
  bots,
  accounts,
  agentSettings,
  projects = [],
  initialProjectId,
  invoke,
  onEditDraft,
  onDone,
  onClose,
  newBot,
}: ChatDialogProps) {
  const tr = useLanguage();
  const [name, setName] = useState(chat?.name || "");
  const [originalName] = useState(chat?.name);
  const [proactive, setProactive] = useState(chat?.replyMode?.proactiveDelegation ?? defaultGroupMode.proactiveDelegation);
  const [autoRelay, setAutoRelay] = useState(chat?.replyMode?.autoRelay ?? defaultGroupMode.autoRelay);
  const [allMentions,setAllMentions] = useState(chat?.replyMode?.allMentions ?? false);
  const [concurrency,setConcurrency] = useState(chat?.replyMode?.workerConcurrency);
  const concurrencyLabel = tr("每次协作的并行 Worker 上限", "Parallel workers per request");
  const [reply, setReply] = useState(chat?.replyMode?.kind === "bot" ? chat.replyMode.botId : chat?.replyMode?.kind || (chat ? "mentions" : ""));
  const project = projects.find((p) => p.id === initialProjectId);
  const [selected, setSelected] = useState(
    chat?.members?.filter((id) =>
      bots.some((b) => b.id === id && !b.archived),
    ) || [],
  );
  const [remoteBots,setRemoteBots]=useState(chat?.peerMembers || []);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const active = availableBots({ bots, accounts, agentSettings }, { requireChat:true });
  const eligible = selected.filter(id => active.some(bot => bot.id === id));
  const unavailable = selected.filter(id => !eligible.includes(id)).map(id => bots.find(bot => bot.id === id)?.name).filter(Boolean);
  const total = eligible.length + remoteBots.length;
  const valid = eligible.length >= 1 && total >= (chat ? 1 : 2) && total <= 32 && (!chat || name.trim());
  const replyChoice = (["all", "mentions"].includes(reply) || eligible.includes(reply)) ? reply : eligible[0] || "";
  const replyMode: CommandArgs<"editGroup">["replyMode"] = {
    ...(replyChoice === "all" || replyChoice === "mentions" ? {kind:replyChoice} : {kind:"bot",botId:replyChoice}),
    proactiveDelegation:proactive, autoRelay, allMentions,
    ...(concurrency && {workerConcurrency:concurrency}),
  };
  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (busy || !valid) return;
    setBusy(true);
    setError("");
    try {
      if (chat) {
        const changes = { members: eligible, ...(!onEditDraft && { replyMode,remoteBots }), ...(name.trim() !== originalName && { name: name.trim() }) };
        if (onEditDraft) onEditDraft(changes);
        else {
          await invoke("editGroup", { id: chat.id, ...changes });
          await onDone(chat.id);
        }
      } else {
        const id = await invoke("botCreateGroup", { name: name.trim() || [...eligible.map(id => active.find(b => b.id === id)!.name),...remoteBots.map(b=>b.name)].join("、").slice(0, 64),
          members: eligible, remoteBots,replyMode });
        await onDone(id);
      }
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal title={chat ? tr("群聊设置", "Group chat settings") : tr("新建 Bot 群组", "New bot group")} onClose={() => { if (!busy) onClose(); }}>
      <form onSubmit={save}>
          <Field label={tr("群聊名称", "Group name")}>
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              required={Boolean(chat)}
              maxLength={chat && !chat.botGroup ? 120 : 64}
            />
          </Field>
        <div className="field">
          <h3 className="field-label">{tr("选择群成员", "Choose members")}</h3>
          {active.length ? (
            <MemberList
              bots={active}
              accounts={accounts}
              selected={selected}
              setSelected={setSelected}
              multi
              autoFocusFirst={!chat}
            />
          ) : (
            <div className="settings-group">
              <div className="settings-row">
                <p>{tr("请选择已启用且支持聊天的 Bot 加入群聊。", "Choose an enabled chat bot for this group.")}</p>
                <Button icon={Plus} onClick={() => newBot({ kind: "group", projectId: project?.id })}>
                  {tr("创建 Bot", "Create bot")}
                </Button>
              </div>
            </div>
          )}
        </div>
        {!onEditDraft && <PeerGroupMembers invoke={invoke} existing={chat?.peerMembers || []} selected={remoteBots} onChange={setRemoteBots}/>}
        {!chat && active.length < 2 && !remoteBots.length && active.length > 0 && (
          <Button icon={Plus} onClick={() => newBot({kind:"group"})}>{tr("再创建一个 Bot", "Create another bot")}</Button>
        )}
        {!onEditDraft && eligible.length > 0 && <Field label={tr("默认由谁回复", "Default respondent")}>
          <Select value={replyChoice} onChange={e => setReply(e.target.value)}>
            {eligible.map(id => <option key={id} value={id}>{active.find(b => b.id === id)?.name}</option>)}
            <option value="all">{tr("所有成员", "Everyone")}</option>
            <option value="mentions">{tr("仅被 @ 的成员", "Mentioned bots only")}</option>
          </Select>
        </Field>}
        {!onEditDraft && <div className="settings-group">
          {([
            [tr("主动委派", "Proactive delegation"), proactive, setProactive,
              tr("默认开启。支持的本机 Bot 可以选择成员和分工，可能消耗账号额度。分阶段协作时，请先只点名负责人。", "On by default. Supported local bots can assign work to teammates, which may use account quotas. For staged work, start by addressing only the lead.")],
            [tr("正文中的 @ 也立即邀请", "Invite all mentions immediately"), allMentions, setAllMentions,
              tr("默认先请开头点名的成员回复。开启后，支持主动委派的群会同时邀请正文中点名的成员，可能增加用量。",
                "By default, leading mentions reply first. Turn this on to invite members mentioned later in the message at the same time in supported groups. This may increase usage.")],
            [tr("群内自动接力", "Automatic group relays"), autoRelay, setAutoRelay,
              tr("默认开启。最终公开回复里的 @ 可能邀请本机成员只读发言，包括普通提及。最多接力 3 轮。", "On by default. An @mention in a final public reply can invite a local member to respond read-only, even in passing. Up to three hops.")],
          ] as const).map(([label,checked,setChecked,hint])=>
            <div className="settings-row" key={label}>
              <div className="row-copy"><strong>{label}</strong><p className="info-line">{hint}</p></div>
              <button className="settings-switch" type="button" role="switch" aria-label={label}
                aria-checked={checked} disabled={busy} onClick={()=>setChecked(!checked)}><span/></button>
            </div>)}
          {proactive && <div className="settings-row">
            <div className="row-copy"><strong>{concurrencyLabel}</strong></div>
            <Select aria-label={concurrencyLabel} value={concurrency ?? 4} disabled={busy}
              onChange={e=>setConcurrency(Number(e.target.value))}>
              {[1,2,3,4].map(n=><option key={n} value={n}>{n}</option>)}
            </Select>
          </div>}
        </div>}
        {unavailable.length > 0 && <p className="info-line">{tr(`保存后将移除不可用的群成员 ${unavailable.join("、")}`, `Saving will remove unavailable members: ${unavailable.join(", ")}`)}</p>}
        <Notice>{error}</Notice>
        <div className="form-actions">
          <Button disabled={busy} onClick={onClose}>{tr("取消", "Cancel")}</Button>
          <Button
            type="submit"
            variant="primary"
            disabled={!valid}
            busy={busy}
          >
            {chat ? tr("保存修改", "Save changes") : tr("创建群聊", "Create group chat")}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
