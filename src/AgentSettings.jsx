import React, { useEffect, useId, useRef, useState } from "react";
import { ChevronDown, ChevronRight, Hand, MoreHorizontal, RefreshCw, RotateCcw, ShieldAlert,
  ShieldCheck, SquarePen, Star, Terminal } from "lucide-react";
import { agentCatalog, agentUpdater, terminalLaunch } from "../desktop/agent-catalog.mjs";
import { openAgentMode, sharedFallback, surfacePermission } from "../desktop/agent-settings.mjs";
import { ActionMenu } from "./ActionMenu";
import { AgentInstallation, AgentUpdateLog } from "./AgentInstallation";
import { AgentSurfaceChoices } from "./AgentSurfaceChoices";
import { ClaudeGatewaySettings } from "./ClaudeGatewaySettings";
import { useLanguage } from "./preferences";
import { Button, errorText, IconButton, Notice, ProviderIcon, Spinner } from "./ui";
import "./agent-settings.css";

const globalChoices = ["ask", "auto", "full", "native"];
const permissionCopy = {
  ask: [Hand, "请求批准", "Ask for approval", "在执行尚未获准的编辑或命令前询问。", "Ask before edits or commands that have not been approved."],
  auto: [ShieldCheck, "替我批准", "Approve for me", "使用智能体的自动审批模式。", "Use the agent’s automatic approval mode."],
  full: [ShieldAlert, "完全访问", "Full access", "允许智能体在其支持的范围内运行操作，无需逐次批准。", "Run actions without individual approval where the agent supports it."],
  native: [Terminal, "各智能体自己的设置", "Each agent’s own settings", "使用智能体原生配置中的权限。", "Use the permissions in the agent’s own configuration."],
  "accept-edits": [SquarePen, "自动接受编辑", "Accept edits", "自动批准文件编辑。", "Automatically approve file edits."],
  inherit: [RotateCcw, "跟随默认设置", "Use default", "使用上方「新智能体」中的权限设置。", "Use the permission selected under New agents."],
  mixed: [ShieldCheck, "多种设置", "Mixed", "这些智能体使用不同的权限。", "These agents use different permissions."],
};

function PermissionPicker({ label, supported, value, onChange, busy, inactive }) {
  const t = useLanguage();
  const [anchor, setAnchor] = useState(null);
  const options = supported.map(id => {
    const [icon, zh, en, zhHint, enHint] = permissionCopy[id];
    return { id, icon, text: t(zh, en), description: t(zhHint, enHint), selected: id === value, disabled: id === inactive };
  });
  const [icon, zh, en, zhHint, enHint] = permissionCopy[value];
  const current = {id:value, icon, text:t(zh,en), description:t(zhHint,enHint)};
  const Icon = current.icon;
  return <>
    <button type="button" className="agent-permission-select" data-choice={current.id} title={current.description}
      data-setting-terms="新智能体 默认权限 权限 请求批准 替我批准 完全访问 各智能体自己的设置 permissions approve full access"
      disabled={busy} aria-label={label} aria-haspopup="menu" aria-expanded={!!anchor}
      onClick={e => setAnchor(anchor ? null : { anchor: e.currentTarget })}>
      <Icon size={14}/><span>{current.text}</span><ChevronDown size={12}/>
    </button>
    {anchor && <ActionMenu variant="agent-permissions" label={label} anchor={anchor} onClose={() => setAnchor(null)}
      groups={[options.filter(item => item.id !== "native"), options.filter(item => item.id === "native")].filter(group => group.length)}
      onAction={item => onChange(item.id)}/>}
  </>;
}

