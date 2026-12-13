import type { Account, Invoke, Refresh } from "./model.ts";
import { useRef, useState } from "react";
import { Plus, Pencil } from "lucide-react";
import { Button, errorText, Field, IconButton, Modal, Notice, ProviderIcon, Select } from "./ui";
import { useLanguage } from "./preferences";
import { canSaveGateway, canTestGateway, editGatewayDraft, gatewayPayload, isClaudeGateway, newGatewayDraft, verifiedGatewayDraft } from "./claudeGatewayForm";

import type { GatewayField } from "./claudeGatewayForm.ts";
type GatewayOutcome = "saved" | "removed";

function GatewayEditor({account, invoke, onDone, onClose}: {account: Account | null, invoke: Invoke, onDone: (action: GatewayOutcome) => void, onClose: () => void}) {
  const t = useLanguage();
  const [draft,setDraft] = useState(()=>newGatewayDraft(account));
  const [operation,setOperation] = useState("");
  const lock = useRef(false);
  const [error,setError] = useState("");
  const [removing,setRemoving] = useState(false);
  const editing = !!account;
  const busy = !!operation;

  function change(field: GatewayField, value: string) {
    setDraft(previous=>editGatewayDraft(previous,field,value));
    setError("");
  }
  async function run(action: "remove" | "test" | "save") {
    if (lock.current) return;
    lock.current=true;
    setOperation(action);
    setError("");
    try {
      if (action === "test") {
        // An unsuccessful retest must invalidate the previous model list.
        setDraft(previous=>({...previous,models:[]}));
        const {models} = await invoke("claudeGatewayTest",gatewayPayload(draft));
        if (!models?.length) throw new Error(t("连接未返回可用模型。","The connection returned no available models."));
        setDraft(previous=>verifiedGatewayDraft(previous,models));
      } else if (action === "save") {
        await invoke("claudeGatewaySave",gatewayPayload(draft,true));
        setDraft(previous=>({...previous,key:""}));
        onDone("saved");
      } else {
        if (!account) return;
        await invoke("claudeGatewayRemove",{id:account.id});
        onDone("removed");
      }
    } catch (e) {
      if (action === "save") setDraft(previous=>({...previous,models:[]}));
      const message = errorText(e);
      setError(draft.key ? message.replaceAll(draft.key,"••••") : message);
    } finally {
      lock.current=false;
      setOperation("");
    }
  }
  const title = editing ? t("编辑远程 Claude 连接","Edit remote Claude connection") : t("添加远程 Claude 连接","Add remote Claude connection");
  return <Modal title={title} onClose={()=>{if (!lock.current) onClose();}}>
    <form className="bot-form" onSubmit={event=>{
      event.preventDefault();
      if (!removing && canSaveGateway(draft)) run("save");
    }}>
      <Field label={t("连接名称","Connection name")}>
        <input data-autofocus value={draft.name} maxLength={100} disabled={busy} required
          placeholder={t("例如，办公室服务器","For example, office server")} onChange={e=>change("name",e.target.value)}/>
      </Field>
      <Field label={t("网关地址","Gateway URL")} hint={editing ? t("更换地址时请添加新连接。","Add a new connection to use a different address.") : undefined}>
        <input type="url" value={draft.url} placeholder="http://127.0.0.1:3427" required autoComplete="off"
          spellCheck={false} readOnly={editing} disabled={busy} onChange={e=>change("url",e.target.value)}/>
      </Field>
      <Field label={t("网关密钥","Gateway key")} hint={editing && !draft.hasSavedKey
        ? t("请填写当前设备的密钥，恢复这条连接。","Enter this device’s key to reconnect.") : undefined}>
        <input type="password" value={draft.key} autoComplete="new-password" spellCheck={false} disabled={busy} required={!draft.hasSavedKey}
          placeholder={draft.hasSavedKey ? t("留空使用已保存的密钥","Leave blank to use the saved key") : undefined}
          onChange={e=>change("key",e.target.value)}/>
      </Field>
      <div className="input-action">
        <Button disabled={busy || !canTestGateway(draft)} busy={operation==="test"} onClick={()=>run("test")}>{t("测试连接","Test connection")}</Button>
        <span className="field-hint" role="status">{draft.models.length ? t("已验证连接","Connection verified")
          : operation==="test" ? t("正在读取模型…","Reading models…") : !error && t("尚未测试","Not tested yet")}</span>
      </div>
      {!!draft.models.length && <Field label={t("默认模型","Default model")} hint={editing && !draft.model
        ? t("原模型已下架。请选择新的默认模型后保存。","The previous model is no longer available. Choose a new default before saving.") : undefined}>
        <Select value={draft.model} disabled={busy} required onChange={e=>change("model",e.target.value)}>
          {!draft.model && <option value="" disabled>{t("选择默认模型","Choose a default model")}</option>}
          {draft.models.map(row=><option value={row.id} key={row.id}>{row.label || row.id}</option>)}
        </Select>
      </Field>}
      <Notice>{error}</Notice>
      {removing ? <>
        <p>{t("移除这条远程 Claude 连接？","Remove this remote Claude connection?")}</p>
        <div className="form-actions">
          <Button disabled={busy} onClick={()=>{setRemoving(false);setError("");}}>{t("返回","Back")}</Button>
          <Button busy={operation==="remove"} onClick={()=>run("remove")}>{t("确认移除","Confirm removal")}</Button>
        </div>
      </> : <div className="form-actions">
        {editing && <button className="text-btn danger-text" type="button" disabled={busy} onClick={()=>setRemoving(true)}>{t("移除连接…","Remove connection…")}</button>}
        <Button disabled={busy} onClick={onClose}>{t("取消","Cancel")}</Button>
        <Button type="submit" variant="primary" disabled={busy || !canSaveGateway(draft)} busy={operation==="save"}>{t("保存连接","Save connection")}</Button>
      </div>}
    </form>
  </Modal>;
}

