import type { Bot, ChannelAccess, ChannelBinding, ChannelCall, ChannelGroup, Pairing, Refresh } from "./model.ts";
import React, { useEffect, useRef, useState } from "react";
import { useLanguage } from "./preferences";
import { Notice, errorText } from "./ui";
import { pairingGrant, invokeChannel } from "./channelPairing";

function DeliverySettings({ value, save, busy }: {value: ChannelAccess["delivery"], save: (patch: Partial<ChannelAccess>) => void, busy: boolean}) {
  const t = useLanguage();
  const [draft, setDraft] = useState(value);
  function field(name: keyof ChannelAccess["delivery"], val: string | number | string[]) { setDraft(old => ({ ...old, [name]: val })); }
  return <form className="channel-delivery" onSubmit={e => {
    e.preventDefault(); save({ delivery: { ...draft, mentionPatterns: draft.mentionPatterns.map(s => s.trim()).filter(Boolean) } });
  }}>
    <h3>{t("投递行为", "Delivery behavior")}</h3>
    <label className="setup-field">{t("确认反应", "Acknowledgment reaction")}
      <input value={draft.ackReaction} maxLength={100} placeholder="emoji" onChange={e => field("ackReaction",e.target.value)}/></label>
    <label className="setup-field">{t("回复引用模式","Reply reference mode")}<select value={draft.replyMode}
      onChange={e => field("replyMode",e.target.value)}><option value="first">{t("仅首段","First chunk")}</option>
      <option value="all">{t("每一段","Every chunk")}</option><option value="off">{t("关闭","Off")}</option></select></label>
    <label className="setup-field">{t("消息分段长度", "Chunk limit")}<input type="number" min="1" max="2000" required
      value={draft.chunkSize} onChange={e => field("chunkSize",e.target.value === "" ? "" : Number(e.target.value))}/></label>
    <label className="setup-field">{t("额外提及正则，每行一个", "Extra mention patterns, one per line")}
      <textarea rows={3} value={draft.mentionPatterns.join("\n")} onChange={e => field("mentionPatterns",e.target.value.split("\n"))}/></label>
    <div className="setup-actions"><button className="setup-secondary" disabled={busy}>{t("保存投递设置","Save delivery settings")}</button></div>
  </form>;
}

