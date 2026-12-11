import React,{useState} from "react";
import { GitPullRequest, MessagesSquare } from "lucide-react";
import { useLanguage } from "./preferences";

function prUrl(link) {
  const ref = /^([\w.-]+)\/([\w.-]+)#([1-9]\d*)$/.exec(link.ref);
  const url = link.url ?? (ref ? `https://github.com/${ref[1]}/${ref[2]}/pull/${ref[3]}` : "");
  const path = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/[1-9]\d*\/?$/i.exec(url);
  return path && !path.slice(1).some(segment => segment === "." || segment === "..") ? url : null;
}

export function BotItemLinks({links = [],onOpenChat,onOpenUrl}) {
  const t=useLanguage(), [limit,setLimit]=useState(50);
  const visible=links.filter(link => (link.kind==="dispatch" && link.chatId) || (link.kind==="pr" && prUrl(link)));
  if (!visible.length) return null;
  const rows=visible.toSorted((a,b)=>Number(a.kind==="pr")-Number(b.kind==="pr"));
  const shown=rows.length<=limit+1 ? rows : rows.slice(0,limit);
  return <section className="item-linked" aria-label={t("关联工作","Linked work")}><h3>{t("关联工作","Linked work")}</h3>
    {shown.map(link=>{
      const worker=link.kind==="dispatch", Icon=worker ? MessagesSquare : GitPullRequest;
      return <button type="button" key={link.kind+":"+link.ref} title={[link.title,link.ref,link.state].filter(Boolean).join(" · ")}
        data-web-link={worker ? undefined : prUrl(link)}
        onClick={()=>worker ? onOpenChat(link.chatId) : onOpenUrl(prUrl(link))}>
        <Icon size={14} aria-hidden="true"/><span>{link.title || link.ref}</span></button>;
    })}
    {shown.length<rows.length && <button type="button" className="item-more" onClick={()=>setLimit(n=>n+50)}>
      {t(`再显示 ${Math.min(50,rows.length-shown.length)} 项`,`Show ${Math.min(50,rows.length-shown.length)} more`)}</button>}
  </section>;
}
