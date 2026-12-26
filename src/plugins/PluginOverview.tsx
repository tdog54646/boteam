import { useEffect, useState } from "react";
import type {
  PluginActionName, PluginAudit, PluginManifest, PluginSetting, PluginText, PluginValue,
} from "../../shared/contracts/plugins.mts";
import type { Invoke } from "../model.ts";
import { useLanguage, usePreferences } from "../preferences.tsx";
import { Button, Field, Notice, Select, errorText } from "../ui.tsx";
import { permissionChanges, pluginText, type Language } from "./catalog.ts";
import { capabilityName } from "./PluginPermissions.tsx";

export function PermissionDiff({current,next}: {current:PluginManifest; next:PluginManifest}) {
  const t = useLanguage();
  const changes = permissionChanges(current,next);
  const level = (key:string) => key === "required" ? t("必需","Required") : key === "optional" ? t("可选","Optional") : t("无","None");
  return <section className="plugin-block plugin-changes">
    <strong>{current.version} → {next.version}</strong>
    <p>{t("切换版本会撤销所有旧授权。请逐项查看新内容并重新授权。","Switching versions revokes all previous grants. Check the new content and permissions.")}</p>
    {changes.length ? changes.map(change=>
      <p key={change.id}>{capabilityName(change.id,t)} · {level(change.before)} → {level(change.after)}</p>)
      : <p>{t("申请的权限未变化。","Requested permissions are unchanged.")}</p>}
  </section>;
}

interface OverviewProps {
  manifest:PluginManifest;
  language:Language;
  copy?:(value:string)=>void;
  settings?:Record<string,PluginValue>;
  save?:(key:string,value:PluginValue)=>void;
  busy:boolean;
}

function Setting({setting,initial,language,busy,save}: Pick<OverviewProps,"language"|"busy"|"save"> & {
  setting:PluginSetting; initial:PluginValue;
}) {
  const [value,setValue] = useState(String(initial));
  const label = pluginText(setting.label,language);
  const t = useLanguage();
  if (setting.type==="boolean") return <label className="plugin-setting">
    <input type="checkbox" disabled={!save || busy} checked={initial===true}
      onChange={event=>save?.(setting.id,event.target.checked)}/>{label}</label>;
  return <Field label={label}>
    {setting.type==="enum" ? <Select value={String(initial)} disabled={!save || busy} onChange={event=>save?.(setting.id,event.target.value)}>
      {setting.values.map(text=><option key={text} value={text}>{text}</option>)}
    </Select> : <span className="plugin-inline"><input type="text" value={value} maxLength={240} disabled={!save || busy}
      onChange={event=>setValue(event.target.value)}/>
      {save && <Button disabled={busy || initial===value} onClick={()=>save(setting.id,value)}>{t("保存","Save")}</Button>}</span>}
  </Field>;
}

