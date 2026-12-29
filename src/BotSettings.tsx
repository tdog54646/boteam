import type { BotBinding, BotConfig, ChannelPlatform, CommandArgs, CommandCall, Labels, PickId, RunCommand, SelectPage, WorkspaceProps } from "./model.ts";
import { hasKey } from "../shared/guards.mts";
import React, { useCallback, useRef, useState } from "react";
import {
  Activity, Blocks, BookOpen, Bot, Brain, Check, ChevronLeft, ChevronRight, Eye, FolderOpen, Hourglass, Laptop,
  MessageSquare, Moon, Pencil, Plug, Share2, Shield, Smile, Trash2, Users, Wrench, type LucideIcon,
} from "lucide-react";
import { channelPlatforms } from "../shared/channel-catalog.mts";
import { agentsById } from "../shared/agent-catalog.mts";
import { BotForm } from "./Bots";
import { BotIdentitySettings } from "./BotIdentitySettings";
import { BotOwnToolsSettings } from "./BotOwnToolsSettings";
import { BotPeerSettings } from "./BotPeerSettings";
import { BotSharing } from "./BotSharing";
import { BotMemoryPage } from "./BotMemoryPage";
import { BotSoulPage } from "./BotSoulPage";
import { BotTidyReview } from "./BotTidyReview";
import { BotMaintenanceHistory } from "./BotMaintenanceResults";
import { BotAvatar } from "./BotAvatar";
import { PlatformIcon, statusLabel } from "./ChannelPlatform";
import { permissionInfo } from "./ComposerActionMenu";
import { NativeCatalog } from "./IntegrationSettings";
import { useNativeCatalog } from "./useNativeCatalog";
import { useLanguage } from "./preferences";
import { Button, errorText, Field, IconButton, Notice, providerName, Select } from "./ui";
import { localManagerProvider } from "../shared/initial-recipients.mts";
import "./bot-settings.css";

export interface BotSettingsProps extends WorkspaceProps, BotBinding {
  select: SelectPage;
  onBack: () => void;
  onOpenChat?: () => void;
  onEdit: () => void;
  onRemove?: () => void;
  onReauthorize?: PickId;
  embedded?: boolean;
  initialSection?: string;
  memoryRunId?: string | null;
  onOpenPlugins?: () => void;
  onOpenProfileFile: (filename: "SOUL.md" | "MEMORY.md") => void;
}
interface RowProps {
  icon?: LucideIcon;
  label: React.ReactNode;
  value?: React.ReactNode;
  open?: () => void;
  children?: React.ReactNode;
}
type ScheduleKind = "lookAround" | "tidyUp";
type ScheduleSetting = Pick<BotConfig[ScheduleKind], "on" | "every"> & Partial<Pick<BotConfig["lookAround"], "focus" | "weekdaysOnly"> & Pick<BotConfig["tidyUp"], "autoLearn">>;
type ConfigureBot = (patch: Omit<CommandArgs<"botConfigure">, "id">) => Promise<boolean>;
type SettingsCommand = "botSetPicture" | "editBot" | "botConfigure" | "botRevealSkills" | "botRunPatrol" | "botRunTidy" | "setDefaultPermission";
interface ScheduleProps extends BotBinding {
  kind: ScheduleKind;
  setting: ScheduleSetting;
  configure: ConfigureBot;
  run: RunCommand<"botRunPatrol" | "botRunTidy">;
  busy: boolean;
  onEditMemory: () => void;
}
interface AccessProps {
  platforms: ChannelPlatform[];
  activeConnectors: string[];
  access: BotConfig["access"];
  configure: ConfigureBot;
  busy: boolean;
}
const stalePeriods = [3, 5, 7, 14] as const;

