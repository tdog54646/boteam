import type { Bot, Channel, ChannelBinding, ChannelCall, CommandResult, Invoke, LocalePair, PickId, Refresh, RendererState } from "./model.ts";
import { invokeChannel } from "./channelPairing";
import { platformType, type ChannelCredentials } from "../shared/channel-catalog.mts";
import { availableBots } from "./agentAvailability";
import { requestSequence } from "./requestSequence";
import React, { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { RotateCw, X } from "lucide-react";
import { channelBotRestriction, PlatformIcon, statusLabel } from "./ChannelPlatform";
import { ChannelAccessSettings } from "./ChannelAccessSettings";
import { permissionInfo, permissionLabel } from "./ComposerActionMenu";
import { permissionCapability, permissionModesForCatalog } from "../shared/permission-modes.mts";
import { useNativeCatalog } from "./useNativeCatalog";
import { useLanguage } from "./preferences";
import { IconButton, Notice, Spinner, errorText, providerName } from "./ui";
import "./channel-setup.css";

interface DialogProps extends ChannelBinding {
  state: RendererState;
  initialBotId?: string;
  requestId?: string;
  refreshSnapshot: Refresh;
  onClose: () => void;
  onManageBots: () => void;
  onBotAccess: PickId;
}
type ChannelMethod = "channelSetBot" | "channelSetPermission" | "channelSave" | "channelDisconnect" | "channelOpenGuide" | "channelRemove";
interface ChannelControls {
  action: (...args: ChannelCall<ChannelMethod>) => Promise<boolean>;
  busy: boolean;
}
type PermissionOptions = CommandResult<"channelPermissionOptions">;
type PermissionCatalog = ReturnType<typeof useChannelPermissionOptions>;

const guides: Record<string, {link: LocalePair, steps: LocalePair[]}> = {
  wecom: {
    link: ["打开后台", "Open admin console"],
    steps: [
      ['管理后台 → 左下角“管理工具”', 'Open Management tools in the lower left of the admin console.'],
      ['点击“智能机器人” → “创建机器人” → “手动创建”', 'Choose Intelligent bots → Create bot → Create manually.'],
      ['底部点击“API 模式” → 选择“长连接” → 保存', 'Select API mode → Persistent connection, then save.'],
      ["在下方填写 Bot ID 和 Secret", "Enter the Bot ID and Secret below."],
    ],
  },
  qq: {
    link: ["开放平台", "Open developer portal"],
    steps: [
      ["在 QQ 开放平台创建机器人", "Create a bot in the QQ developer portal."],
      ["在机器人设置页面找到 App ID 和 App Secret", "Find the App ID and App Secret in the bot settings."],
      ["在下方填写 App ID 和 App Secret", "Enter the App ID and App Secret below."],
    ],
  },
  feishu: {
    link: ["创建应用 →", "Create app →"],
    steps: [
      ["在开放平台创建应用", "Create an app in the developer console."],
      ['在应用详情里点击“添加能力” → 添加“机器人”', 'In app details, choose Add capability → Bot.'],
      ['进入“权限管理” → “批量导入”，粘贴权限 JSON 并申请', 'In Permissions, choose Batch import, paste the permissions JSON and apply.'],
      ["选择长连接并订阅 im.message.receive_v1，发布应用", "Choose persistent connection, subscribe to im.message.receive_v1, and publish the app."],
      ['在“凭证与基础信息”中复制 App ID 和 App Secret', 'Copy the App ID and App Secret from Credentials & basic info.'],
    ],
  },
  dingtalk: {
    link: ["创建应用", "Create app"],
    steps: [
      ["在钉钉开放平台创建应用", "Create an app in the DingTalk developer console."],
      ['添加“机器人”能力，启用 Stream 模式', 'Add the bot capability and enable Stream mode.'],
      ["复制 Client ID (AppKey) 和 Client Secret (AppSecret)", "Copy the Client ID (AppKey) and Client Secret (AppSecret)."],
    ],
  },
  telegram: {
    link: ["打开 @BotFather", "Open @BotFather"],
    steps: [
      ["打开 Telegram，搜索 @BotFather 并开始对话", "Open Telegram and start a chat with @BotFather."],
      ["发送 /newbot，设置机器人名称和用户名", "Send /newbot and choose a name and username for the bot."],
      ["BotFather 会返回一个 Bot Token（格式：123456:ABC-DEF...）", "BotFather returns a bot token, such as 123456:ABC-DEF..."],
      ["复制 Bot Token 并粘贴到下方", "Copy the bot token and paste it below."],
    ],
  },
  slack: {
    link: ["打开 Slack 应用后台","Open Slack app settings"],
    steps: [
      ["为此工作区创建一个 Slack 应用，启用 Socket Mode，生成带 connections:write 的 App Token。","Create a Slack app for this workspace, enable Socket Mode, and generate an app token with connections:write."],
      ["启用 App Home 的消息栏。在 OAuth & Permissions 添加 users:read、chat:write、app_mentions:read 和 im:history。","Enable the App Home Messages tab. Add users:read, chat:write, app_mentions:read and im:history under OAuth & Permissions."],
      ["订阅 app_mention 和 message.im。要接收频道后续跟帖，订阅 message.channels 或 message.groups，并添加对应的 channels:history 或 groups:history。","Subscribe to app_mention and message.im. For channel thread replies, also subscribe to message.channels or message.groups with channels:history or groups:history."],
      ["将应用安装到工作区，复制 Bot Token。可填写你的 Slack 成员 ID，允许该身份在“仅本人”模式提问。","Install the app to the workspace and copy its bot token. Enter your Slack member ID to allow it to ask questions in owner-only mode."],
    ],
  },
  discord: {
    link: ["打开开发者后台", "Open Developer Portal"],
    steps: [
      ["在 Discord Developer Portal 创建应用", "Create an application in the Discord Developer Portal."],
      ["添加 Bot，复制 Bot Token，并启用 Message Content Intent", "Add a bot, copy the bot token and enable Message Content Intent."],
      ["邀请 Bot 加入服务器，授予查看频道、发送消息、读取历史和添加反应的权限", "Invite the bot to your server with View Channels, Send Messages, Read Message History and Add Reactions permissions."],
      ["在下方填写 Bot Token，连接后可审批私信配对", "Enter the bot token below. After connecting, approve direct message pairings here."],
    ],
  },
};

// Scopes used by BoTeam's text-message listener and reply API.
const feishuPermissions = JSON.stringify({ scopes: { tenant: [
  "im:message.p2p_msg:readonly", "im:message.group_at_msg:readonly", "im:message:send_as_bot",
], user: [] } }, null, 2);

function CredentialForm({ platform, config, invoke, action, busy, onSaved, onCancel }: ChannelBinding & ChannelControls & {onSaved: () => void, onCancel: (() => void) | null}) {
  const t = useLanguage();
  const { id } = platform;
  const kind = platformType(id);
  const guide = guides[kind];
  const [fields, setFields] = useState<ChannelCredentials>(() => {
    const { id, region, owner } = config?.fields ?? {};
    return { id, region, owner };
  });
  const [copied, setCopied] = useState(false);
  const [guideError, setGuideError] = useState("");
  const labels: Record<string, string> = {
    id: ({ wecom: "Bot ID", dingtalk: "Client ID (AppKey)" } as Record<string, string>)[id] || "App ID",
    secret: ({ slack: "App Token (xapp-)", wecom: "Secret", dingtalk: "Client Secret (AppSecret)" } as Record<string, string>)[kind] || "App Secret",
    token: kind === "slack" ? "Bot Token (xoxb-)" : "Bot Token",
    owner: t("Slack 主人成员 ID（可选）","Slack owner member ID (optional)"),
  };

  async function openGuide() {
    try { await invoke("channelOpenGuide", { id, region: fields.region || "feishu" }); setGuideError(""); }
    catch (err) { setGuideError(errorText(err)); }
  }
  async function copyPermissions() {
    try { await navigator.clipboard.writeText(feishuPermissions); setCopied(true); setGuideError(""); }
    catch (err) { setGuideError(errorText(err)); }
  }
  return <>
    {guide && <div className="channel-guide">
      <h3>{t("设置步骤", "Setup steps")}</h3>
      <ol>{guide.steps.map((step, i) => <li key={i}>{t(...step)}{i === 0 &&
        <button type="button" className="channel-guide-link" onClick={openGuide}>{t(...guide.link)}</button>}
        {id === "feishu" && i === 2 && <button type="button" className="text-btn channel-permission-copy" onClick={copyPermissions}>
          {copied ? t("权限已复制", "Permissions copied") : t("复制权限", "Copy permissions")}</button>}</li>)}</ol>
      <Notice>{guideError}</Notice>
    </div>}
    <form className="channel-credentials" onSubmit={async e => {
      e.preventDefault();
      if (await action("channelSave", { fields })) onSaved();
    }}>
      {platform.fields.map(key => {
        if (key === "region") return <label className="setup-field" key={key}>
          <span>{t("平台", "Platform")}</span>
          <select value={fields.region || "feishu"} onChange={e => setFields({ ...fields, region: e.target.value })}>
            <option value="feishu">Feishu</option><option value="lark">Lark</option>
          </select></label>;
        const storedSecret = config?.configured && key !== "id" && key !== "owner";
        return <label className="setup-field" key={key}><span>{labels[key]} {key !== "owner" && <b aria-hidden="true">*</b>}</span>
          <input aria-label={labels[key]} autoComplete="off" spellCheck={false} type={["id","owner"].includes(key) ? "text" : "password"}
            value={fields[key] || ""} required={!storedSecret && key !== "owner"} maxLength={4000}
            placeholder={storedSecret ? t("已保存，留空以保留", "Saved · leave blank to keep") : "Enter " + labels[key]}
            onChange={e => setFields({ ...fields, [key]: e.target.value })}/></label>;
      })}
      <div className="setup-actions">
        {onCancel && <button className="btn secondary" type="button" onClick={onCancel}>{t("取消", "Cancel")}</button>}
        <button className="btn primary" type="submit" disabled={busy}>{busy && <Spinner size={14}/>}
          {t("连接", "Connect")}</button>
      </div>
    </form>
  </>;
}

function QrSetup({ platform, config, invoke, saved = false, initialBotId }: ChannelBinding & {saved?: boolean, initialBotId?: string}) {
  const t = useLanguage();
  const { id } = platform;
  const [setupId] = useState(() => crypto.randomUUID());
  const [error, setError] = useState("");
  const [requesting, setRequesting] = useState(false);
  const [pin, setPin] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const mounted = useRef(false);
  const [requests] = useState(requestSequence);
  const setup = saved ? config : (config?.setup?.setupId === setupId ? config.setup : null);

  const begin = useCallback(async (refresh: boolean) => {
    const current = requests.begin();
    setRequesting(true); setError(""); setPin("");
    try {
      if (saved) await invoke("channelRefresh", { id });
      else await invoke("channelBeginSetup", { id, setupId, refresh, initialBotId });
    } catch (e) { if (current()) setError(errorText(e)); }
    finally { if (current()) setRequesting(false); }
  }, [id, invoke, saved, setupId, initialBotId, requests]);
  useEffect(() => {
    mounted.current = true;
    if (!saved) begin(false);
    const cancel = () => {
      if (!saved) invoke("channelCancelSetup", { id, setupId }).catch(() => {});
    };
    window.addEventListener("pagehide", cancel);
    return () => {
      mounted.current = false;
      requests.cancel();
      window.removeEventListener("pagehide", cancel);
      cancel();
    };
  }, [id, setupId, saved, invoke, begin, requests]);
  async function sendPin(event: React.FormEvent) {
    event.preventDefault();
    setSubmitting(true); setError("");
    try {
      await invoke("channelPair", { id, ...(saved ? {} : { setupId }), pin });
      if (mounted.current) setPin("");
    } catch (e) { if (mounted.current) setError(errorText(e)); }
    finally { if (mounted.current) setSubmitting(false); }
  }
  const expired = setup?.status === "expired";
  const failed = ["error", "expired"].includes(setup?.status || "") || !!error;
  const waiting = t("等待扫码...", "Waiting for scan…");
  const loading = id === "wechat" ? t("加载二维码中...", "Loading QR code…") : t("WhatsApp 启动中...", "Starting WhatsApp…");
  const scanned = t("已扫码，请在手机上确认...", "Scanned. Confirm on your phone…");
  const hint = id === "wechat" ? t("打开微信扫描下方二维码", "Open WeChat and scan the QR code below")
    : t("打开 WhatsApp → 已连接的设备 → 连接设备 → 扫码", "In WhatsApp, open Linked devices → Link a device, then scan");
  return <div className="setup-qr">
    <p className="setup-qr-hint">{hint}</p>
    {setup?.qr && !failed
      ? <img className="setup-qr-image" src={setup.qr} alt={t("频道配对二维码", "Channel pairing QR code")}/>
      : <div className="setup-qr-placeholder">{failed ? <Notice>{error || setup?.detail || (expired ? t("二维码已过期", "QR code expired") : t("获取二维码失败", "Could not load QR code"))}</Notice> : <Spinner size={24}/>}</div>}
    <div className="setup-qr-status">
      <span role="status">{failed ? t("可以重新获取二维码", "Request a new QR code") : setup?.status === "scanned" ? scanned :
        setup?.status === "pin" ? t("请填写手机上的验证码", "Enter the verification code shown on your phone") : setup?.qr ? waiting : loading}</span>
      <IconButton icon={RotateCw} label={t("刷新二维码", "Refresh QR code")} disabled={requesting}
        onClick={() => begin(true)}/>
    </div>
    {setup?.status === "pin" && <form className="setup-qr-pin" onSubmit={sendPin}><label>{t("手机验证码", "Phone verification code")}
      <input required pattern="[0-9]{4,12}" inputMode="numeric" autoComplete="one-time-code" value={pin}
        onChange={e => setPin(e.target.value)}/></label>
      <button type="submit" className="btn primary" disabled={submitting}>{t("确认", "Confirm")}</button></form>}
  </div>;
}

const pendingPermissionReads = new Map<string, Promise<PermissionOptions>>();

export function useChannelPermissionOptions(config: Channel | undefined, state: RendererState, invoke: Invoke) {
  const bot = state.bots.find(b => b.id === config?.botId && !b.archived);
  const account = state.accounts.find(a => a.id === bot?.accountId);
  const id = config?.id, permissionRevision = config?.permissionRevision;
  const botId = bot?.id;
  const enabled = Boolean(bot && account?.status === "ready" && state.permissionModes?.[account.provider]?.some(permissionCapability));
  const binding = JSON.stringify(["channel-permissions", id, botId, permissionRevision, account?.id,
    account?.provider, account?.identity, account?.bindingRevision, account?.status, bot?.cwd, bot?.model, bot?.effort]);
  const query = useCallback((refresh: boolean) => {
    if (!id || !botId) throw new Error("Channel binding is unavailable");
    const pending = pendingPermissionReads.get(binding);
    if (pending) return pending;
    const request = invoke("channelPermissionOptions", { id, botId, refresh })
      .finally(() => pendingPermissionReads.delete(binding));
    pendingPermissionReads.set(binding, request);
    return request;
  }, [invoke, id, botId, binding]);
  const result = useNativeCatalog({ id: "channel-permissions:" + id, binding, enabled, query });
  return { ...result, botId, data: result.data?.revision === permissionRevision ? result.data : null };
}

function ChannelPermission({ config, state, bot, catalog, action, busy, switching }: ChannelControls & {config: Channel, state: RendererState, bot?: Bot, catalog: PermissionCatalog, switching: boolean}) {
  const t = useLanguage();
  const account = state.accounts.find(a => a.id === bot?.accountId);
  const provider = account?.provider || "";
  const permission = switching ? "default" : config.permission;
  const { permissionRevision } = config;
  const read = !switching && catalog.botId === bot?.id ? catalog : null;
  const baseModes = state.permissionModes?.[provider] || ["default"];
  const catalogModes = read?.data?.modes;
  const modes = catalogModes ? baseModes.filter(mode => mode === permission || catalogModes.includes(mode))
    : permissionModesForCatalog(baseModes, account?.status === "ready" ? null : {}, permission);
  const inherited = permission == null;
  return <div className="channel-operation-permission">
    <label className="setup-field"><span>{t("操作权限", "Action permissions")}</span>
      <select disabled={!bot || busy || permissionRevision == null} value={bot ? permission ?? "" : ""} onChange={event => {
        if (bot && permissionRevision != null) action("channelSetPermission", { botId:bot.id, permission:event.target.value, expectedRevision:permissionRevision });
      }}>
        {!bot ? <option value="">{t("请先选择 Bot", "Choose a bot first")}</option> : <>
          {inherited && <option value="" disabled>{t("沿用会话权限", "Use the chat’s permissions")}</option>}
          {!inherited && !modes.includes(permission) && <option disabled value={permission}>{permissionLabel(permission, provider, t)}</option>}
          {modes.map(mode => <option value={mode} key={mode}>{permissionLabel(mode, provider, t)}</option>)}
        </>}
      </select></label>
    {bot && <small>{inherited ? t("频道消息沿用该会话的权限。", "Incoming messages use the chat’s permissions.")
      : t("适用于频道收到的消息。", "Applies to incoming channel messages. ") + permissionInfo(permission, provider, t).detail}</small>}
    {(read?.error || read?.data?.unavailable) && <small>{read.error || t("暂时无法读取 CLI 的可选权限。", "Could not read optional CLI permissions. ")}{" "}
      <button type="button" className="text-btn" onClick={read.retry}>{t("重试", "Retry")}</button></small>}
  </div>;
}

function ConfiguredChannel({ requestId, platform, config, state, invoke, refreshSnapshot, action, busy, catalog, onManageBots, onBotAccess, onClose, edit }: DialogProps & ChannelControls & {config: Channel, catalog: PermissionCatalog, edit: () => void}) {
  const t = useLanguage();
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [pendingBot, setPendingBot] = useState<string | null>(null);
  const bots = availableBots(state, { requireChat:true });
  const previousBot = state.bots.find(bot => bot.id === config.botId);
  const unavailable = previousBot && !bots.some(bot => bot.id === previousBot.id);
  const activeBot = bots.find(bot => bot.id === (pendingBot ?? config.botId));
  const switching = pendingBot !== null && pendingBot !== config.botId;
  const restriction = previousBot && channelBotRestriction(config,previousBot,t);
  async function assignBot(botId: string) {
    setPendingBot(botId);
    try {
      await action("channelSetBot", { botId, grantConnector:!!botId, expectedBotId: config.botId, expectedRevision: config.permissionRevision });
    } finally { setPendingBot(null); }
  }
  const qrNeeded = platform.qr && config.enabled && ["pairing","pin","scanned","expired"].includes(config.status);
  return <div className="setup-configured">
    {qrNeeded && <QrSetup platform={platform} config={config} invoke={invoke} saved={config.status !== "expired"}/>}
    <div className="setup-connection-row">
      <div><small>{t("连接状态", "Connection status")}</small><strong>
        {statusLabel(config.status, t)}{config.account ? " · " + config.account : ""}</strong></div>
      {config.enabled
        ? <button type="button" disabled={busy} className="btn secondary" onClick={() => action("channelDisconnect", {})}>{t("断开连接", "Disconnect")}</button>
        : <button type="button" disabled={busy} className="btn primary" onClick={() => action("channelSave", { fields: {} })}>{t("连接", "Connect")}</button>}
    </div>
    {config.slack && <section className="channel-binding-section">
      <strong>{config.slack.teamName}</strong>
      <p>{config.slack.teamId} · {config.slack.appId} · {config.slack.botUserId}</p>
      {config.slack.owner && <p>{t("Slack 主人","Slack owner")} · {config.slack.owner}</p>}
      <button type="button" className="channel-guide-link" onClick={() => action("channelOpenGuide",{destination:"slackApp"})}>
        {t("在 Slack 打开","Open in Slack")}</button>
    </section>}
    <section className="channel-binding-section">
      <label className="setup-field"><span>{t("接收消息的 Bot", "Bot for incoming messages")}</span>
        <select value={pendingBot ?? config.botId ?? ""} disabled={busy} onChange={e => assignBot(e.target.value)}>
          <option value="">{t("未绑定 Bot", "No bot assigned")}</option>
          {unavailable && <option value={previousBot.id} disabled>{previousBot.name} · {t("不可用", "Unavailable")}</option>}
          {bots.map(bot => <option key={bot.id} value={bot.id}>{bot.name} · {providerName(state.accounts.find(a => a.id === bot.accountId)?.provider)}</option>)}
        </select></label>
      {unavailable && <p className="info-line">{t("请选择已启用且支持聊天的智能体接收频道消息。", "Choose an enabled chat agent to receive channel messages.")}</p>}
      {!switching && previousBot && <div className="channel-bot-access">
        {restriction && <span>{restriction}</span>}
        {activeBot && !activeBot.connectors?.includes(config.id) && <button type="button" className="channel-guide-link" disabled={busy}
          onClick={() => assignBot(activeBot.id)}>{t("启用此连接器", "Enable this connector")}</button>}
        {!previousBot.archived && previousBot.access?.mode !== "channel" && <button type="button" className="channel-guide-link" disabled={busy}
          onClick={() => onBotAccess(previousBot.id)}>{t("设置谁可以提问", "Manage who can ask")}</button>}
      </div>}
      {!bots.length && <button type="button" className="channel-guide-link" onClick={() => { onClose(); onManageBots(); }}>{t("添加 Bot", "Add bot")}</button>}
      <ChannelPermission config={config} state={state} bot={activeBot} catalog={catalog} action={action} busy={busy || switching} switching={switching}/>
    </section>
    <ChannelAccessSettings requestId={requestId} config={config} platform={platform} bot={activeBot} bindingBusy={busy || switching}
      invoke={invoke} refreshSnapshot={refreshSnapshot}/>
    <div className="setup-actions">
      {!confirmRemove ? <>
        {!platform.qr && <button type="button" className="btn secondary" onClick={edit}>{t("编辑凭据", "Edit credentials")}</button>}
        <button type="button" className="text-btn danger-text" onClick={() => setConfirmRemove(true)}>{t("移除配置", "Remove configuration")}</button>
      </> : <>
        {config.slack && <button type="button" disabled={busy} className="btn danger" onClick={async () => {
          if (await action("channelRemove",{revokeSlack:true})) onClose();
        }}>{t("在 Slack 撤销 Bot Token 并移除","Revoke the bot token in Slack and remove")}</button>}
        <p>{t("移除此频道的凭据和发送者授权？", "Remove this channel’s credentials and sender access?")}</p>
        <button type="button" className="btn secondary" onClick={() => setConfirmRemove(false)}>{t("取消", "Cancel")}</button>
        <button type="button" disabled={busy} className="btn danger" onClick={async () => { if (await action("channelRemove", {})) onClose(); }}>{config.slack ? t("仅从此电脑移除","Remove from this computer") : t("移除", "Remove")}</button>
      </>}
    </div>
  </div>;
}

function Dialog({ requestId, platform, config, state, invoke, refreshSnapshot, onClose, onManageBots, onBotAccess, initialBotId }: DialogProps) {
  const t = useLanguage();
  const catalog = useChannelPermissionOptions(config, state, invoke);
  const ref = useRef<HTMLDialogElement>(null);
  const mounted = useRef(false);
  const titleId = useId(), subtitleId = useId();
  const [edit, setEdit] = useState(false);
  const [saving, setBusy] = useState(false);
  const [waitingForRevision, setWaitingForRevision] = useState<string | null>(null);
  const busy = saving || (waitingForRevision != null && config?.permissionRevision === waitingForRevision);
  const [error, setError] = useState("");
  const configured = config?.configured ?? !!config?.botId;
  useLayoutEffect(() => {
    const node = ref.current!;
    mounted.current = true;
    const opener = document.activeElement;
    node.showModal();
    node.focus({ preventScroll: true });
    return () => {
      mounted.current = false;
      node.close();
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true });
    };
  }, []);
  async function action(...call: ChannelCall<ChannelMethod>) {
    const [method] = call;
    setBusy(true); setError("");
    try {
      const saved = await invokeChannel(invoke, call, { id: platform.id,
        ...(config?.fields?.slackRevision && {expectedSlackRevision:config.fields.slackRevision}),
        ...(method === "channelSave" && !configured && initialBotId && {initialBotId}) });
      if (mounted.current && saved?.permissionRevision && config?.permissionRevision !== saved.permissionRevision) {
        setWaitingForRevision(config?.permissionRevision ?? null);
        await refreshSnapshot?.();
      } else if (mounted.current && method === "channelSetBot") await refreshSnapshot?.();
      return mounted.current;
    } catch (e) {
      if (mounted.current) { setWaitingForRevision(null); setError(errorText(e)); }
      return false;
    }
    finally { if (mounted.current) setBusy(false); }
  }
  function handleTab(event: React.KeyboardEvent) {
    if (event.key !== "Tab") return;
    const controls = [...ref.current!.querySelectorAll<HTMLElement>('button:enabled,input:enabled,select:enabled,textarea:enabled,[href]')]
      .filter(el => el.getClientRects().length);
    const first = controls[0], last = controls.at(-1);
    if (!first || !last) return;
    if (event.shiftKey && (document.activeElement === first || document.activeElement === ref.current)) {
      event.preventDefault(); last.focus();
    } else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
  }
  let subtitle = t(platform.description[0], platform.description[1]);
  if (platform.id === "wechat") subtitle = t("扫码登录微信机器人", "Scan to sign in to a WeChat bot");
  if (platform.id === "whatsapp") subtitle = t("通过 Baileys 连接 WhatsApp（扫码登录）", "Connect WhatsApp through Baileys with a QR code");
  return <dialog ref={ref} className={`modal channel-setup-dialog${config && configured && !edit ? " wide" : ""}`} tabIndex={-1}
    aria-labelledby={titleId} aria-describedby={subtitleId}
    onCancel={e => { e.preventDefault(); onClose(); }} onKeyDown={handleTab}
    onClick={e => {
      if (e.target !== ref.current) return;
      const bounds = e.currentTarget.getBoundingClientRect();
      if (e.clientX < bounds.left || e.clientX > bounds.right || e.clientY < bounds.top || e.clientY > bounds.bottom) onClose();
    }}>
    <header className="modal-header channel-setup-heading"><PlatformIcon id={platform.id}/><div>
      <h2 id={titleId}>{platform.name}</h2><p id={subtitleId}>{subtitle}</p></div>
      <IconButton icon={X} label={t("关闭", "Close")} onClick={onClose}/></header>
    <div className="channel-setup-body">
      <Notice>{error || config?.detail}</Notice>
      {!configured && initialBotId && <p className="setup-qr-hint">{t("连接到", "Connect to")} {state.bots.find(bot => bot.id === initialBotId)?.name}</p>}
      {config && configured && !edit ? <ConfiguredChannel {...{ requestId, platform, config, state, invoke, refreshSnapshot, action, busy, catalog, onManageBots, onBotAccess, onClose }}
        edit={() => { setError(""); setEdit(true); }}/>
        : platform.qr ? <QrSetup {...{ platform, config, invoke, initialBotId }}/>
        : <CredentialForm {...{ platform, config, invoke, action, busy }} onSaved={() => setEdit(false)} onCancel={edit ? () => setEdit(false) : null}/>}
    </div>
  </dialog>;
}

export function ChannelSetupDialog(props: DialogProps) {
  return <Dialog key={props.platform.id} {...props}/>;
}