function AgentRow({ agent, bin, teamPanes, settings, save, busy, onInstall, onUpdate, version, updateJob, startingUpdate, showLog, onLaunch, guide, codexFullChat }) {
  const t = useLanguage();
  const [expanded, setExpanded] = useState(false);
  const [menu, setMenu] = useState(null);
  const detailId = useId();
  const prefs = settings.agents?.[agent.id] || {};
  const enabled = prefs.enabled !== false;
  const mode = openAgentMode(agent.id, settings);
  const codexLimit = mode === "chat" && agent.id === "codex" && !codexFullChat;
  const supported = mode === "chat" ? agent.chatPermissions.filter(id => !(id === "full" && codexLimit)) : agent.terminalPermissions;
  const intent = prefs.permission || settings.permission;
  const effective = surfacePermission(agent, settings, mode);
  const launch = terminalLaunch(agent.id, surfacePermission(agent, settings, "terminal"), {teamPanes});
  const cmd = [...Object.entries(launch.env || {}).map(([key, value]) => key + "=" + value), launch.command, ...launch.args].join(" ");
  const isDefault = settings.defaultAgent === agent.id;
  const updating = startingUpdate || updateJob?.status === "running";
  const canUpdate = bin && version?.available === true && !version.checking && !updating;
  const write = patch => save({ provider: agent.id, ...patch });
  const caps = ["ask", "accept-edits", "auto", "full", "native"].filter(id => supported.includes(id));
  // A saved override can belong to the other surface. Keep it visible until the user chooses a replacement.
  const choices = prefs.permission && !caps.includes(prefs.permission) ? [...caps, prefs.permission] : caps;
  const items = [
    { id: "open", text: t("打开智能体", "Open agent"), disabled: !bin || !enabled || busy },
    { id: "default", text: isDefault ? t("清除默认智能体", "Clear default agent") : t("设为默认智能体", "Set as default agent"),
      icon: Star, disabled: !isDefault && (!enabled || !bin || busy) },
    ...(prefs.openMode ? [{ id: "inherit", icon: RotateCcw, text: t("跟随默认打开方式", "Use default opening mode"), disabled: busy }] : []),
  ];
  return <div className="agent-config-row" data-provider={agent.id}>
    <div className="agent-row-main">
      <ProviderIcon provider={agent.id}/>
      <div className="agent-row-name"><span><strong>{agent.label}</strong>{isDefault && <small className="agent-count">{t("默认", "Default")}</small>}</span>
        <code title={cmd}>{cmd}</code>
        {updateJob && <button type="button" className="agent-update-detail" data-status={updateJob.status}
          onClick={() => showLog(agent.id)} aria-label={t(`${agent.label} 更新日志`, `${agent.label} update log`)}>
          {updateJob.status === "failed" ? t("更新失败 · 查看日志", "Update failed · View log")
            : updateJob.status === "success" && !canUpdate ? t("更新完成 · 查看日志", "Updated · View log") : t("查看更新日志", "View update log")}
        </button>}</div>
      {bin && agent.chat && <div className="agent-row-modes" role="group" aria-label={t(`${agent.label} 打开方式`, `Open ${agent.label} as`)}>
        {[["chat",t("聊天","Chat")],["terminal","CLI"]].map(([id,label]) => <button key={id} type="button"
          aria-pressed={mode === id} disabled={busy} onClick={() => write({ openMode: id })}>{label}</button>)}
      </div>}
      {bin && !agent.chat && <span className="agent-cli-label">{t("仅终端", "CLI only")}</span>}
      {updating && <span className="agent-update-progress" role="status"><Spinner size={13}/>{t("更新中", "Updating")}</span>}
      {canUpdate && <Button disabled={busy} onClick={() => onUpdate(agent)}
        title={version.installed && version.latest ? `${version.installed} → ${version.latest}` : undefined}>
        {updateJob?.status === "failed" ? t("重试更新", "Retry update") : t("更新", "Update")}</Button>}
      {!bin && agent.install && <Button disabled={busy || updateJob?.status === "running"} onClick={() => onInstall(agent.id)}>{t("安装", "Install")}</Button>}
      {!bin && !agent.install && <button type="button" className="agent-guide" onClick={() => guide(agent.id)}>{t("安装指南", "Install guide")}</button>}
      {bin && <button role="switch" type="button" className="settings-switch" aria-label={t(`启用 ${agent.label}`, `Enable ${agent.label}`)}
        aria-checked={enabled} disabled={busy} onClick={() => write({ enabled: !enabled })}><span/></button>}
      {bin && <IconButton label={t(`${agent.label} 更多操作`, `More actions for ${agent.label}`)} icon={MoreHorizontal}
        aria-haspopup="menu" aria-expanded={!!menu} disabled={busy} onClick={e => setMenu(menu ? null : { anchor: e.currentTarget })}/>}
      <IconButton label={t(`${agent.label} 设置`, `${agent.label} settings`)} icon={expanded ? ChevronDown : ChevronRight}
        aria-controls={detailId} aria-expanded={expanded} onClick={() => setExpanded(value => !value)}/>
    </div>
    {menu && <ActionMenu variant="agent" label={t("智能体操作", "Agent actions")} anchor={menu} onClose={() => setMenu(null)} groups={[items]}
      onAction={item => {
        if (item.id === "open") onLaunch(agent.id);
        else if (item.id === "default") save({ defaultAgent: isDefault ? null : agent.id });
        else write({ openMode: null });
      }}/>}
    {expanded && <div className="agent-row-details" id={detailId}>
      <div><span>{t("执行程序", "Executable")}</span><code>{bin || agent.command}</code></div>
      {agent.chat && <div><span>{t("打开方式", "Open as")}</span><strong>{mode === "chat" ? t("聊天", "Chat") : t("终端", "Terminal")}</strong>
        {prefs.openMode && <button type="button" className="text-btn" disabled={busy} onClick={() => write({ openMode: null })}>
          {t("恢复默认", "Reset to default")}</button>}</div>}
      {choices.some(id => id !== "native") && <div><span>{t("权限", "Permissions")}</span>
        <PermissionPicker label={t(`${agent.label} 权限`, `${agent.label} permissions`)} busy={busy} supported={["inherit", ...choices]}
          value={prefs.permission || "inherit"} inactive={prefs.permission && !caps.includes(prefs.permission) ? prefs.permission : null}
          onChange={id => write({ permission: id === "inherit" ? null : id })}/></div>}
      {codexLimit && (prefs.permission || settings.permission) === "full" && <p>{t("当前平台的 Codex 聊天使用默认权限。完全访问可用于终端。", "Codex chats use default permissions on this platform. Full access is available in the terminal.")}</p>}
      {intent !== effective && choices.some(id => id !== "native") && <p>{t(`此模式使用「${permissionCopy[effective][1]}」。`, `This mode uses “${permissionCopy[effective][2]}”.`)}</p>}
      {!choices.some(id => id !== "native") && <p>{t("权限由此智能体管理。", "This agent manages its own permissions.")}</p>}
    </div>}
  </div>;
}

