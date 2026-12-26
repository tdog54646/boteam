import { useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ArrowLeft, Blocks, FilePlus2, FolderOpen, RotateCw, Save, SaveAll, X } from "lucide-react";
import type { EditorAction, EditorId, EditorStatus, PluginLaunch, PluginNavigation, PluginSource, PluginText } from "../../shared/contracts/plugins.mts";
import type { Invoke } from "../model.ts";
import { usePreferences } from "../preferences.tsx";
import { Button, IconButton, Notice, Spinner, errorText } from "../ui.tsx";
import { pluginText } from "./catalog.ts";
import { PinButton } from "./PinButton.tsx";
import { PluginIcon } from "./NavigationIcon.tsx";
import "./plugin-stage.css";

export interface Stage {
  launch:PluginLaunch; source:PluginSource; name:PluginText; fileRef?:string; editor?:EditorId;
}
interface Props {
  stage:Stage; invoke:Invoke; onClose:()=>void; panelKey?:string;
  navigation?:PluginNavigation; pin?:(item:PluginNavigation)=>void;
}

export function PluginStage({stage,invoke,onClose,panelKey,navigation,pin}:Props) {
  const {t,language,appearance,fontScale}=usePreferences();
  const locale=language==="en"?"en":"zh";
  const [error,setError]=useState("");
  const [revision,setRevision]=useState(0);
  const [status,setStatus]=useState<EditorStatus>();
  const [initial]=useState(()=>({language:locale,dark:appearance==="dark",scale:fontScale} as const));
  const frame=useRef<HTMLDivElement>(null);
  const dismiss=useRef(onClose);
  const activeKey=useRef("");
  useLayoutEffect(()=>{dismiss.current=onClose;},[onClose]);
  useLayoutEffect(()=>{
    const area=frame.current;
    if (!area) return;
    let live=true;
    const key=panelKey??crypto.randomUUID();
    activeKey.current=key;
    const bounds=()=>{
      const {x,y,width,height}=area.getBoundingClientRect();
      return {x,y,width,height};
    };
    const off=window.boteam.onPluginClosed(data=>{
      if (!live || data.key!==key) return;
      activeKey.current="";
      if (data.crashed) setError(initial.language==="zh"?"面板已停止。可以重新打开它。":"The panel stopped. You can reopen it.");
      else dismiss.current();
    });
    const offStatus=window.boteam.onEditorStatus(data=>{
      if(live && data.key===key)setStatus(data);
    });
    setError("");
    setStatus(undefined);
    const observer=new ResizeObserver(()=>{
      if (live) invoke("pluginResizePanel",{key,bounds:bounds()}).catch(()=>{});
    });
    invoke("pluginOpenPanel",{...stage.launch,fileRef:stage.fileRef,key,bounds:bounds(),...initial})
      .then(()=>{if(live)observer.observe(area);})
      .catch(reason=>{if(live){activeKey.current="";setError(errorText(reason));}});
    return ()=>{
      live=false;
      observer.disconnect();
      off();
      offStatus();
      void invoke("pluginClosePanel",{key}).catch(()=>{});
    };
  },[stage,invoke,panelKey,initial,revision]);
  useLayoutEffect(()=>{
    if(stage.editor && activeKey.current && (initial.dark!==(appearance==="dark") || initial.scale!==fontScale || status)){
      void invoke("pluginEditorAppearance",{key:activeKey.current,dark:appearance==="dark",scale:fontScale}).catch(()=>{});
    }
  },[appearance,fontScale,invoke,initial,stage,!!status]);
  function action(command:EditorAction){
    const key=activeKey.current;
    if(!stage.editor || !key){if(command==="close")onClose();return;}
    void invoke("pluginEditorAction",{key,action:command}).catch(reason=>setError(errorText(reason)));
  }
  useLayoutEffect(()=>{
    if(!stage.editor)return;
    function keydown(event:KeyboardEvent){
      if(event.defaultPrevented || event.repeat || !(event.metaKey || event.ctrlKey))return;
      const key=event.key.toLowerCase();
      const command=key==="s"?(event.shiftKey?"saveAs":"save"):key==="o"?"open":key==="w"?"close":undefined;
      if(command){event.preventDefault();action(command);}
    }
    document.addEventListener("keydown",keydown);
    return ()=>document.removeEventListener("keydown",keydown);
  });
  const name=pluginText(stage.name,locale);
  const editable=status && !status.readOnly;
  const blocked=!status || status.busy;
  return createPortal(<div className="plugin-stage" role="dialog" aria-modal={!panelKey} aria-label={name}>
    <header>
      <IconButton icon={ArrowLeft} label={t("返回","Back")} onClick={()=>action("close")}/>
      <div className="plugin-stage-identity">
        {navigation?<PluginIcon icon={navigation.icon} size={17}/>:<Blocks size={17}/>}
        <div><b title={name}>{name}</b>
          {status?<small title={status.name}>
            {status.dirty && <i aria-label={t("未保存","Unsaved")}/>}
            {status.sample?t("示例 · ","Sample · "):""}{status.name}
            {status.readOnly && t(" · 只读"," · Read only")}
          </small>:<small>{stage.source==="builtin"?t("系统默认","System default"):
            stage.source==="local"?t("本地文件 · 未验证","Local · Unverified"):t("已签名","Signed")}</small>}
        </div>
      </div>
      {stage.editor && !error ? <>
        {stage.editor==="excalidraw" &&
          <IconButton icon={FilePlus2} label={t("新建文件","New file")} disabled={blocked} onClick={()=>action("new")}/>}
        <Button icon={FolderOpen} disabled={blocked} onClick={()=>action("open")}>{t("打开文件","Open file")}</Button>
        {editable && <>
          <Button icon={Save} disabled={blocked} onClick={()=>action("save")}>{t("保存","Save")}</Button>
          <IconButton icon={SaveAll} label={t("另存为","Save as")} disabled={blocked} onClick={()=>action("saveAs")}/>
          {status.canAutoSave && <label className="editor-autosave"><input type="checkbox" checked={status.autoSave}
            disabled={blocked} onChange={()=>action("autoSave")}/>{t("自动保存","Auto save")}</label>}
        </>}
        <IconButton icon={RotateCw} label={t("重新载入文件","Reload file")} disabled={blocked} onClick={()=>action("reload")}/>
      </>: stage.fileRef && !error ? <span>{t("文件副本","File copy")}</span> :
        <IconButton icon={RotateCw} label={t("重新打开面板","Reopen panel")} onClick={()=>setRevision(r=>r+1)}/>}
      {navigation && pin && <PinButton compact item={navigation} change={pin}/>}
      <IconButton icon={X} label={t("关闭插件","Close plugin")} onClick={()=>action("close")}/>
    </header>
    {status?.conflict && <section role="alert" className="editor-conflict">
      <span>{t("磁盘上的文件已变化。另存为可保留两个版本。","The file changed on disk. Save a copy to keep both versions.")}</span>
      <Button disabled={blocked} onClick={()=>action("saveAs")}>{t("另存副本","Save a copy")}</Button>
      <Button disabled={blocked} onClick={()=>action("reload")}>{t("重新载入","Reload")}</Button>
      <Button disabled={blocked} onClick={()=>action("save")}>{t("覆盖磁盘版本","Overwrite disk version")}</Button>
    </section>}
    {status?.error && <p role="alert" className="plugin-stage-error">{status.error}</p>}
    <div ref={frame}>{error?<Notice>{error}</Notice>:<Spinner/>}</div>
  </div>,document.body);
}
