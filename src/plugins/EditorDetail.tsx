import { useEffect, useRef, useState } from "react";
import {
  ArrowLeft, BadgeCheck, ChevronDown, ChevronLeft, ChevronRight, Download,
  Ellipsis, FilePenLine, FilePlus2, FolderOpen, ShieldCheck, Trash2, X,
} from "lucide-react";
import type { EditorId, PluginListing, PluginNavigation } from "../../shared/contracts/plugins.mts";
import { editorTypes, editors } from "../../shared/plugin-editors.mts";
import type { Invoke } from "../model.ts";
import { useLanguage } from "../preferences.tsx";
import { Button, IconButton, Notice, errorText } from "../ui.tsx";
import { pluginText, type Language } from "./catalog.ts";
import { PluginIcon } from "./NavigationIcon.tsx";
import { PinButton } from "./PinButton.tsx";
import "./editor-detail.css";

interface Props {
  editor:EditorId; entry:PluginListing; entries:PluginListing[]; invoke:Invoke; language:Language;
  navigation?:PluginNavigation; pin:(entry:PluginNavigation)=>void; safeMode:boolean;
  choose:(id?:EditorId)=>void; launch:(entry:PluginListing)=>void; reload:()=>void; manage:()=>void;
}
function Gallery({id,name}:{id:EditorId;name:string}) {
  const t=useLanguage();
  const {cover,screenshots}=editors[id];
  const shots=[cover,...screenshots].map(file=>"./plugin-covers/"+id+"/"+file);
  const [index,setIndex]=useState(0);
  const dialog=useRef<HTMLDialogElement>(null);
  const show=(at:number)=>{setIndex(at);dialog.current?.showModal();};
  function move(delta:number){setIndex(i=>(i+delta+shots.length)%shots.length);}
  return <>
    <button type="button" className="editor-cover" aria-label={t("放大预览","Enlarge preview")} onClick={()=>show(0)}>
      <img src={shots[0]} alt={name}/>
    </button>
    {!!screenshots.length && <section className="editor-detail-block">
      <h2>{t("截图","Screenshots")} <span>{screenshots.length}</span></h2>
      <div className="editor-thumbs">
        {screenshots.map((file,i)=><button type="button" key={file} onClick={()=>show(i+1)}>
          <img src={shots[i+1]} loading="lazy" alt={name+" · "+t("截图 ","Screenshot ")+(i+1)}/>
        </button>)}
      </div>
    </section>}
    <dialog ref={dialog} className="editor-gallery" aria-label={name}
      onKeyDown={e=>{if(e.key==="ArrowLeft")move(-1);if(e.key==="ArrowRight")move(1);}}
      onClick={e=>{if(e.target===dialog.current)dialog.current.close();}}>
      <header><span>{name} · {index+1} / {shots.length}</span>
        <IconButton label={t("关闭预览","Close preview")} icon={X} onClick={()=>dialog.current?.close()}/>
      </header>
      <img src={shots[index]} alt={name}/>
      {shots.length>1 && <>
        <IconButton label={t("上一张","Previous")} icon={ChevronLeft} onClick={()=>move(-1)}/>
        <IconButton label={t("下一张","Next")} icon={ChevronRight} onClick={()=>move(1)}/>
      </>}
    </dialog>
  </>;
}