export function AgentSettings({ state, invoke, refresh, onLaunch }) {
  const t = useLanguage();
  const settings = state.agentSettings;
  const [detected, setDetected] = useState(null);
  const [scanVersion, setScanVersion] = useState(0);
  const [scanning, setScanning] = useState(true);
  const [scanError, setScanError] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [pendingMode, setPendingMode] = useState(null);
  const [installation, setInstallation] = useState(null);
  const [logProvider, setLogProvider] = useState(null);
  const [starting, setStarting] = useState(new Set());
  const installedHeading = useRef(null);
  const scan = () => setScanVersion(version => version + 1);
  useEffect(() => {
    let active = true;
    setScanning(true);
    setScanError("");
    invoke("detectAgents").then(async rows => {
      if (!active) return;
      setDetected(new Map(rows.map(row => [row.provider, row])));
      const providers = rows.filter(row => row.bin && agentUpdater(row.provider)).map(row => row.provider);
      await invoke("checkAgentVersions", { providers, force: scanVersion > 0 });
      if (active) await refresh();
    }).catch(e => { if (active) setScanError(errorText(e)); })
      .finally(() => { if (active) setScanning(false); });
    return () => { active = false; };
  }, [invoke, refresh, scanVersion]);
  async function save(patch) {
    if (!patch.provider && patch.openMode) setPendingMode(patch.openMode);
    setBusy(true);
    setError("");
    try { await invoke("setAgentSettings", patch); await refresh(); }
    catch (e) { setError(errorText(e)); }
    finally { setPendingMode(null); setBusy(false); }
  }
  function reveal() {
    installedHeading.current?.focus({ preventScroll: true });
    installedHeading.current?.scrollIntoView({ block: "start" });
  }
  const installed = detected && agentCatalog.filter(agent => detected.get(agent.id)?.bin);
  const missing = detected && agentCatalog.filter(agent => !detected.get(agent.id)?.bin);
  const checkingVersions = installed?.some(agent => state.agentVersions?.[agent.command]?.checking);
  async function onUpdate(agent) {
    setStarting(previous => new Set(previous).add(agent.command));
    setError("");
    try { await invoke("manageAgentInstallation", {provider:agent.id, action:"update"}); await refresh(); }
    catch (e) { setError(errorText(e)); }
    finally { setStarting(previous => { const next = new Set(previous); next.delete(agent.command); return next; }); }
  }
  async function guide(provider) {
    try { await invoke("agentOpenGuide", { provider }); } catch (e) { setError(errorText(e)); }
  }
  const logAgent = agentUpdater(logProvider);
  const row = agent => <AgentRow key={agent.id} {...{agent, settings, save, busy, onUpdate, onLaunch, guide}} {...detected.get(agent.id)}
    onInstall={setInstallation} showLog={setLogProvider} version={!scanning && !scanError && state.agentVersions?.[agent.command]}
    updateJob={state.agentUpdates?.[agent.command]} startingUpdate={starting.has(agent.command)}
    codexFullChat={state.permissionModes?.codex?.includes("full")}/>;
  return <div className="page-scroll"><article className="settings-page agents-page">
    <header className="settings-heading"><h1>{t("代理", "Agents")}</h1><p>{t("管理代理、默认项与命令", "Manage agents, defaults and commands.")}</p></header>
    {error && <div className="agent-settings-error"><Notice>{error}</Notice></div>}
    {settings && <>
      <AgentSurfaceChoices value={pendingMode || settings.openMode} busy={busy} onChange={openMode => save({ openMode })} reveal={reveal}/>
      <ClaudeGatewaySettings accounts={state.accounts} invoke={invoke} refresh={refresh}/>
      <section>
        <header className="agents-section-heading"><h2>{t("新智能体", "New agents")}</h2>
          <p>{t("这台电脑上新代理的默认设置", "Defaults for new agents on this computer.")}</p></header>
        <div className="agents-card agent-default-permissions">
          <div><strong>{t("权限", "Permissions")}</strong>
            <PermissionPicker label={t("权限", "Permissions")} supported={globalChoices} value={settings.permission} busy={busy}
              onChange={permission => save({ permission })}/></div>
          <p>{t("每个智能体无需询问即可执行的操作。你可以在下方为单个智能体单独设置。", "Choose what agents may do without asking. You can change an individual agent below.")}</p>
          {settings.permission === "auto" && <div className="agent-fallback"><span>{t("不支持「替我批准」的智能体", "Agents without automatic approval")}</span>
            <PermissionPicker label={t("其他智能体的权限", "Permissions for other agents")} supported={["full","native"]}
              value={sharedFallback(settings)} busy={busy} onChange={autoFallback => save({ autoFallback })}/></div>}
        </div>
        <label className="agents-card usage-limit-setting"><span>{t("订阅额度重置后自动继续聊天","Automatically continue chats when usage limits reset")}</span>
          <input type="checkbox" checked={settings.autoContinueUsageLimits !== false} disabled={busy}
            onChange={e => save({autoContinueUsageLimits:e.target.checked})}/></label>
      </section>
      <section>
        <header className="agents-list-heading"><h2 ref={installedHeading} tabIndex={-1}>{t("已安装", "Installed")}</h2>
          {installed && <span className="agent-count">{t(`${installed.length} 已检测`, `${installed.length} detected`)}</span>}
          <Button icon={RefreshCw} busy={scanning || checkingVersions} onClick={scan}>{t("刷新", "Refresh")}</Button>
        </header>
        <Notice>{scanError}</Notice>
        <div className="agents-card agent-list" aria-busy={scanning}>
          {installed?.map(row)}
          {!installed?.length && <p>{!detected && scanning ? t("正在检测本机智能体…", "Checking installed agents…") : detected
            ? t("尚未检测到智能体。可以从下方列表安装，然后刷新。", "No agents detected. Install a CLI below, then refresh.")
            : t("请刷新以重新检测本机智能体。", "Refresh to scan for local agents.")}</p>}
        </div>
      </section>
      {!!missing?.length && <section>
        <header className="agents-list-heading"><h2>{t("未安装", "Not installed")}</h2><span className="agent-count">{missing.length}</span></header>
        <div className="agents-card agent-list">{missing.map(row)}</div>
      </section>}
    </>}
    {installation && <AgentInstallation provider={installation} invoke={invoke} onClose={() => setInstallation(null)} onExit={scan}/>}
    {logAgent && state.agentUpdates?.[logAgent.command] && <AgentUpdateLog agent={logAgent} job={state.agentUpdates[logAgent.command]}
      invoke={invoke} onClose={() => setLogProvider(null)}/>}
  </article></div>;
}