export function PluginOverview({manifest,language,copy,settings,save,busy}:OverviewProps) {
  const t = useLanguage();
  const local = (text:PluginText) => pluginText(text,language);
  const {templates,commands,cards,serviceRefs} = manifest.contributes;
  return <>
    <section className="plugin-block">
      <h3>{t("功能","Features")}</h3>
      {manifest.runtime && <>
        <p>{manifest.runtime.scope==="private" ? t("在指定的主人私聊中打开。","Opens in an approved private chat.") : t("可独立运行，无需 Bot。","Runs independently without a Bot.")}</p>
        {manifest.runtime.openWith && <p>{t("文件右键菜单 → 用插件打开副本","File menu → Open a Copy in Plugin")} · {manifest.runtime.openWith.join(", ")}</p>}
        {manifest.runtime.tool && <p>{t("本轮工具","Turn tool")} · {manifest.runtime.tool.name} · {manifest.runtime.tool.description}</p>}
        {manifest.runtime.worker && <p className="plugin-risk">{t("本机代码拥有你的系统用户权限，可访问文件、凭据和网络。启用前请核对来源和代码。","Native code runs with your privileges, including files, credentials and network access. Check the source and code before enabling.")}</p>}
        {Object.entries({...manifest.runtime.panel,...(manifest.runtime.worker && {worker:manifest.runtime.worker.script})}).map(([key,code])=>
          <details className="plugin-template" key={key}><summary>{key==="worker" ? t("本机进程代码","Native process code"):key.toUpperCase()}</summary>
            <pre>{code}</pre></details>)}
      </>}
      {commands.length>0 && <p>{t("草稿命令","Draft commands")} · {commands.map(c=>local(c.title)).join(" / ")}</p>}
      {cards.length>0 && <p>{t("事项卡片","Progress cards")} · {cards.map(c=>local(c.title)).join(" / ")}</p>}
      {serviceRefs.length>0 && <p>{t("工具关联","Tool links")} · {serviceRefs.map(c=>local(c.title)).join(" / ")}</p>}
      {templates.map((item,i)=><details className="plugin-template" key={item.id} open={i===0 && templates.length<=3}>
        <summary>{local(item.title)}</summary>
        <p dir="auto">{local(item.text)}</p>
        {copy && <Button disabled={busy} onClick={()=>copy(local(item.text))}>{t("复制模板","Copy template")}</Button>}
      </details>)}
    </section>
    <section className="plugin-block">
      <h3>{t("申请权限","Requested permissions")}</h3>
      {!manifest.capabilities.length && <p>{t("静态模板，无需会话权限。","Static content. No chat access required.")}</p>}
      {manifest.capabilities.map(cap=><div key={cap.id}>
        <strong>{capabilityName(cap.id,t)}</strong> · {cap.required?t("必需","Required"):t("可选","Optional")}
        <p className="plugin-note">{local(cap.reason)}</p>
      </div>)}
    </section>
    {manifest.settings.length>0 && <section className="plugin-block">
      <h3>{t("插件设置","Plugin settings")}</h3>
      {manifest.settings.map(setting=><Setting key={JSON.stringify([setting.id,settings?.[setting.id]])} language={language}
        busy={busy} setting={setting} initial={settings?.[setting.id] ?? setting.default} save={save}/>)}
    </section>}
  </>;
}

export function PluginActivity({id,invoke}: {id:string; invoke:Invoke}) {
  const {t,language} = usePreferences();
  const [rows,setRows] = useState<PluginAudit[]>([]);
  const [offset,setOffset] = useState(0);
  const [error,setError] = useState("");
  useEffect(()=>{
    let live = true;
    invoke("pluginActivity",{id,offset}).then(events=>{
      if (live) setRows(events);
    }).catch(reason=>{ if (live) setError(errorText(reason)); });
    return ()=>{live=false;};
  },[id,invoke,offset]);
  const labels:Record<PluginActionName,string> = {
    open:t("打开面板","Opened panel"),worker:t("启动独立进程","Started process"),tool:t("调用本轮工具","Used turn tool"),
    quarantine:t("故障隔离","Quarantined"),recover:t("解除隔离","Cleared quarantine"),
    install:t("安装","Installed"),stage:t("暂存更新","Staged update"),enable:t("启用或授权","Enabled or granted access"),
    update:t("切换版本","Updated"),rollback:t("回退","Rolled back"),disable:t("停用","Disabled"),revoke:t("撤销授权","Revoked access"),
    configure:t("更改设置","Changed settings"),remove:t("卸载","Removed"),insert:t("确认草稿内容","Approved text"),
    counts:t("查看事项统计","Viewed counts"),check:t("检查工具配置","Checked tool"),
  };
  return <section className="plugin-block">
    <p className="plugin-note">{t("仅显示本机近 30 天的操作，不记录会话内容。","Last 30 days on this device. Chat contents are excluded.")}</p>
    <Notice>{error}</Notice>
    {rows.map((event,i)=><div key={i} className="plugin-event">
      <span>{labels[event.action]} · {event.version}</span>
      <time>{new Date(event.time).toLocaleString(language)}</time>
    </div>)}
    {!rows.length && !error && <p>{t("没有活动记录。","No activity.")}</p>}
    <div className="plugin-inline">
      {offset>0 && <Button onClick={()=>setOffset(offset-50)}>{t("上一页","Previous")}</Button>}
      {rows.length===50 && <Button onClick={()=>setOffset(offset+50)}>{t("下一页","Next")}</Button>}
    </div>
  </section>;
}
