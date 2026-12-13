import { Cable, Boxes, Webhook } from "lucide-react";
import { PlatformIcon } from "./ChannelPlatform";
import { platforms, platformType } from "../shared/channel-catalog.mts";

const logos = import.meta.glob<string>("./connector-brands/*.{svg,png}", { eager: true, import: "default" });

const tileColors: Record<string, string> = {
  linear: "#0b0b0c", vercel: "#0b0b0c", intercom: "#0b0b0c",
  sentry: "#362d59", context7: "#007a55", neon: "#000", supabase: "#1c1c1c", granola: "#b2c248",
};

// These marks from Composio fill their entire tile, including transparent areas.
const fullTiles: Record<string, string> = {
  box: "#0061d5", dropbox: "#0061fe", figma: "#000", hubspot: "#ff4800",
  miro: "#ffdd33", trello: "#fff", zendesk: "#12130e", zoom: "#0b5cff",
};

export function ConnectorBrand({ brand }: {brand: string}) {
  const key = platformType(brand);
  const asset = logos[`./connector-brands/${key}.svg`] || logos[`./connector-brands/${key}.png`];
  const Icon = key === "events" ? Webhook : key === "composio" ? Boxes : Cable;
  return <span className="connector-brand" data-brand={key} aria-hidden="true"
    style={{backgroundColor: tileColors[key] || fullTiles[key]}}>
    {asset ? <img src={asset} alt="" draggable="false" style={fullTiles[key] ? {width:"100%",height:"100%"} : undefined}/> :
      platforms.some(p => p.id === key) ? <PlatformIcon id={key}/> : <Icon size={19}/>}
  </span>;
}
