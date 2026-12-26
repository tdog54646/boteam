import type { Account, Bot, CommandResult, Invoke, SettingsNavigationProps } from "./model.ts";
import React, { useCallback, useState } from "react";
import { RefreshCw } from "lucide-react";
import { Channels } from "./Channels";
import { useLanguage } from "./preferences";
import { accountLabel, Button, Notice, providerName, Select } from "./ui";
import { useNativeCatalog } from "./useNativeCatalog";

interface NativeCatalogProps {
  page: string;
  bot: Bot;
  account?: Account;
  folder?: {path: string, primary?: boolean, projectId: string};
  invoke: Invoke;
  botHome?: boolean;
}
type CatalogData = Partial<CommandResult<"composerActions"> & CommandResult<"slashInfo">>;

function SettingsPage({ title, detail, children }: {title: string, detail: string, children: React.ReactNode}) {
  return <div className="page-scroll"><article className="settings-page">
    <header className="settings-heading"><h1>{title}</h1><p>{detail}</p></header>
    {children}
  </article></div>;
}

export function NativeCatalog({ page, bot, account, folder, invoke, botHome = false }: NativeCatalogProps) {
  const t = useLanguage();
  const mcp = page === "mcp";
  const folderPath = folder?.path;
  const projectId = folder?.projectId;
  const explicitFolder = folder?.primary ? undefined : folderPath;
  const binding = JSON.stringify([page, bot.id, bot.cwd, bot.model, bot.effort, account?.id,
    account?.status, account?.bindingRevision, account?.bin, account?.source, account?.cwd,
    account?.identity, account?.plan, account?.model, projectId, folderPath, botHome]);
  const supported = !mcp || account?.provider === "codex";
  const enabled = supported && account?.status === "ready";
  const query = useCallback((force: boolean) => {
    const scope = { botId: bot.id, ...(botHome && {catalogBotHome:true}), ...(projectId && { catalogProject: { projectId, folder: explicitFolder } }) };
    return mcp ? invoke("slashInfo", { ...scope, name: "mcp" }) : invoke("composerActions", { ...scope, refresh: force });
  }, [invoke, mcp, bot.id, projectId, explicitFolder, botHome]);
  const { data, pending, error, retry } = useNativeCatalog<CatalogData>({ id: binding, binding, enabled, query, refreshOnEntry: true });
  const catalog = [...(data?.extensions || []), ...(data?.activePlugins || [])];
  const items = catalog.filter(item => page === "skills" ? item.kind === "skill" : page !== "tools" || item.kind !== "skill");
  const titles: Record<string, string> = {mcp:t("服务器状态","Server status"), tools:t("可用插件与应用","Available plugins and apps"),
    skills:t("可用技能","Available skills"), extensions:t("可用插件与技能","Available plugins and skills")};
  return <section>
    <div className="settings-section-heading">
      <h2>{titles[page]}</h2>
      {enabled && <Button icon={RefreshCw} busy={pending} onClick={retry}>{t("刷新", "Refresh")}</Button>}
    </div>
    <div className="settings-group" aria-busy={pending}>
      {!supported ? <p className="settings-empty">{t("此原生工具未提供 MCP 服务器状态查询。", "This CLI does not expose MCP server status.")}</p>
        : !enabled ? <p className="settings-empty">{account?.reason || t("请先在该智能体的 CLI 中登录。", "Sign in using this agent’s CLI first.")}</p>
        : <>
          {error && <Notice>{error}</Notice>}
          {pending && !data && <p className="settings-empty" role="status">{t("正在读取原生配置…", "Reading CLI configuration…")}</p>}
          {data?.note && <p className="settings-empty" role="status">{data.note}</p>}
          {mcp && data?.lines?.map((line, index) =>
            <div className="settings-row" key={index}><div className="row-copy">{line}</div></div>)}
          {!mcp && items.map(item => <div className="settings-row" key={item.id}>
            <div className="row-copy"><strong>{item.label}</strong>{item.description && <small>{item.description}</small>}</div>
            <small>{item.kind === "skill" ? t("技能", "Skill") : item.kind === "app" ? t("应用", "App") : t("插件", "Plugin")}</small>
          </div>)}
          {data && !error && !pending && (mcp ? !data.lines?.length : !items.length) &&
            <p className="settings-empty">{mcp ? t("此目录没有 MCP 服务器。", "No MCP servers in this directory.")
              : page === "skills" ? t("未检测到技能。","No skills found.") : page === "tools" ? t("未检测到插件或应用。","No plugins or apps found.")
              : t("原生工具未返回可用的插件或技能。", "The CLI returned no plugins or skills.")}</p>}
        </>}
    </div>
  </section>;
}

