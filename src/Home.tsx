import type { ChatDraft, InstalledAgents, PickId } from "./model.ts";
import { useState } from "react";
import { BotMessageSquare } from "lucide-react";
import { Button, Notice, ProviderIcon } from "./ui";
import { useLanguage } from "./preferences";
import { Composer, type ComposerBindings } from "./Composer";


interface AgentPickerProps {
  installed: InstalledAgents;
  launch: PickId;
  manage: () => void;
  preparing: boolean;
}
interface HomeProps extends ComposerBindings, Pick<AgentPickerProps, "installed" | "preparing"> {
  draft?: ChatDraft | null;
  onBusyChange: (busy: boolean) => void;
  onSent: PickId;
  launchProvider: PickId;
  manageAgents: () => void;
  openBotSettings: PickId;
}

function AgentPicker({ installed, launch, manage, preparing }: AgentPickerProps) {
  const t = useLanguage();
  const { agents, loading, error, retry } = installed;
  const [opening, setOpening] = useState<string | null>(null);
  async function open(provider: string) {
    setOpening(provider);
    try { await launch(provider); } finally { setOpening(null); }
  }
  return <>
    <p className="home-description" role="status">{loading ? t("正在检测本机智能体…", "Finding local agents…")
      : agents.length ? t("使用智能体当前的本机登录开始对话。", "Start with the agent’s current local sign-in.")
      : !error && t("暂未检测到已启用的智能体。可以在设置中安装或启用。", "No enabled agents found. Install or enable one in Settings.")}</p>
    <div className="home-agent-list">{agents.map(agent =>
      <Button key={agent.id} disabled={Boolean(opening) || preparing} busy={agent.id === opening} onClick={() => open(agent.id)}>
        <ProviderIcon provider={agent.id} size="small"/>{agent.label}
      </Button>)}</div>
    <Notice>{error}</Notice>
    {error && <Button onClick={retry}>{t("重新检测", "Scan again")}</Button>}
    <button className="text-btn subtle" type="button" onClick={manage}>{t("管理智能体", "Manage agents")}</button>
  </>;
}

export function Home({ state, invoke, draft, members, firstProject, installed, onBusyChange, preparing,
  onSent, onNewDraft, sourceControl, onDraftFiles, launchProvider, manageAgents, openBotSettings }: HomeProps) {
  const t = useLanguage();
  const project = state.projects.find(p => p.id === firstProject?.projectId);
  const bot = members[0];
  const group = draft?.kind === "group";
  const account = state.accounts.find((a) => a.id === bot?.accountId);
  let heading = t("选择智能体", "Choose an agent");
  if (group) heading = draft.name || t("新群聊", "New group chat");
  else if (draft) {
    if (!bot) heading = t("此 Bot 已归档", "This bot is archived");
    else if (draft.sideBotId) heading = bot.name;
    else if (project) heading = t(`你想让我们在 ${project.name} 中构建什么？`, `What should we build in ${project.name}?`);
    else heading = t("有什么需要帮忙？", "What can we help you with?");
  }
  return (
    <div className={draft ? "home home-draft" : "home"}>
      <div className="home-stack">
        <div className="home-heading">
          {account && !group
            ? <ProviderIcon provider={account.provider} size="large" />
            : <BotMessageSquare className="home-mark" size={47} strokeWidth={1.35} aria-hidden="true"/>}
          <h1>{heading}</h1>
        </div>
        {draft?.sideBotId && bot?.paused ? (
          <div className="archived-composer">
            <span>{t("此 Bot 已暂停", "This bot is paused")}</span>
            <Button onClick={() => openBotSettings(bot.id)}>{t("Bot 设置", "Bot settings")}</Button>
          </div>
        ) : draft ? (
          <Composer
            key={draft.legacyHome ? "home:" + draft.members[0] : draft.id}
            state={state}
            members={members}
            draft={draft}
            firstProject={firstProject}
            invoke={invoke}
            onSent={onSent}
            onNewDraft={onNewDraft}
            sourceControl={sourceControl}
            onDraftFiles={onDraftFiles}
            onBusyChange={onBusyChange}
          />
        ) : (
          <AgentPicker installed={installed} preparing={preparing} launch={launchProvider} manage={manageAgents}/>
        )}
        {group && <div className="empty-member-strip">{members.map(member =>
          <span key={member.id}><ProviderIcon size="small"
            provider={state.accounts.find(a => a.id === member.accountId)?.provider} />{member.name}</span>)}</div>}
      </div>
    </div>
  );
}
