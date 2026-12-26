import { useEffect, useRef, useState } from "react";
import { Download, FileUp, Trash2 } from "lucide-react";
import type {
  PluginChange, PluginNavigation, PluginDetail, PluginGrant, PluginListing, PluginPreview, PluginReceipt,
  PluginScope, PluginValue, PluginVersion,
} from "../../shared/contracts/plugins.mts";
import type { Invoke, OpenBotHome, RendererState, SelectPage } from "../model.ts";
import { useLanguage } from "../preferences.tsx";
import { Button, Modal, Notice, Spinner, errorText } from "../ui.tsx";
import { PinButton } from "./PinButton.tsx";
import { pluginText, type Language } from "./catalog.ts";
import { PluginActivity, PluginOverview, PermissionDiff } from "./PluginOverview.tsx";
import { PluginPermissions } from "./PluginPermissions.tsx";

export type PluginSelection = {preview:PluginPreview; checkOnly:boolean} | {id:string};
interface Props {
  state:RendererState; invoke:Invoke; select:SelectPage; openBotHome:OpenBotHome; initialBot:string;
  selection:PluginSelection; listing?:PluginListing; language:Language; safeMode:boolean;
  setSelection:(value?:PluginSelection)=>void; reload:()=>void;
  launch: (entry:PluginListing)=>void;
  navigation:PluginNavigation[]; pin:(item:PluginNavigation)=>void;
}
type Section = "overview" | "permissions" | "versions" | "activity";

