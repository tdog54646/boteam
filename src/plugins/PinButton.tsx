import { Pin, PinOff } from "lucide-react";
import type { PluginNavigation } from "../../shared/contracts/plugins.mts";
import { useLanguage } from "../preferences.tsx";
import { Button, IconButton } from "../ui.tsx";

export function PinButton({item,change,compact=false,disabled}:{
  item:PluginNavigation; change:(item:PluginNavigation)=>void; compact?:boolean; disabled?:boolean;
}) {
  const t=useLanguage();
  const label=item.pinned?t("从左侧导航栏取消固定","Unpin from sidebar"):t("固定到左侧导航栏","Pin to sidebar");
  const icon=item.pinned?PinOff:Pin;
  const props={icon,disabled,onClick:()=>change(item),"aria-pressed":item.pinned};
  return compact?<IconButton {...props} label={label}/>:
    <Button {...props} aria-label={label} title={label}>{item.pinned?t("取消固定","Unpin"):t("固定到左侧","Pin to sidebar")}</Button>;
}