export function ChannelAccessSettings({ requestId, config, bot, platform, bindingBusy, invoke, refreshSnapshot }: Required<ChannelBinding> & {bot?: Bot, bindingBusy: boolean, refreshSnapshot: Refresh, requestId?: string}) {
  const selected = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!requestId) return;
    const frame = requestAnimationFrame(() => selected.current?.scrollIntoView({block:"center"}));
    return () => cancelAnimationFrame(frame);
  }, [requestId]);
  const t = useLanguage();
  const [error, setError] = useState("");
  const [busy,setBusy] = useState(false);
  const [sender, setSender] = useState("");
  const [room, setRoom] = useState("");
  const [editingGroup, setEditingGroup] = useState<ChannelGroup | null>(null);
  const [members, setMembers] = useState("");
  const [mention, setMention] = useState(true);
  const { id, access } = config;
  if (!access) return null;

  async function action(...call: ChannelCall<"channelPair" | "channelSetAccess" | "channelGrantSender">) {
    setError(""); setBusy(true);
    try { await invokeChannel(invoke, call, {id}); await refreshSnapshot?.(); return true; }
    catch (e) { setError(errorText(e)); return false; }
    finally { setBusy(false); }
  }
  function save(patch: Partial<ChannelAccess>) { return action("channelSetAccess", { access: { ...access, ...patch }, expectedAccess: access }); }
  function removeButton(label: string, handler: () => void) {
    return <button type="button" className="setup-secondary" disabled={busy} onClick={handler}>{label}</button>;
  }
  function grantDescription(grant: NonNullable<ReturnType<typeof pairingGrant>>) {
    if (!bot) return "";
    return grant.grantConnector
      ? t(`启用 ${bot.name} 的 ${platform.name} 连接器，仅允许此用户向该 Bot 提问。`,
        `Enable ${platform.name} for ${bot.name} and allow only this user to message the bot.`)
      : t(`允许此用户通过 ${platform.name} 向 ${bot.name} 提问。`, `Allow this user to message ${bot.name} through ${platform.name}.`);
  }
  function allowedRow(senderId: string, pairing?: Pairing) {
    const grant = pairingGrant(config,bot,senderId);
    const expectedRevision = grant?.expectedRevision;
    const canGrant = grant?.grantBotId && expectedRevision != null && access.dmPolicy !== "disabled";
    return <div className="setup-access-row" key={pairing ? pairing.id : senderId}>
      <div><strong>{pairing?.name || senderId}</strong>
        {pairing && <small>{senderId} · {pairing.room}</small>}
        {canGrant ? <small>{grantDescription(grant)}</small> : bot && !grant &&
          <small>{t(`${bot.name} 尚未允许此用户提问`, `${bot.name} has not enabled access for this user`)}</small>}
      </div>
      <div className="setup-actions">
        {canGrant && <button type="button" className="setup-secondary" disabled={busy || bindingBusy}
          onClick={() => action("channelGrantSender", {sender:senderId, ...grant, expectedRevision, ...(pairing && {grantId:pairing.id})})}>
          {grant.grantConnector ? t("启用并授权此人", "Enable and grant access") : t("授权此人", "Grant access")}</button>}
        {pairing ? removeButton(t("撤销","Revoke"), () => action("channelPair", { requestId:pairing.id, revoke:true }))
          : removeButton(t("移除","Remove"), () => save({ allowFrom:access.allowFrom.filter(x => x !== senderId) }))}
      </div>
    </div>;
  }
  const groups = access.groups;
  const discord = id === "discord";
  function resetGroupForm() { setRoom(""); setMembers(""); setMention(true); setEditingGroup(null); }
  async function saveGroup(e: React.FormEvent) {
    e.preventDefault();
    const roomId = room.trim();
    if (groups.some(group => group.room === roomId && group.room !== editingGroup?.room)) {
      setError(t("该频道已存在。", "This channel already exists.")); return;
    }
    const original = editingGroup && groups.find(group => group.room === editingGroup.room);
    if (editingGroup && JSON.stringify(original) !== JSON.stringify(editingGroup)) {
      setError(t("此频道已被修改，请重新选择要编辑的频道。", "This channel has changed. Select it again to edit.")); return;
    }
    const rule = { room:roomId, requireMention:mention, allowFrom:members.split(/[,，\n]/).map(s => s.trim()).filter(Boolean) };
    const updated = editingGroup ? groups.map(group => group.room === editingGroup.room ? rule : group) : [...groups, rule];
    if (await save({ groups:updated })) resetGroupForm();
  }
  return <section className="channel-policy">
    <h3>{t("访问控制", "Access control")}</h3>
    <label className="setup-field">{t("私信策略", "DM policy")}
      <select value={access.dmPolicy} disabled={busy} onChange={e => {
        const dmPolicy = e.target.value;
        if (dmPolicy === "pairing" || dmPolicy === "allowlist" || dmPolicy === "open" || dmPolicy === "disabled") save({dmPolicy});
      }}>
        <option value="pairing">{t("配对审批", "Pairing approval")}</option>
        <option value="allowlist">{t("仅允许名单", "Allowlist only")}</option>
        {!discord && <option value="open">{t("所有人", "Everyone")}</option>}
        <option value="disabled">{t("禁用", "Disabled")}</option>
      </select>
    </label>
    <h4>{t("待批准配对", "Pending pairings")}</h4>
    {!config.pending?.length && <p>{access.dmPolicy === "pairing" && config.status === "connected"
      ? t("新用户私信机器人后，配对请求会显示在这里。核对配对码并批准后，请对方再发一条消息。",
        "When a new user sends a direct message, their request appears here. Verify the code, approve, then ask them to send another message.")
      : t("暂无待批准配对。", "No pending pairings.")}</p>}
    {config.pending?.map(req => {
      const grant = pairingGrant(config, bot, req.sender);
      const grantLabel = grant?.grantConnector ? t("批准并启用", "Approve and enable")
        : grant?.grantBotId ? t("批准并授权", "Approve and grant access") : t("批准", "Approve");
      return <div className="setup-access-row" key={req.id} ref={requestId === req.id ? selected : null} data-selected={req.id === requestId || undefined}><div><strong>{req.name}</strong>
        <small>{req.sender} · {req.room}{req.code && " · " + t("配对码 ", "Code ") + req.code}</small>
        {grant?.grantBotId && <small>{grantDescription(grant)}</small>}
        {!config.botId && <small>{t("仅批准此频道的配对。选择接收 Bot 并允许此人提问后，Bot 才会回复。",
          "Approves this channel pairing only. Assign a bot and grant this user access to receive replies.")}</small>}
        {!grant && <small>{t("请先在上方选择可用的 Bot 并检查其连接器和提问权限。",
          "Choose an available bot above and check its connector and sender permissions first.")}</small>}
      </div>
        <button type="button" className="setup-secondary" disabled={busy || bindingBusy || !grant || config.status !== "connected"} onClick={() =>
          action("channelPair", {requestId:req.id, ...grant})}>{grantLabel}</button></div>;
    })}
    <h4>{t("私信允许名单", "DM allowlist")}</h4>
    {!config.allowed?.length && !access.allowFrom.length && <p>{t("暂无已允许的用户。", "No allowed users yet.")}</p>}
    {config.allowed?.map(pairing => allowedRow(pairing.sender, pairing))}
    {access.allowFrom.map(user => allowedRow(user))}
    <form className="channel-allow-user" onSubmit={async e => {
      e.preventDefault(); if (await save({ allowFrom:[...new Set([...access.allowFrom, sender.trim()])] })) setSender("");
    }}>
      <input className="channel-policy-input" required value={sender} onChange={e => setSender(e.target.value)} aria-label={t("用户 ID","User ID")}
        placeholder={discord ? "Discord " + t("用户 ID","user ID") : t("用户 ID","User ID")}/>
      <button className="setup-secondary" disabled={busy || !sender.trim()}>{t("添加", "Add")}</button>
    </form>
    <h4>{discord ? t("服务器频道","Server channels") : t("群聊","Groups")}</h4>
    {!groups.length && <p>{t("暂无已允许的群或频道。", "No groups or channels allowed yet.")}</p>}
    {groups.map(group => <div className="setup-access-row" key={group.room}><div><strong>{group.room}</strong>
      <small>{group.requireMention ? t("需要 @ 机器人", "Bot mention required") : t("无需提及", "No mention required")}{group.allowFrom.length ? " · " + group.allowFrom.join(", ") : ""}</small></div>
      {removeButton(t("编辑","Edit"), () => { setEditingGroup(group); setRoom(group.room); setMembers(group.allowFrom.join(", ")); setMention(group.requireMention); setError(""); })}
      {removeButton(t("移除","Remove"), () => save({ groups:groups.filter(g => g.room !== group.room) }))}</div>)}
    <form className="channel-group-form" onSubmit={saveGroup}>
      <input className="channel-policy-input" required value={room} onChange={e => setRoom(e.target.value)} aria-label={t("频道 ID","Channel ID")}
        placeholder={discord ? "Discord " + t("频道 ID","channel ID") : t("群聊 ID","Group ID")}/>
      <input className="channel-policy-input" value={members} onChange={e => setMembers(e.target.value)} aria-label={t("允许的群成员", "Allowed group members")}
        placeholder={t("可选用户 ID，以逗号分隔", "Optional user IDs, comma separated")}/>
      <label><input type="checkbox" checked={mention} onChange={e => setMention(e.target.checked)}/> {t("需要 @ 机器人","Require bot mention")}</label>
      <div className="setup-actions">{editingGroup && removeButton(t("取消编辑","Cancel edit"), resetGroupForm)}
        <button className="setup-secondary" disabled={busy || !room.trim()}>{editingGroup ? t("保存频道","Save channel") : t("添加频道","Add channel")}</button></div>
    </form>
    {discord && <DeliverySettings key={JSON.stringify(access.delivery)} value={access.delivery} save={save} busy={busy}/>}
    <Notice>{error}</Notice>
  </section>;
}