const pageNames = {
  identity:["名称和头像","Name and picture"], main: ["设置", "Settings"], permission: ["权限", "Permissions"], host: ["电脑", "Computer"],
  lookAround: ["巡视", "Look around"], tidyUp: ["记忆维护", "Memory upkeep"], soul: ["灵魂", "Soul"],
  memory: ["记忆", "Memory"], connectors: ["连接器", "Connectors"], access: ["谁可以提问", "Who can ask"], tools: ["工具", "Tools"],
  collaboration:["协作","Collaboration"], skills:["技能","Skills"], sharing:["分享","Sharing"], agent:["智能体","Agent"],
} satisfies Labels;
type SettingsSection = keyof typeof pageNames;
const frequencies: { [K in ScheduleKind]: [BotConfig[K]["every"], string, string][] } = {
  lookAround: [
    ["every-4h", "每 4 小时", "Every 4 hours"], ["every-2h", "每 2 小时", "Every 2 hours"],
    ["twice-daily", "每天两次", "Twice daily"], ["mornings", "每天早晨", "Every morning"],
  ],
  tidyUp: [["night", "每晚", "Every night"], ["week", "每周", "Every week"]],
};
const accessModes = [
  ["owner", "仅你", "Only you"],
  ["channel", "频道允许的成员", "Channel members with access"],
  ["allowlist", "指定成员", "Specific people"],
] as const satisfies readonly (readonly [BotConfig["access"]["mode"], string, string])[];

function Group({ title, children }: {title?: string, children: React.ReactNode}) {
  return <section className="bot-settings-group">{title && <h2>{title}</h2>}<div className="bot-inset">{children}</div></section>;
}

function OwnSkills({bot,invoke,run}: BotBinding & {run: RunCommand<"botRevealSkills">}) {
  const t = useLanguage();
  const query = useCallback(() => invoke("botOwnSkills",{id:bot.id}),[invoke,bot.id]);
  const key = "bot-skills-" + bot.id;
  const {data,error,pending,retry} = useNativeCatalog<{skills: {folder: string, name: string, loadedBy: string[], description: string}[]}>({id:key,binding:key,enabled:true,query});
  return <Group title={t("此 Bot 的技能","This bot’s skills")}>
    <Row icon={FolderOpen} label={t("显示技能文件夹","Show skills folder")} value="skills/" open={()=>run("botRevealSkills",{id:bot.id})}/>
    {(data?.skills || []).map(skill=><div key={skill.folder} className="bot-option">
      <div className="bot-option-content"><BookOpen size={15}/><span className="bot-option-label">{skill.name}</span>
        {skill.loadedBy.length < 2 && <span className="bot-option-value">{skill.loadedBy.length === 0 ? t("未加载","Not loaded") :
          skill.loadedBy.includes("claude") ? t("仅 Claude","Claude only") : t("通用代理目录","Shared agent directory")}</span>}</div>
      <p className="bot-settings-note">{skill.description}</p>
    </div>)}
    {!error && !pending && !data?.skills.length && <p className="bot-settings-note">{t("把含有 SKILL.md 的技能文件夹放入 skills/。","Add a skill folder containing SKILL.md to skills/.")}</p>}
    {error && <Notice>{error}</Notice>}
    <Button busy={pending} onClick={retry}>{t("重新扫描","Rescan")}</Button>
  </Group>;
}

function Row({ icon: Icon, label, value, open, children }: RowProps) {
  const Tag = open ? "button" : "div";
  return <div className="bot-option">
    <Tag className="bot-option-content" {...(open && { type:"button" as const, onClick:open })}>
      {Icon && <Icon size={15} strokeWidth={1.7} aria-hidden="true"/>}
      <span className="bot-option-label">{label}</span>
      {value && <span className="bot-option-value">{value}</span>}
      {open && !children && <ChevronRight size={14} aria-hidden="true"/>}
    </Tag>
    {children}
  </div>;
}

function Switch({ label, checked, onChange, disabled }: {label: string, checked: boolean, onChange: () => void, disabled: boolean}) {
  return <button type="button" role="switch" aria-checked={Boolean(checked)} aria-label={label}
    className="settings-switch" disabled={disabled} onClick={onChange}><span/></button>;
}