export function PluginDialog(props:Props) {
  const {invoke,selection,setSelection,listing,language,safeMode,reload} = props;
  const t = useLanguage();
  const nav=props.navigation.find(item=>item.launch.id===listing?.install?.id);
  const preview = "preview" in selection ? selection.preview : undefined;
  const checkOnly = "checkOnly" in selection && selection.checkOnly;
  const id = "id" in selection ? selection.id : preview?.target?.id;
  const [detail,setDetail] = useState<PluginDetail>();
  const [review,setReview] = useState<{detail:PluginDetail; digest:string}>();
  const [section,setSection] = useState<Section>("overview");
  const [trusted,setTrusted] = useState("");
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState("");
  const [message,setMessage] = useState("");
  const [loadError,setLoadError] = useState("");
  const [retry,setRetry] = useState(0);
  const running = useRef(false);
  const body = useRef<HTMLDivElement>(null);
  const active = detail?.install.id===id ? detail : undefined;
  const install = active?.install ?? listing?.install;
  const switching = !!review && !!active && review.detail.install.revision===active.install.revision;
  const view = switching ? review.detail : active;
  const manifest = preview?.manifest ?? view?.manifest;
  const source = preview?.source ?? active?.source ?? listing?.source;
  const registry=source && source!=="builtin" && source!=="local" && manifest ? {source,id:manifest.id} : undefined;
  const release=preview?.release ?? listing?.release;
  const digest = preview?.digest ?? (switching ? review.digest : install?.digest);
  const tabs = [
    ["overview",t("概览","Overview")],["permissions",t("权限与 Bot","Access & Bots")],
    ["versions",t("版本","Versions")],["activity",t("活动","Activity")],
  ] as const;
  useEffect(()=>{
    let live = true;
    if (!id) return;
    setLoadError("");
    invoke("pluginDetail",{id}).then(data=>{
      if (live) setDetail(data);
    }).catch(reason=>{ if (live) { setDetail(undefined); setLoadError(errorText(reason)); } });
    return ()=>{live=false;};
  },[id,invoke,listing?.install?.revision,retry,props.state.pluginRevision]);
  useEffect(()=>{ body.current?.scrollTo(0,0); },[section,preview,switching,id]);
  function close() {
    if (!running.current) setSelection();
  }
  async function run(task:()=>Promise<void>) {
    if (running.current) return;
    setBusy(true);
    running.current = true;
    setError("");
    setMessage("");
    try { await task(); }
    catch (reason) { setError(errorText(reason)); }
    finally { running.current=false; setBusy(false); }
  }
  async function commit(action:(operationId:string)=>Promise<PluginReceipt | null>) {
    const operationId = crypto.randomUUID();
    let result:PluginReceipt | null;
    try { result = await action(operationId); }
    catch (reason) {
      // Never replay a write when a reply was lost.
      result = await invoke("pluginReceipt",{operationId}).catch(()=>null);
      if (!result) throw reason;
    }
    if (!result) return;
    reload();
    if (result.removed) { setSelection(); return; }
    setReview(undefined);
    setSelection({id:result.id});
    setRetry(value=>value+1);
    return result;
  }
  function change(action:(change:PluginChange)=>Promise<PluginReceipt | null>,success?:string) {
    if (!install) return;
    void run(async()=>{
      const result = await commit(operationId=>action({operationId,id:install.id,revision:install.revision}));
      if (result && success) setMessage(success);
    });
  }
  function stage() {
    if (!preview) return;
    void run(async()=>{
      const result = await commit(operationId=>invoke("pluginInstall",{
        operationId,previewId:preview.previewId,digest:preview.digest,
      }));
      if (!result) return;
      setSection(preview.target ? "versions" : "permissions");
      setMessage(preview.target ? t("更新已暂存，当前版本仍在使用。","Update staged. The current version is unchanged.") :
        result.enabled ? t("这个版本已经安装。","This version is already installed.") : t("已安装，尚未授予任何权限。","Installed. No permissions granted."));
    });
  }
  function approve(grant?:PluginGrant) {
    if (!digest) return;
    if (manifest?.runtime?.worker && trusted!==digest) return;
    change(input=>invoke("pluginReview",{...input,digest,language,trustCode:!!manifest?.runtime?.worker,
      capabilities:grant?.capabilities ?? (manifest?.runtime?.scope==="workspace" ? manifest.capabilities.map(c=>c.id) : []),
      scope:grant?.scope,bindings:grant?.bindings}),t("授权已保存。","Permissions saved."));
  }
  function disable(scope?:PluginScope) {
    change(input=>invoke("pluginDisable",{...input,scope}),scope?t("授权已撤销。","Access revoked."):t("已停用并清除授权。","Disabled and grants cleared."));
  }
  function save(key:string,value:PluginValue) {
    change(input=>invoke("pluginConfigure",{...input,key,value}),t("设置已保存。","Settings saved."));
  }
  function copy(value:string) {
    void run(async()=>{
      if (!await invoke("copyMessageText",{text:value})) throw new Error(t("复制失败。","Copy failed."));
      setMessage(t("已复制模板。","Template copied."));
    });
  }
  function download() {
    if (!manifest) return;
    void run(async()=>{
      const saved = await invoke("pluginExport",preview ? {previewId:preview.previewId,language} : {id:install!.id,language});
      if (saved) setMessage(t("插件文件已保存。","Plugin file saved."));
    });
  }
  function report() {
    if(!registry)return;
    void run(async()=>{
      if(await invoke("pluginReport",{...registry,language}))setMessage(t("已保存报告模板。添加复现步骤后可交给发布者。","Report saved. Add reproduction steps before sharing it with the publisher."));
    });
  }
  function update() {
    if (!install) return;
    void run(async()=>{
      const next = await invoke("pluginPick",{target:install.id,registry,builtin:source==="builtin" ? manifest?.id : undefined,language});
      if (next) setSelection({preview:next,checkOnly:false});
    });
  }
  function switchTo(version:PluginVersion) {
    if (!install) return;
    void run(async()=>{
      const data = await invoke("pluginDetail",{id:install.id,digest:version.digest});
      if (data.install.revision!==install.revision) throw new Error(t("版本已变化，请刷新。","Version changed. Refresh and try again."));
      setReview({detail:data,digest:version.digest});
      setSection("permissions");
    });
  }
  const status = checkOnly ? t("清单校验通过 · 未安装","Valid manifest · No changes") :
    preview ? preview.target ? t("审核更新","Review update") : t("安装前审核","Review before installing") :
    install?.quarantined ? t("已隔离","Quarantined") : install?.enabled ? t("已启用","Enabled") : t("未启用","Disabled");
  const title = manifest ? pluginText(manifest.name,language) : listing ? pluginText(listing.name,language) : t("插件","Plugin");
  const provenance = source==="builtin" ? t("系统默认","System default") :
    registry ? t("签名订阅源","Signed catalog")+" · "+(release?.publisher??registry.source.slice(9,21)) : t("本地文件 · 作者未验证","Local file · Unverified author");
  const remove = install && <Button icon={Trash2} disabled={busy} className="plugin-remove"
    onClick={()=>change(input=>invoke("pluginRemove",{...input,language}))}>{t("卸载","Uninstall")}</Button>;
  const disabled = safeMode || !!install?.quarantined || !!install?.suspensionPending;
  return <Modal className="plugin-dialog" wide title={title} subtitle={[provenance,manifest?.version,status].filter(Boolean).join(" · ")} onClose={close}>
    {active && !preview && !switching && <div className="plugin-detail-tabs">
      {tabs.map(([key,label])=><button type="button" key={key} aria-pressed={section===key}
        onClick={()=>{setSection(key);setError("");setMessage("");}}>{label}</button>)}
    </div>}
    <div className="plugin-dialog-body" ref={body}>
      <Notice>{loadError}</Notice>
      {loadError && <Button onClick={()=>setRetry(n=>n+1)}>{t("重新读取","Reload")}</Button>}
      {manifest ? <>
        <p className="plugin-summary" dir="auto">{pluginText(manifest.description,language)}</p>
        {install?.blockedReason && !switching && !preview && <Notice>{t("当前版本已停用。","Current version suspended. ")+install.blockedReason}</Notice>}
        {registry && (preview || section==="versions" || section==="overview") && <section className="plugin-block registry-entry">
          {release && <><strong>{t("发行说明","Release notes")} · {listing?.version??manifest.version}</strong>
            <p>{release.notes}</p><p className="plugin-note">{release.size.toLocaleString(language)} B · BoTeam ≥ {release.minimum}
              {" · "}{t("索引有效至 ","Valid until ")}{new Date(release.expires).toLocaleDateString(language)}</p></>}
          <code>{t("公钥指纹","Key fingerprint")} · {registry.source.slice(9)}</code>
          <Button onClick={report} disabled={busy}>{t("导出问题报告","Export issue report")}</Button>
        </section>}
        {!preview && active && section==="versions" && <section className="plugin-block">
          <div className="plugin-event"><strong>{t("当前版本","Current version")} · {install?.version}</strong>
            {(source==="local" || listing?.update) && <Button icon={FileUp} onClick={update} disabled={busy || disabled}>
              {source==="local" ? t("从文件更新","Update from file") : t("审核更新","Review update")}</Button>}
          </div>
          {install?.candidate && <div className="plugin-event">
            <span>{t("更新待审","Staged update")} · {install.candidate.version}</span>
            <Button onClick={()=>switchTo(install.candidate!)} disabled={busy || disabled}>{t("审核并切换","Review & switch")}</Button>
          </div>}
          {install?.previous && <div className="plugin-event">
            <span>{t("上一版本","Previous version")} · {install.previous.version}</span>
            <Button onClick={()=>switchTo(install.previous!)} disabled={busy || disabled}>{t("审核并回退","Review & roll back")}</Button>
          </div>}
          {!install?.candidate && !install?.previous && !listing?.update &&
            <p className="plugin-note">{t("本机没有其他版本。","No other versions on this device.")}</p>}
        </section>}
        {active && (switching || preview?.target) && <PermissionDiff current={active.manifest} next={manifest}/>}
        {(preview || section==="overview" || switching) && <PluginOverview manifest={manifest} language={language} busy={busy}
          settings={preview ? undefined : view?.settings} save={!preview && !switching && !disabled ? save : undefined}
          copy={!preview && !switching && install?.enabled && manifest.execution==="data" ? copy : undefined}/>}
        {!preview && active && section==="permissions" && manifest.runtime?.worker &&
          (manifest.runtime.scope!=="workspace" || !install?.enabled || switching) && <label className="plugin-risk plugin-setting">
          <input type="checkbox" checked={trusted===digest} onChange={e=>setTrusted(e.target.checked ? digest??"" : "")}/>
          {t("我信任此版本的代码，允许独立进程以我的本机权限运行，包括文件、网络和凭据访问。","I trust this version to run with my local privileges, including file, network, and credential access.")}</label>}
        {!preview && active && section==="permissions" && manifest.runtime?.scope==="workspace" && install?.enabled && !switching &&
          <p>{t("已启用，可以从插件目录直接打开。","Enabled. Open it from the plugin directory.")}</p>}
        {!preview && active && section==="permissions" && !(manifest.runtime?.scope==="workspace" && install?.enabled && !switching) && (manifest.execution==="data" && install?.enabled && !switching ?
          <Button onClick={()=>setSection("overview")}>{t("查看并复制模板","View and copy templates")}</Button> :
          <PluginPermissions key={digest} {...props} disabled={disabled || (!!install?.blockedReason && !switching)}
            needsTrust={!!manifest.runtime?.worker && trusted!==digest} busy={busy} switching={switching}
            install={active.install} manifest={manifest} grants={switching ? [] : active.grants} onAllow={approve} onRevoke={disable}/>)}
        {!preview && active && section==="activity" && <PluginActivity id={active.install.id} invoke={invoke}/>}
        {(preview || section==="versions" || section==="overview" || switching) && <details className="plugin-identity">
          <summary>{t("作者、标识与文件摘要","Author, ID and file digest")}</summary>
          <p>{manifest.author} · {manifest.id} · BoTeam ≥ {manifest.engines.boteam}</p>
          <code>SHA-256 · {digest}</code>
        </details>}
      </> : !loadError && <Spinner/>}
    </div>
    <Notice>{error || (install?.suspensionPending && t("未能保存停用状态，请在退出前重试停用或卸载。","The change was not saved. Retry disabling or uninstalling before quitting."))}</Notice>
    {message && <p className="plugin-feedback" role="status">{message}</p>}
    {safeMode && <p className="plugin-note">{t("安全模式已暂停安装和启用。","Installation and activation are paused in safe mode.")}</p>}
    <footer className="plugin-dialog-footer">
      {preview ? <>
        {(source==="builtin" || registry) && !checkOnly && <Button icon={Download} onClick={download} disabled={busy}>{t("下载插件","Download plugin")}</Button>}
        <span/>
        <Button onClick={()=>preview.target ? setSelection({id:preview.target.id}) : close()} disabled={busy}>
          {checkOnly ? t("完成","Done") : t("取消","Cancel")}</Button>
        {!checkOnly && <Button variant="primary" onClick={stage} disabled={disabled || busy}>
          {preview.target ? t("暂存更新","Stage update") : t("安装并保持停用","Install disabled")}</Button>}
      </> : switching ? <>
        <Button onClick={()=>{setReview(undefined);setSection("versions");}} disabled={busy}>{t("保留当前版本","Keep current version")}</Button>
      </> : <>
        {remove}
        <span/>
        {active && !install?.quarantined && !install?.blockedReason && <Button icon={Download} onClick={download} disabled={busy}>{t("下载插件","Download plugin")}</Button>}
        {active && install?.quarantined && manifest?.runtime?.worker && <Button disabled={busy || safeMode}
          onClick={()=>change(input=>invoke("pluginRecover",input),t("已解除隔离，请重新授权。","Quarantine cleared. Review access again."))}>
          {t("解除隔离","Clear quarantine")}</Button>}
        {install?.enabled || install?.suspensionPending ? <Button onClick={()=>disable()} disabled={busy}>{t("停用插件","Disable plugin")}</Button> :
          active && section!=="permissions" && <Button variant="primary" disabled={busy || disabled}
            onClick={()=>setSection("permissions")}>{t("设置权限并启用","Set permissions")}</Button>}
        {nav && <PinButton item={nav} change={props.pin} disabled={busy}/>}
        {listing && install?.enabled && manifest?.runtime?.scope==="workspace" &&
          <Button variant="primary" disabled={busy || disabled} onClick={()=>props.launch(listing)}>{t("打开插件","Open plugin")}</Button>}
      </>}
    </footer>
  </Modal>;
}
