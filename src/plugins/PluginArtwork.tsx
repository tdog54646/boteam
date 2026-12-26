import { Blocks } from "lucide-react";
import type { EditorId } from "../../shared/contracts/plugins.mts";
import { editors } from "../../shared/plugin-editors.mts";

export function PluginArtwork({editor}:{editor?:EditorId}) {
  return <span className="plugin-artwork" aria-hidden="true">
    {editor?<img src={"./plugin-covers/"+editor+"/"+editors[editor].cover} alt=""/>:<Blocks size={22}/>}
  </span>;
}