function CollaborationSettings({bot, supported, configure, busy}: {
  bot: BotConfig; supported: boolean; configure: ConfigureBot; busy: boolean;
}) {
  const t = useLanguage();
  const [role,setRole] = useState(bot.publicRole || "");
  const label = t("私聊主动委派", "Proactive delegation in private chats");
  const concurrency = t("每次协作的并行 Worker 上限","Parallel workers per request");
  const codeWork = t("代码工作", "Code work");
  const questions = t("向我提问", "Questions for me");
  return <>
    <Group>
      <Row label={<>{label}<small>{supported
        ? t("默认开启。私聊先发给此 Bot。它可按职责选择成员、咨询或移交工作，也可启动受管 Worker，可能消耗账号额度。群聊单独设置。",
          "On by default. This bot receives your private message first. It can select teammates, ask questions, hand off work or start managed workers. This can use account quotas. Groups have separate settings.")
        : t("此智能体暂不支持发起委派。", "This agent cannot initiate delegation.")}</small></>}>
        <Switch label={label} checked={supported && !!bot.proactiveDelegation} disabled={busy || !supported}
          onChange={() => configure({proactiveDelegation:!bot.proactiveDelegation})}/>
      </Row>
      {supported && <Row label={<>{codeWork}<small>{t(
        "适用于已开启主动委派的会话。你可以在消息中另行指定。",
        "Applies in chats with proactive delegation. You can override it in your message."
      )}</small></>}>
        <Select aria-label={codeWork} disabled={busy} value={bot.codeWork ?? "workers"}
          onChange={e=>configure({codeWork:e.target.value === "self" ? "self" : "workers"})}>
          <option value="workers">{t("优先委派给 Worker","Prefer workers")}</option>
          <option value="self">{t("由此 Bot 亲自处理","Prefer this bot")}</option>
        </Select>
      </Row>}
      <Row label={questions}>
        <Select aria-label={questions} disabled={busy} value={bot.questions ?? "needs-you"}
          onChange={e=>configure({questions:e.target.value === "chat" ? "chat" : "needs-you"})}>
          <option value="needs-you">{t("在事项中跟进","Track in items")}</option>
          <option value="chat">{t("在聊天里提问","Ask in chat")}</option>
        </Select>
      </Row>
      {supported && bot.proactiveDelegation && <Row label={concurrency}>
        <Select aria-label={concurrency} disabled={busy} value={bot.workerConcurrency ?? 4}
          onChange={e=>configure({workerConcurrency:Number(e.target.value)})}>
          {[1,2,3,4].map(n=><option key={n} value={n}>{n}</option>)}
        </Select>
      </Row>}
    </Group>
    <div className="bot-settings-form">
      <Field label={t("公开职责","Public role")} hint={t("项目经理从 SOUL.md 首段读取公开职责（最多 120 字符）。此处仅供旧版委派在没有摘要时使用。请勿填写私人信息或凭据。",
        "Project managers read the first paragraph of SOUL.md (up to 120 characters). Only legacy delegation uses this field when the summary is missing. Omit private information and credentials.")}>
        <input value={role} maxLength={240} disabled={busy} onChange={e=>setRole(e.target.value)}
          placeholder={t("例如，负责导出模块和回归测试", "For example, export features and regression testing")}/>
      </Field>
      <Button disabled={busy || role.trim()===(bot.publicRole || "")} onClick={()=>configure({publicRole:role.trim()})}>
        {t("保存职责","Save role")}
      </Button>
    </div>
  </>;
}