function CatalogPage({ page, state, invoke, select }: Omit<SettingsNavigationProps, "refresh" | "open">) {
  const t = useLanguage();
  const [botId, setBotId] = useState("");
  const [folderKey, setFolderKey] = useState("");
  const bots = state.bots.filter(bot => !bot.archived);
  const bot = bots.find(item => item.id === botId) || bots[0];
  const account = state.accounts.find(item => item.id === bot?.accountId);
  const folders = state.projects.flatMap(p => {
    const primary = p.folders[0];
    if (!primary) return [];
    return [
      { key: p.id, projectId: p.id, path: primary, primary: true,
        label: p.folders.length > 1 ? p.name + " · " + t("默认目录", "Default directory") : p.name },
      ...(p.folders.length > 1 ? p.folders.map(path => ({
        key: JSON.stringify([p.id, path]), projectId: p.id, path, label: p.name + " · " + path,
      })) : []),
    ];
  });
  const folder = folders.find(item => item.key === folderKey);
  const mcp = page === "mcp";
  return <SettingsPage title={mcp ? t("MCP 服务器", "MCP servers") : t("插件与技能", "Plugins and skills")}
    detail={mcp ? t("查看所选 Bot 和工作目录的 MCP 连接状态。", "Check MCP connections for a bot and working directory.")
      : t("查看所选 Bot 在工作目录中可用的插件、应用和技能。", "See the plugins, apps and skills available to a bot in its working directory.")}>
    {page === "extensions" && <div className="settings-row">
      <div className="row-copy"><strong>{t("工作台插件", "Workbench plugins")}</strong>
        <small>{t("下载插件、管理本机安装和会话权限。", "Download plugins and manage local installations and chat permissions.")}</small></div>
      <Button onClick={() => select("plugins")}>{t("打开插件页", "Open plugins")}</Button>
    </div>}
    {!bot ? <div className="settings-row"><div className="row-copy">{t("创建 Bot 后可查看原生配置。", "Create a bot to view its CLI configuration.")}</div>
      <Button onClick={() => select("bots")}>{t("Bot 管理", "Manage bots")}</Button></div> : <>
      <section><h2>{t("查询范围", "Scope")}</h2><div className="settings-group">
        <div className="settings-row"><label className="row-copy" htmlFor="catalog-bot"><strong>Bot</strong>
          <small>{providerName(account?.provider)} · {accountLabel(account)}</small></label>
          <Select id="catalog-bot" value={bot.id} onChange={event => setBotId(event.target.value)}>
            {bots.map(item => <option key={item.id} value={item.id}>{item.name} · {accountLabel(state.accounts.find(a => a.id === item.accountId))}</option>)}
          </Select>
        </div>
        <div className="settings-row"><label className="row-copy" htmlFor="catalog-project"><strong>{t("工作目录", "Working directory")}</strong>
          <small>{folder?.path || bot.cwd || account?.cwd || t("BoTeam 默认工作目录", "BoTeam default directory")}</small></label>
          <Select id="catalog-project" value={folder?.key || ""} onChange={event => setFolderKey(event.target.value)}>
            <option value="">{t("Bot 默认目录", "Bot default directory")}</option>
            {folders.map(item => <option key={item.key} value={item.key}>{item.label}</option>)}
          </Select>
        </div>
      </div></section>
      <NativeCatalog page={page} bot={bot} account={account} folder={folder} invoke={invoke}/>
    </>}
  </SettingsPage>;
}

export function IntegrationSettings({ page, state, invoke, open, select, refresh }: SettingsNavigationProps) {
  if (page === "integrations-channels")
    return <Channels inSettings open={open} state={state} invoke={invoke} refreshSnapshot={refresh}/>;
  return <CatalogPage page={page} state={state} invoke={invoke} select={select}/>;
}
