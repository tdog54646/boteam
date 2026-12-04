import React from "react";
import { Cable, Boxes, Webhook } from "lucide-react";
import { PlatformIcon } from "./ChannelPlatform";
import { platforms, platformType } from "../desktop/channels/catalog.mjs";

const logos = import.meta.glob("./connector-brands/*.svg", { eager: true, import: "default" });

export function ConnectorBrand({ brand }) {
  const key = platformType(brand);
  const asset = logos[`./connector-brands/${key}.svg`];
  const Icon = key === "events" ? Webhook : key === "composio" ? Boxes : Cable;
  return <span className="connector-brand" data-brand={key} aria-hidden="true">
    {asset ? <img src={asset} alt="" draggable="false"/> :
      platforms.some(p => p.id === key) ? <PlatformIcon id={key}/> : <Icon size={19}/>}
  </span>;
}