function ScheduleDetails({ bot, kind, setting, configure, run, busy, invoke, onEditMemory }: ScheduleProps) {
  const t = useLanguage();
  const patrol = kind === "lookAround";
  const [focus, setFocus] = useState(setting.focus || "");
  const running = patrol ? bot.patrolRunning : bot.tidyRunning;
  const autoLearn = setting.autoLearn !== false;
  const autoLearnLabel = t("自动提取记忆", "Extract memories automatically");
  return <>
    <p className="bot-settings-note">{patrol
      ? t("巡视默认在工作日的 8、12、16、20 点检查近期工作。需要跟进的事项会出现在主页的「建议」里。",
          "By default, this bot checks recent work at 8 am, noon, 4 pm and 8 pm on weekdays. Follow-ups appear under Suggestions on its home page.")
      : t("开启后，Bot 可在私聊结束时记下明确偏好和项目约定。默认每天凌晨 3 至 4 点整理，睡眠期间错过的任务会在唤醒后补跑。首次检查最近 100 条私聊消息，之后只检查新增消息。群聊和频道不参与。",
          "Bots can save clear preferences and decisions after a private turn. Upkeep runs between 3 and 4 am by default and catches up after sleep. The first pass covers your last 100 private messages, then only new ones. Groups and channels are excluded.")}</p>
    {!patrol && bot.tidyStopped && <p className="bot-settings-note">
      {t("连续 10 次整理失败，已暂停定时维护。请查看最近运行，解决问题后重新开启自动运行。", "Scheduled upkeep paused after 10 consecutive failures. Review recent runs, resolve the issue, then turn automatic runs back on.")}
    </p>}
    <Group title={t("安排", "Schedule")}>
      <Row label={t("自动运行", "Run automatically")}><Switch label={t("自动运行", "Run automatically")} checked={setting.on}
        disabled={busy} onChange={() => configure({ [kind]: { on: !setting.on } })}/></Row>
      <Row label={t("频率", "Frequency")}><Select value={setting.every} aria-label={t("频率", "Frequency")} disabled={busy}
        onChange={e => configure({ [kind]: { every: e.target.value } })}>
        {frequencies[kind].map(([id,zh,en]) => <option key={id} value={id}>{t(zh,en)}</option>)}
      </Select></Row>
      {patrol && <Row label={t("仅工作日", "Weekdays only")}><Switch label={t("仅工作日", "Weekdays only")} checked={!!setting.weekdaysOnly}
        disabled={busy} onChange={() => configure({ lookAround: { weekdaysOnly: !setting.weekdaysOnly } })}/></Row>}
    </Group>
    {!patrol && <Group title={t("记忆", "Memory")}>
      <Row label={<>{autoLearnLabel}<small>{t("适用于私聊、定时和立即运行。关闭后仍会整理已有记忆，并保存你用「请记住」明确指定的内容。",
        "Applies to private turns, scheduled and manual runs. When off, upkeep still organizes memories and saves explicit “Remember that…” requests.")}</small></>}>
        <Switch label={autoLearnLabel} checked={autoLearn} disabled={busy || running}
          onChange={() => configure({ tidyUp: { autoLearn: !autoLearn } })}/>
      </Row>
      <Row label={t("编辑记忆", "Edit memory")} value="MEMORY.md" open={onEditMemory}/>
    </Group>}
    {patrol && <div className="bot-settings-form">
      <Field label={t("关注内容", "Focus")} hint={t("留空使用默认巡视范围。", "Leave blank to use the default scope.")}>
        <input value={focus} maxLength={500} onChange={e => setFocus(e.target.value)}/>
      </Field>
      <Button disabled={busy || focus === (setting.focus || "")} onClick={() => configure({ lookAround: { focus } })}>{t("保存", "Save")}</Button>
    </div>}
    <div className="bot-run-now"><small>{bot.paused ? t("Bot 已暂停", "Bot paused")
      : patrol ? t("巡视只提供建议，不会自动执行。", "The bot suggests follow-ups and waits for you to start them.")
      : t("自动提取的记忆仅用于你与此 Bot 的私聊，可在「最近的整理」中撤销。", "Extracted memories are only used in your private chats with this bot. Undo changes in Recent tidy-ups.")}</small>
      <Button busy={running} disabled={busy || bot.paused} onClick={() => patrol ? run("botRunPatrol", { id: bot.id }) : run("botRunTidy", { id: bot.id })}>
        {running ? t("运行中", "Running") : t("立即运行", "Run now")}
      </Button></div>
    {!patrol && autoLearn && <div className="bot-run-now">
      <small>{t("补查已处理过的私聊，保留原有进度和撤销记录。", "Revisit recent private messages without resetting your progress or undo history.")}</small>
      <Button disabled={busy || running || bot.paused} onClick={() => run("botRunTidy", { id: bot.id, recheck: true })}>
        {t("重新检查最近 100 条", "Recheck last 100")}
      </Button>
    </div>}
    <BotMaintenanceHistory bot={bot} patrol={patrol}/>
    {!patrol && <BotTidyReview key={bot.id} bot={bot} invoke={invoke}/>}
  </>;
}