export function EditorDetail({editor,entry,entries,invoke,language,navigation,pin,safeMode,choose,launch,reload,manage}:Props) {
  const t=useLanguage();
  const spec=editors[editor];
  const {install}=entry;
  const name=pluginText(entry.name,language);
  const publisher=t("系统默认","System default");
  const others=entries.filter(row=>row.source==="builtin" && row.editor && row.editor!==editor);
  const [busy,setBusy]=useState(false);
  const [message,setMessage]=useState("");
  const [error,setError]=useState("");
  const [expanded,setExpanded]=useState(false);
  const access=useRef<HTMLElement>(null);
  const root=useRef<HTMLDivElement>(null);
  const readonly=!spec.write.length;
  const permission=readonly?t("打开并查看文件","Open and view files"):t("打开并编辑文件","Open and edit files");
  const types=editorTypes(editor).map(ext=>"."+ext).join(", ");
  const addFile=editor==="excalidraw";
  const operation=()=>crypto.randomUUID();

  useEffect(()=>{
    function back(e:KeyboardEvent) {
      if(e.key==="Escape" && !e.defaultPrevented && !document.querySelector('[aria-modal="true"], dialog[open], .plugin-stage') && !busy)
        choose();
    }
    document.addEventListener("keydown",back);
    return ()=>document.removeEventListener("keydown",back);
  },[choose,busy]);
  async function run(action:()=>Promise<unknown>){
    if(busy)return;
    setBusy(true);
    setError("");
    setMessage("");
    try {await action();}
    catch(reason){setError(errorText(reason));}
    finally {reload();setBusy(false);}
  }
  async function enable(){
    let item=install;
    if(!item){
      const preview=await invoke("pluginPick",{builtin:editor,language});
      if(!preview)return;
      item=await invoke("pluginInstall",{previewId:preview.previewId,digest:preview.digest,operationId:operation()});
    }
    const detail=await invoke("pluginDetail",{id:item.id});
    if(detail.source!=="builtin" || detail.manifest.id!==editor || detail.install.digest!==item.digest)
      throw new Error(t("插件已更改，请刷新。","The plugin changed. Refresh and try again."));
    const active=await invoke("pluginReview",{id:item.id,revision:item.revision,digest:item.digest,operationId:operation(),
      language,capabilities:detail.manifest.capabilities.map(cap=>cap.id)});
    if(!active)setMessage(t("插件已安装，尚未启用。","Installed. The plugin is still disabled."));
  }
  const change=install && {id:install.id,revision:install.revision,operationId:operation()};
  const permissions=[
    t("在独立沙箱中运行编辑器","Run the editor in its own sandbox"),
    t("读取通过文件菜单或对话框选择的文件","Read files selected in a file menu or dialog"),
    t("保存更改或在指定位置创建副本","Save edits or write a copy to a chosen location"),
    ...(spec.storage?[t("在本机记住视图设置和个人素材","Keep view preferences and library items on this device")]:[]),
  ];
  return <div className="page-scroll plugins-page editor-details" ref={root}>
    <article className="editor-detail">
      <header className="editor-detail-header">
        <IconButton label={t("返回插件列表","Back to plugins")} icon={ArrowLeft} disabled={busy} onClick={()=>choose()}/>
        <span className="editor-detail-logo"><PluginIcon icon={spec.icon} size={27}/></span>
        <div className="editor-detail-heading">
          <h1>{name}<BadgeCheck size={19} aria-hidden="true"/></h1>
          <p>{publisher} <span>·</span> v{entry.version} <span>·</span> {t("BoTeam 内置插件","Bundled with BoTeam")}</p>
          <button type="button" className="editor-permission-jump" onClick={()=>{
            setExpanded(true);
            access.current?.scrollIntoView({block:"start",behavior:"smooth"});
          }}>{permission}<ChevronDown size={13}/></button>
        </div>
        <div className="editor-detail-actions">
          {navigation && <PinButton item={navigation} change={pin} disabled={busy}/>}
          {install?.enabled?<Button variant="primary" icon={FolderOpen} disabled={busy} onClick={()=>launch(entry)}>{t("打开插件","Open plugin")}</Button>:
            <Button variant="primary" busy={busy} onClick={()=>void run(enable)}
              disabled={safeMode || install?.quarantined || !!install?.blockedReason}>
              {install?t("启用插件","Enable plugin"):t("安装并启用","Install and enable")}
            </Button>}
          {install && <IconButton icon={Ellipsis} label={t("管理插件","Manage plugin")} disabled={busy} onClick={manage}/>}
        </div>
        <p className="editor-intro">{pluginText(entry.description,language)}</p>
      </header>
      {safeMode && <Notice>{t("安全模式已暂停安装和启用。","Installation and activation are paused in safe mode.")}</Notice>}
      {install?.quarantined && <Notice>{t("插件已隔离，请卸载后重新安装。","This plugin is quarantined. Remove it and reinstall.")}</Notice>}
      {error && <Notice>{error}</Notice>}
      {message && <p className="plugin-feedback" role="status">{message}</p>}
      <div className="editor-detail-layout">
        <div className="editor-detail-main">
          <Gallery id={editor} name={name}/>
          <section className="editor-detail-block">
            <h2>{t("为 BoTeam 添加","Adds to BoTeam")} <span>{spec.files.length+Number(addFile)}</span></h2>
            <div className="editor-detail-card">
              {spec.files.map(file=><div className="editor-feature" key={file.extensions[0]}>
                <PluginIcon icon={spec.icon} size={16}/>
                <div>{file.title}<small>{readonly?t("查看器","Viewer"):t("编辑器","Editor")} · {file.extensions.map(ext=>"."+ext).join(", ")}</small></div>
              </div>)}
              {addFile && <div className="editor-feature">
                <FilePlus2 size={16}/><div>{t("新建 Excalidraw 画布","New Excalidraw drawing")}
                  <small>{t("添加到 + 菜单","Adds to the + menu")} · .excalidraw</small></div>
              </div>}
            </div>
          </section>
          <section className="editor-detail-block" ref={access}>
            <h2>{t("可访问","Access")}</h2>
            <div className="editor-detail-card">
              <div className="editor-feature editor-permission">
                <ShieldCheck size={16}/><div><strong>{permission}</strong>
                  <p>{t("插件在独立沙箱中运行，只能访问你选择的文件。启用前，BoTeam 会列出所需权限并征求你的同意。",
                    "The editor runs in an isolated sandbox and only receives files you choose. BoTeam lists its permissions before you enable it.")}</p>
                  <span><FilePenLine size={14}/>{types}</span>
                </div>
              </div>
              {expanded && <ul>{permissions.map(text=><li key={text}>{text}</li>)}</ul>}
              <button className="editor-access-toggle" type="button" aria-expanded={expanded} onClick={()=>setExpanded(!expanded)}>
                {t("全部 "+permissions.length+" 项权限","All "+permissions.length+" permissions")}
                {expanded?<ChevronDown size={14}/>:<ChevronRight size={14}/>}<span><BadgeCheck size={14}/>{publisher}</span>
              </button>
            </div>
          </section>
          {!!others.length && <section className="editor-detail-block">
            <h2>{t("更多系统默认插件","More system plugins")} <span>{others.length}</span></h2>
            <div className="editor-detail-card">{others.map(row=>
              <button type="button" key={row.id} className="editor-feature" onClick={()=>choose(row.editor)} disabled={busy}>
                <PluginIcon icon={editors[row.editor!].icon} size={17}/>
                <div>{pluginText(row.name,language)}<small>{pluginText(row.description,language)}</small></div>
                <ChevronRight size={15}/>
              </button>)}</div>
          </section>}
        </div>
        <aside className="editor-detail-side">
          <section className="editor-detail-card">
            <h2>{t("发布者","Publisher")}</h2>
            <strong>{publisher} <BadgeCheck size={15}/></strong>
          </section>
          <section className="editor-detail-card">
            <h2>{t("信息","Information")}</h2>
            <dl>
              <dt>{t("版本","Version")}</dt><dd>{entry.version}</dd>
              <dt>{t("需要","Requires")}</dt><dd>BoTeam ≥ 1.0.0</dd>
              <dt>{t("许可证","License")}</dt><dd>MIT</dd>
              <dt>{t("类别","Category")}</dt><dd>{readonly?t("查看器","Viewer"):t("编辑器","Editor")}</dd>
              <dt>{t("插件 ID","Plugin ID")}</dt><dd><code>{entry.id}</code></dd>
            </dl>
          </section>
          <section className="editor-detail-card editor-detail-links">
            <button type="button" disabled={busy} onClick={()=>void run(()=>invoke("pluginExport",{builtin:editor,language}))}>
              <Download size={15}/>{t("下载插件清单","Download manifest")}</button>
            {install && change && <>
              {install.enabled && <button type="button" disabled={busy} onClick={()=>void run(()=>invoke("pluginDisable",change))}>
                {t("停用插件","Disable plugin")}</button>}
              <button type="button" disabled={busy} onClick={()=>void run(()=>invoke("pluginRemove",{...change,language}))}>
                <Trash2 size={15}/>{t("卸载插件","Uninstall plugin")}</button>
            </>}
          </section>
        </aside>
      </div>
    </article>
  </div>;
}
