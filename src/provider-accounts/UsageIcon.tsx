import { AudioLines, Sparkle, Waves } from "lucide-react";
import { ProviderIcon } from "../ui";

export function UsageIcon({icon}:{icon:string}) {
  if (icon==="minimax") return <AudioLines className="provider-icon" color="#ff415e" size={17} aria-hidden/>;
  if (icon==="deepseek") return <Waves className="provider-icon" color="#3572ed" size={17} aria-hidden/>;
  if (icon==="gemini") return <Sparkle className="provider-icon" color="#5186ed" fill="#5186ed" size={17} aria-hidden/>;
  return <ProviderIcon provider={icon}/>;
}