function AccessSettings({ platforms, activeConnectors, access, configure, busy }: AccessProps) {
  const t = useLanguage();
  const connectors = platforms.filter(p => activeConnectors.includes(p.id));
  const [channel, setChannel] = useState(connectors[0]?.id || "");
  const [sender, setSender] = useState("");
  const selectedChannel = connectors.find(p => p.id === channel)?.id || connectors[0]?.id || "";
  const members = access.members || [];
  function setMembers(next: BotConfig["access"]["members"]) { return configure({ access: { ...access, members: next } }); }
  return <>
    <Group title={t("允许向此 Bot 发送消息的人", "People who can message this bot")}>
      {accessModes.map(([mode, zh, en]) => <div className="bot-option" key={mode}>
        <button type="button" className="bot-option-content" aria-pressed={access.mode === mode} disabled={busy}
          onClick={() => configure({ access: { ...access, mode } })}>
          <span className="bot-option-label">{t(zh,en)}</span>{access.mode === mode && <Check size={15}/>}
        </button></div>)}
    </Group>
    {access.mode === "allowlist" && <>
      <Group title={t("指定成员", "Specific people")}>
        {members.map(member => <Row key={JSON.stringify(member)} label={member.sender}
          value={platforms.find(p => p.id === member.channel)?.name || member.channel}>
          <Button disabled={busy} onClick={() => setMembers(members.filter(m => m.channel !== member.channel || m.sender !== member.sender))}>
            {t("移除", "Remove")}</Button>
        </Row>)}
        {!members.length && <p className="bot-settings-note">{t("尚未添加成员", "No people added yet")}</p>}
      </Group>
      {selectedChannel ? <form className="bot-settings-form" onSubmit={async e => {
        e.preventDefault();
        if (await setMembers([...members, { channel: selectedChannel, sender: sender.trim() }])) setSender("");
      }}>
        <Field label={t("频道", "Channel")}><Select value={selectedChannel} onChange={e => setChannel(e.target.value)}>
          {connectors.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
        </Select></Field>
        <Field label={t("发送者 ID", "Sender ID")}><input value={sender} maxLength={1024} onChange={e => setSender(e.target.value)}/></Field>
        <Button type="submit" disabled={busy || !sender.trim() || members.length >= 200 || members.some(m => m.channel === selectedChannel && m.sender === sender.trim())}>
          {t("添加成员", "Add person")}</Button>
      </form> : <p className="bot-settings-note">{t("先为此 Bot 启用频道连接器，即可添加该频道的成员。", "Enable a channel connector for this bot to add people from that channel.")}</p>}
    </>}
  </>;
}

function BotSettingsView({ bot, state, invoke, refresh, select, onBack, onOpenChat, onEdit, onRemove, onReauthorize, embedded, initialSection, memoryRunId, onOpenProfileFile, onOpenPlugins }: BotSettingsProps) {
  const t = useLanguage();
  const [section, setSection] = useState<SettingsSection>(initialSection && hasKey(pageNames, initialSection) ? initialSection : "main");
  const scroller = useRef<HTMLDivElement>(null);
  const requestedChange = useRef<string | null | undefined>(memoryRunId);
  const lock = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const account = state.accounts.find(a => a.id === bot.accountId);
  const provider = account?.provider || bot.provider || "";
  const delegationSupported = localManagerProvider(account);
  const permission = state.botPermissionDefaults?.find(p => p.botId === bot.id)?.permission ?? null;
  const inherited = t("与聊天相同", "Same as chats");
  const access = bot.access || { mode: "owner", members: [] };
  const lookAround = bot.lookAround || { on: false, every: "every-4h" };
  const tidyUp = bot.tidyUp || { on: false, every: "night" };
  const local = /Mac/i.test(navigator.platform) ? t("本地 Mac", "Local Mac") : /Win/i.test(navigator.platform)
    ? t("本地 Windows 电脑", "Local Windows PC") : t("本地电脑", "Local computer");
  const connectors = bot.connectors || [];
  const platforms = channelPlatforms(state.channels);
  const boundChannels = (state.channels || []).filter(c => c.configured && c.botId === bot.id);
  const activeConnectors = boundChannels.filter(c => connectors.includes(c.id)).map(c => c.id);
  const patrolSupported = provider === "claude" || provider === "codex";
  function goto(next: SettingsSection) {
    requestedChange.current = null;
    setError("");
    setSection(next);
    scroller.current?.scrollTo(0, 0);
  }
  async function run(...call: CommandCall<SettingsCommand>) {
    if (lock.current) return false;
    lock.current = true;
    setBusy(true);
    setError("");
    try { await invoke(...call); await refresh(); return true; }
    catch (err) { setError(errorText(err)); return false; }
    finally { lock.current = false; setBusy(false); }
  }
  const configure = (patch: Omit<CommandArgs<"botConfigure">, "id">) => run("botConfigure", { id: bot.id, ...patch });
  const label = (id: SettingsSection) => t(...pageNames[id]);
  const scheduleValue = (kind: ScheduleKind, setting: ScheduleSetting) => {
    const option = frequencies[kind].find(([id]) => id === setting.every);
    return option ? t(option[1], option[2]) : "";
  };
  const accessLabel = accessModes.find(([mode]) => mode === access.mode) || accessModes[0];
  const profile = section === "soul" || section === "memory";
  return <div className={"page-scroll bot-settings-scroll" + (embedded ? " embedded" : "") + (profile ? " bot-profile-page" : "")} ref={scroller}><article className="settings-page bot-settings" aria-label={bot.name + " · " + label(section)}>
    <header className="bot-settings-crumb">
      <IconButton icon={ChevronLeft} label={t("返回", "Back")} onClick={section === "main" ? onBack : () => goto("main")}/>
      {section === "main" ? <span>{bot.name}</span> : <button type="button" onClick={() => goto("main")}>{bot.name}</button>}
      {profile && <><span aria-hidden="true">/</span><button type="button" onClick={() => goto("main")}>{label("main")}</button></>}
      <span aria-hidden="true">/</span><h1>{label(section)}</h1>
    </header>
    <Notice>{error}</Notice>
    {section === "identity" && <BotIdentitySettings key={bot.id} {...{bot,run,busy}}/>}
    {section === "main" && <>
      <div className="bot-profile-tile">
        <button className="bot-profile-name" type="button" onClick={() => goto("identity")} title={label("identity")}>
          <BotAvatar bot={bot} size={34}/><strong>{bot.name}</strong><Pencil size={13} aria-hidden="true"/>
        </button>
        {onOpenChat && <IconButton icon={MessageSquare} label={t("打开 Bot 专属会话", "Open bot home chat")}
          disabled={!bot.homeChatId && (!agentsById[provider]?.chat || state.agentSettings?.agents?.[provider]?.enabled === false)}
          onClick={onOpenChat}/>}
        <IconButton icon={Share2} label={t("分享 Bot", "Share bot")} onClick={() => goto("sharing")}/>
      </div>
      <Group title={t("智能体", "Agent")}>
        <Row icon={Bot} label={label("agent")} value={account?.gatewayUrl ? t("远程 Claude","Remote Claude")+" · "+account.name : providerName(provider)} open={() => goto("agent")}/>
        <Row icon={Shield} label={label("permission")} value={permission ? permissionInfo(permission, provider, t).title : inherited} open={() => goto("permission")}/>
        <Row icon={Users} label={label("collaboration")} open={() => goto("collaboration")}
          value={delegationSupported && bot.proactiveDelegation ? t("主动委派", "Proactive delegation") : undefined}/>
        <Row icon={Laptop} label={label("host")} value={local} open={() => goto("host")}/>
        <Row icon={Activity} label={bot.paused ? t("已暂停", "Paused") : t("已启用", "Enabled")}>
          <Switch label={t("启用 Bot", "Enable bot")} checked={!bot.paused} disabled={busy} onChange={() => configure({ paused: !bot.paused })}/>
        </Row>
      </Group>
      <Group title={t("计划", "Schedule")}>
        {patrolSupported && <Row icon={Eye} label={label("lookAround")} value={scheduleValue("lookAround",lookAround)} open={() => goto("lookAround")}>
          <Switch label={label("lookAround")} checked={lookAround.on} disabled={busy} onChange={() => configure({ lookAround: { on: !lookAround.on } })}/>
        </Row>}
        <Row icon={Moon} label={label("tidyUp")} value={scheduleValue("tidyUp",tidyUp)} open={() => goto("tidyUp")}>
          <Switch label={label("tidyUp")} checked={tidyUp.on} disabled={busy} onChange={() => configure({ tidyUp: { on: !tidyUp.on } })}/>
        </Row>
      </Group>
      <Group title={t("事项", "Items")}>
        <Row icon={Hourglass} label={t("多久算长期无活动", "Mark inactive after")}>
          <Select aria-label={t("多久算长期无活动", "Mark inactive after")} value={bot.itemsStale ?? 5} disabled={busy}
            onChange={e => {
              const period = e.target.value === "never" ? "never" : stalePeriods.find(days => String(days) === e.target.value);
              if (period != null) configure({itemsStale: period});
            }}>
            {stalePeriods.map(days => <option value={days} key={days}>{t(days + " 天", days + " days")}</option>)}
            <option value="never">{t("永不", "Never")}</option>
          </Select>
        </Row>
      </Group>
      <Group title={t("灵魂与记忆", "Soul and memory")}>
        <Row icon={Smile} label={label("soul")} open={() => goto("soul")}/>
        <Row icon={Brain} label={label("memory")} value={t("1 个文件", "1 file")} open={() => goto("memory")}/>
      </Group>
      <Group title={t("访问权限", "Access")}>
        <Row icon={Plug} label={label("connectors")} value={activeConnectors.length ? String(activeConnectors.length) : t("无", "None")} open={() => goto("connectors")}/>
        <Row icon={Users} label={label("access")} value={t(accessLabel[1], accessLabel[2])} open={() => goto("access")}/>
        {onOpenPlugins && <Row icon={Blocks} label={t("工作台插件", "Workbench plugins")} open={onOpenPlugins}/>}
        <Row icon={Wrench} label={label("tools")} open={() => goto("tools")}/>
        <Row icon={BookOpen} label={label("skills")} open={() => goto("skills")}/>
      </Group>
      <Group><Row icon={Share2} label={label("sharing")} open={() => goto("sharing")}/></Group>
      <Group title={t("通知","Notifications")}>
        {([
          ["muted", t("静音通知","Mute notifications")],
          ["approval", t("需要权限","Approval needed")],
          ["completed", t("任务完成","Task completed")],
          ["failed", t("无法完成","Task failed")],
        ] as const).map(([key,title]) => {
          const checked = bot.notifications?.[key] ?? (key !== "muted");
          return <Row key={key} label={<>{title}{key === "muted" && <small>{t("静音时仍显示未读圆点。","Unread dots stay visible while muted.")}</small>}</>}>
            <Switch label={title} checked={checked} disabled={busy} onChange={() => configure({notifications:{[key]:!checked}})}/>
          </Row>;
        })}
      </Group>
      {onRemove && <button type="button" className="bot-remove" onClick={onRemove}><Trash2 size={15}/>{t("删除 Bot…","Delete bot…")}</button>}
    </>}
    {section === "collaboration" && <CollaborationSettings key={bot.id} bot={bot}
      supported={delegationSupported} configure={configure} busy={busy}/>}
    {section === "agent" && <BotForm initial={bot} accounts={state.accounts} agentSettings={state.agentSettings} invoke={invoke}
      manageAgents={() => select("local-accounts")} reauthorize={onReauthorize || onEdit} onCancel={() => goto("main")}
      onDone={async () => { await refresh(); goto("main"); }}/>}
    {section === "permission" && <Group title={t("Bot 默认权限", "Bot defaults")}>
      {[null, ...(state.permissionModes?.[provider] || [])].map(mode =>
        <div className="bot-option" key={mode || "inherit"}><button type="button" className="bot-option-content"
          aria-pressed={permission === mode} disabled={busy} onClick={() => run("setDefaultPermission", { botId:bot.id, permission:mode, expected:permission })}>
          <span className="bot-option-label">{mode ? permissionInfo(mode, provider, t).title : inherited}
            <small>{mode ? permissionInfo(mode, provider, t).detail : t("沿用会话的智能体默认权限。", "Follow the agent’s default chat permissions.")}</small></span>
          {permission === mode && <Check size={15}/>}
        </button></div>)}
    </Group>}
    {section === "host" && <><Group title={local}>
      <Row icon={FolderOpen} label={t("Bot 专属目录", "Bot home directory")} value={bot.homePath}/>
      <Row icon={FolderOpen} label={t("原有会话的备用工作目录", "Fallback directory for existing chats")} value={bot.cwd || t("默认", "Default")} open={() => goto("agent")}/>
    </Group><BotPeerSettings invoke={invoke}/></>}
    {(section === "lookAround" || section === "tidyUp") && <ScheduleDetails key={section} kind={section}
      setting={section === "lookAround" ? lookAround : tidyUp} bot={bot} configure={configure} run={run} busy={busy} invoke={invoke}
      onEditMemory={() => goto("memory")}/>}
    {section === "soul" && <BotSoulPage bot={bot} invoke={invoke} onOpenFile={() => onOpenProfileFile("SOUL.md")}/>}
    {section === "memory" && <BotMemoryPage bot={bot} invoke={invoke} memoryRunId={requestedChange.current}
      onOpenFile={() => onOpenProfileFile("MEMORY.md")}/>}
    {section === "connectors" && <>
      <Group title={t("绑定到此 Bot 的频道", "Channels assigned to this bot")}>
        {platforms.filter(p => boundChannels.some(c => c.id === p.id)).map(p => {
          const channel = boundChannels.find(c => c.id === p.id)!;
          const enabled = connectors.includes(p.id);
          return <Row key={p.id} label={<span className="bot-platform"><PlatformIcon id={p.id}/>{p.name}</span>}
            value={statusLabel(channel.status, t)}>
            <Switch label={p.name} checked={enabled} disabled={busy} onChange={() =>
              configure({ connectors: enabled ? connectors.filter(id => id !== p.id) : [...connectors, p.id] })}/>
          </Row>;
        })}
        {!boundChannels.length && <p className="bot-settings-note">{t("尚未给此 Bot 绑定频道。", "No channels are assigned to this bot.")}</p>}
      </Group>
      <Button onClick={() => select("integrations-channels")}>{t("配置频道", "Configure channels")}</Button>
    </>}
    {section === "access" && <AccessSettings platforms={platforms} activeConnectors={activeConnectors} access={access} configure={configure} busy={busy}/>}
    {section === "tools" && <>
      {["claude","codex","antigravity"].includes(provider) && <BotOwnToolsSettings bot={bot} invoke={invoke}/>}
      <NativeCatalog botHome page="tools" bot={bot} account={account} invoke={invoke}/>
      {provider === "codex" && <NativeCatalog botHome page="mcp" bot={bot} account={account} invoke={invoke}/>}
    </>}
    {section === "skills" && <>
      <OwnSkills bot={bot} invoke={invoke} run={run}/>
      <NativeCatalog botHome page="skills" bot={bot} account={account} invoke={invoke}/>
    </>}
    {section === "sharing" && <BotSharing key={bot.id} bot={bot} provider={provider} invoke={invoke}/>}
  </article></div>;
}

export function BotSettings(props: BotSettingsProps) {
  return props.bot ? <BotSettingsView key={props.bot.id + "/" + (props.initialSection || "main")} {...props}/> : null;
}
