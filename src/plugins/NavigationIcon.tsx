import { Blocks, ChartColumn, Clock, CodeXml, Database, FileText, Image, Notebook, PenTool, Table2, type LucideIcon } from "lucide-react";
import type { ReactElement } from "react";
import type { NavigationIcon } from "../../shared/contracts/plugins.mts";

export const navigationIcons:Record<NavigationIcon,LucideIcon> = {
  "pen-tool":PenTool, "file-text":FileText, table:Table2, image:Image, database:Database,
  blocks:Blocks, clock:Clock, code:CodeXml, notebook:Notebook, chart:ChartColumn,
};

// Each selected silhouette keeps its internal detail against the rail's active background.
const solid:Record<NavigationIcon,ReactElement> = {
  "pen-tool": <>
    <path fillRule="evenodd" d="m2.1 3.7 7.2 7.2a2.2 2.2 0 1 0 1.4-1.4L3.5 2.3l11.8 3.2c.6.2 1 .6 1.2 1.2l1.6 5.7-5.7 5.7-5.8-1.6c-.6-.2-1-.6-1.1-1.2z"/>
    <rect x="12.6" y="15.1" width="10" height="5" rx="1.4" transform="rotate(-45 17.6 17.6)"/>
  </>,
  "file-text": <path fillRule="evenodd" d="M6 1.5h7.4L21 9v11A2.5 2.5 0 0 1 18.5 22.5H6A2.5 2.5 0 0 1 3.5 20V4A2.5 2.5 0 0 1 6 1.5M13 3.6V8a1.5 1.5 0 0 0 1.5 1.5H19ZM7.3 12.2h9.8v1.7H7.3zm0 4h8v1.7h-8z"/>,
  table: <path fillRule="evenodd" d="M4 2h16a2.5 2.5 0 0 1 2.5 2.5v15A2.5 2.5 0 0 1 20 22H4a2.5 2.5 0 0 1-2.5-2.5v-15A2.5 2.5 0 0 1 4 2M4 8h4v4H4zm6 0h10v4H10zm-6 6h4v5.5H4zm6 0h10v5.5H10z"/>,
  image: <path fillRule="evenodd" d="M5 2h14a3 3 0 0 1 3 3v14a3 3 0 0 1-3 3H5a3 3 0 0 1-3-3V5a3 3 0 0 1 3-3M6 8a2 2 0 1 0 4 0 2 2 0 0 0-4 0m-1 10 4-4 2 2 5-6 4 4v5.5H5z"/>,
  database: <>
    <ellipse cx="12" cy="5" rx="9.9" ry="3.6"/>
    <path d="M2.1 8.2c4.3 3.1 15.5 3.1 19.8 0v4c0 4.9-19.8 4.9-19.8 0zm0 7c4.3 3.1 15.5 3.1 19.8 0V19c0 4.9-19.8 4.9-19.8 0z"/>
  </>,
  blocks: <>
    <rect x="1.2" y="4.8" width="8.4" height="8.4" rx="1.8"/>
    <rect x="14.4" y="1.2" width="8.4" height="8.4" rx="1.8"/>
    <rect x="1.2" y="14.4" width="8.4" height="8.4" rx="1.8"/>
    <rect x="10.8" y="14.4" width="8.4" height="8.4" rx="1.8"/>
  </>,
  clock: <path fillRule="evenodd" d="M1 12a11 11 0 1 0 22 0 11 11 0 1 0-22 0M11 5h2v6.5l4.4 2.6-1 1.8-5.4-3.2z"/>,
  code: <path d="m7 4 2 3-5 5 5 5-2 3-7-8zm10 0 7 8-7 8-2-3 5-5-5-5zM12 2h2L11 22H9z"/>,
  notebook: <path fillRule="evenodd" d="M5 1h13a3 3 0 0 1 3 3v16a3 3 0 0 1-3 3H5zM2 5h6v2H2zm0 6h6v2H2zm0 6h6v2H2zM15 3h2v18h-2z"/>,
  chart: <path d="M2 3h2v17h18v2H2zm5 7h3v8H7zm5-8h3v16h-3zm5 5h3v11h-3z"/>,
};

export function PluginIcon({icon,active=false,size=20}:{icon:NavigationIcon;active?:boolean;size?:number}) {
  const Outline=navigationIcons[icon];
  return active ? <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
    {solid[icon]}
  </svg> : <Outline size={size} strokeWidth={1.8} aria-hidden="true"/>;
}
