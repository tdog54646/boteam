import type { PluginNavigation } from "../shared/contracts/plugins.mts";
import type { PanelCall } from "./panels.ts";
import type { CommandArgs, ShowError } from "./model.ts";
import { createContext, useCallback, useContext, useEffect, useRef } from "react";
import { useLanguage } from "./preferences";
import { errorText } from "./ui";

import type { Stage } from "./plugins/PluginStage.tsx";

export const OpenPluginFile = createContext<{open:(stage:Stage)=>void;items:PluginNavigation[]}|null>(null);
export const FileMenuError = createContext<ShowError | null>(null);

export function useNewDrawing() {
  const plugins=useContext(OpenPluginFile);
  const drawing=plugins?.items.find(item=>item.source==="builtin" && item.editor==="excalidraw");
  return drawing && plugins?()=>plugins.open(drawing):undefined;
}

export function useOpenInEditor(call:PanelCall) {
  const plugins=useContext(OpenPluginFile);
  const onError=useContext(FileMenuError);
  const request=useRef(0);
  useEffect(()=>()=>{request.current++;},[call]);
  return (path:string,preview:()=>void)=>{
    const seq=++request.current;
    if(!plugins?.items.some(item=>item.source==="builtin" && item.openWith?.some(ext=>path.toLowerCase().endsWith("."+ext))))
      return preview();
    void call("panelOpenEditor",{path}).then(result=>{
      if(request.current!==seq)return;
      if(result)plugins.open(result);
      else preview();
    }).catch(reason=>{if(request.current===seq)onError?.(errorText(reason));});
  };
}

// Keep path resolution and OS actions in the main process. Only a preview
// selection should navigate the current panel or switch to another chat.
export function useFileMenu(call: PanelCall) {
  const tr = useLanguage();
  const onError = useContext(FileMenuError);
  const showPlugin = useContext(OpenPluginFile)?.open;
  return useCallback((event: React.MouseEvent, file: CommandArgs<"panelFileMenu">, preview: () => void) => {
    event.preventDefault();
    event.stopPropagation();
    onError?.("");
    document.getSelection()?.removeAllRanges();
    const rect = event.currentTarget.getBoundingClientRect();
    const pointer = event.clientX || event.clientY;
    const x = Math.round(pointer ? event.clientX : rect.left);
    const y = Math.round(pointer ? event.clientY : rect.bottom);
    call("panelFileMenu", { ...file, x, y, language: tr("zh", "en") })
      .then(action => {
        if (action === "preview") preview();
        else if (action) showPlugin?.(action);
      })
      .catch((error: unknown) => onError?.(errorText(error)));
  }, [call, tr, onError, showPlugin]);
}