export function ClaudeGatewaySettings({accounts,invoke,refresh}: {accounts: Account[], invoke: Invoke, refresh: Refresh}) {
  const t = useLanguage();
  const [editor,setEditor] = useState<{account: Account | null} | null>(null);
  const [notice,setNotice] = useState("");
  const [error,setError] = useState("");
  const connections = (accounts || []).filter(isClaudeGateway);
  const add = t("添加远程 Claude 连接","Add remote Claude connection");
  function open(account: Account | null) { setNotice("");setError("");setEditor({account}); }
  async function done(action: GatewayOutcome) {
    setEditor(null);
    setNotice(action === "saved" ? t("连接已保存。","Connection saved.") : t("连接已移除。","Connection removed."));
    try { await refresh(); } catch (e) { setError(errorText(e)); }
  }
  return <section aria-label={t("远程 Claude 连接","Remote Claude connections")}>
    <header className="agents-list-heading"><h2>{t("远程 Claude 连接","Remote Claude connections")}</h2>
      <Button icon={Plus} onClick={()=>open(null)} aria-label={add}>{t("添加连接","Add connection")}</Button>
    </header>
    <div className="agents-card agent-list">
      <p>{t("Claude Code 在这台电脑上读写项目，模型请求和工具结果发送到所选网关。","Claude Code works on your project here. Model requests and tool results go to the selected gateway.")}</p>
      {connections.map(account=><div key={account.id} className="agent-config-row">
        <div className="agent-row-main"><ProviderIcon provider="claude"/><div className="agent-row-name">
          <strong>{account.name}</strong><code>{account.gatewayUrl} · {account.model}</code>
          {account.status === "login" && <small>{t("需要填写本机网关密钥","Device key required")}</small>}
        </div><IconButton icon={Pencil} label={t("编辑连接","Edit connection")+" · "+account.name} onClick={()=>open(account)}/></div>
      </div>)}
    </div>
    {notice && <p className="field-hint" role="status">{notice}</p>}
    <Notice>{error}</Notice>
    {editor && <GatewayEditor account={editor.account} invoke={invoke} onDone={done} onClose={()=>setEditor(null)}/>}
  </section>;
}
