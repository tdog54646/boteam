import { useCallback, useEffect, useRef, useState } from "react";
import type { PluginNavigation } from "../../shared/contracts/plugins.mts";
import type { Invoke } from "../model.ts";
import { errorText } from "../ui.tsx";
import type { Stage } from "./PluginStage.tsx";

type CurrentStage={stage:Stage;key:string};

export function usePluginNavigation(invoke:Invoke,revision:number|undefined,onError:(error:string)=>void) {
  const [items,setItems]=useState<PluginNavigation[]>([]);
  const [current,setCurrent]=useState<CurrentStage>();
  const [refresh,setRefresh]=useState(0);
  const switching=useRef(false);
  useEffect(()=>{
    if(!revision){setItems([]);return;}
    let live=true;
    invoke("pluginNavigation",{}).then(data=>{if(live)setItems(data);}).catch(reason=>{
      if(live){setItems([]);onError(errorText(reason));}
    });
    return ()=>{live=false;};
  },[invoke,revision,onError,refresh]);
  const pin=useCallback(async (item:PluginNavigation)=>{
    try {
      await invoke("pluginPin",{id:item.launch.id,revision:item.launch.revision,pinned:!item.pinned});
      setRefresh(n=>n+1);
    }catch(error){onError(errorText(error));}
  },[invoke,onError]);
  const afterClose=useCallback(async (done:()=>void)=>{
    if(switching.current)return;
    if(!current){done();return;}
    switching.current=true;
    try {
      if(current.stage.editor && !await invoke("pluginEditorAction",{key:current.key,action:"close"}))return;
      if(!current.stage.editor)await invoke("pluginClosePanel",{key:current.key});
      setCurrent(item=>item?.key===current.key?undefined:item);
      done();
    }catch(reason){onError(errorText(reason));}
    finally{switching.current=false;}
  },[current,invoke,onError]);
  const open=useCallback((stage:Stage)=>{
    if(current?.stage.launch.id===stage.launch.id && !stage.fileRef)return;
    void afterClose(()=>setCurrent({stage,key:crypto.randomUUID()}));
  },[afterClose,current]);
  const dismiss=useCallback((key:string)=>setCurrent(item=>item?.key===key?undefined:item),[]);
  const active=items.find(item=>item.launch.id===current?.stage.launch.id);
  return {items,pin,current,active,open,afterClose,dismiss};
}
