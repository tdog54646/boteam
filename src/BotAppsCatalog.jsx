import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Check, ChevronRight, Plus, Search } from "lucide-react";
import { connectorCategories, curatedComposioApps, searchableComposioApps } from "../shared/bot-connector-catalog.mjs";
import { ConnectorBrand } from "./ConnectorBrand";
import { useLanguage } from "./preferences";
import { Button, Modal, Notice, errorText } from "./ui";

function CategoryFilters({categories,view,onPick}) {
  const t = useLanguage();
  const row = useRef(null), mirror = useRef(null);
  const [shown,setShown] = useState(categories.length), [focused,setFocused] = useState(null);
  const labels = categories.map(key => t(...connectorCategories[key]));
  const selected = view === "catalog" ? "composio" : view;
  const fixed = ["all","composio","custom"];
  useLayoutEffect(() => {
    function measure() {
      const widths = [...mirror.current.children].map(node => node.offsetWidth + 6);
      const available = row.current.clientWidth + 6;
      const pinned = widths.slice(0,3).reduce((a,b)=>a+b,0);
      const sizes = widths.slice(4);
      let used = pinned + sizes.reduce((a,b)=>a+b,0);
      let count = sizes.length, more = widths[3];
      while (used + (count < sizes.length ? more : 0) > available && count) {
        count--;
        used -= sizes[count];
        more = Math.max(more, sizes[count] + 14);
      }
      setShown(count);
    }
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(row.current);
    observer.observe(mirror.current);
    return () => observer.disconnect();
  },[categories.join("|"),t]);
  const hidden = categories.slice(shown);
  const keys = ["all",...categories.slice(0,shown),...(hidden.length ? ["more"] : []),"composio","custom"];
  const selectedChip = hidden.includes(selected) ? "more" : keys.includes(selected) ? selected : "all";
  const tabStop = keys.includes(focused) ? focused : selectedChip;
  const moreLabel = t("更多","More");
  function navigate(event) {
    if (event.target.tagName==="SELECT" && ["ArrowUp","ArrowDown"].includes(event.key)) return;
    const next = {ArrowRight:1,ArrowLeft:-1,ArrowDown:1,ArrowUp:-1,Home:"first",End:"last"}[event.key];
    if (!next) return;
    const buttons = [...row.current.querySelectorAll("[data-filter]")];
    const current = buttons.indexOf(event.target);
    if (current < 0) return;
    event.preventDefault();
    const index = next === "first" ? 0 : next === "last" ? buttons.length-1 : (current+next+buttons.length)%buttons.length;
    buttons[index].focus();
  }
  return <div className="connector-filter-wrap">
    <div className="connector-filters" ref={row} role="radiogroup" aria-label={t("应用分类","App categories")} onKeyDown={navigate}
      onFocus={e=>setFocused(e.target.dataset.filter)} onBlur={e=>{if(!e.currentTarget.contains(e.relatedTarget))setFocused(null);}}>
      {keys.map(key => key === "more" ? <select key={key} data-filter={key} tabIndex={tabStop===key ? 0 : -1} aria-label={t("更多分类","More categories")}
        data-selected={hidden.includes(selected)} value={hidden.includes(selected) ? selected : ""} onChange={e=>onPick(e.target.value)}>
        <option value="" disabled>{moreLabel}</option>{hidden.map(value=><option key={value} value={value}>{t(...connectorCategories[value])}</option>)}
      </select> : <button key={key} type="button" data-filter={key} tabIndex={tabStop===key ? 0 : -1} role="radio" aria-checked={key === selected}
        onClick={()=>onPick(key)}>{t(...connectorCategories[key])}</button>)}
    </div>
    <div aria-hidden="true" ref={mirror} className="connector-filter-measure">
      {[...fixed.map(key=>t(...connectorCategories[key])),moreLabel,...labels].map((label,i)=><span key={i}>{label}</span>)}
    </div>
  </div>;
}

function AddedButton({entries,pressed,onClick}) {
  const t = useLanguage();
  if (!entries.length) return null;
  return <button className="connector-added-toggle" aria-pressed={pressed} type="button" onClick={onClick}>
    <span className="connector-faces" aria-hidden="true">{entries.slice(0,3).map(item=><ConnectorBrand key={item.key} brand={item.brand}/>)}
      {entries.length > 3 && <span>+{entries.length-3}</span>}</span>
    {t(`已添加 ${entries.length} 个`,`${entries.length} added`)}<ChevronRight size={14}/>
  </button>;
}

function CatalogGroup({title,count,rows,onChoose,onManage,owned,action,note}) {
  const t = useLanguage();
  return <section aria-label={title}>
    <div className="connector-group-heading"><h3>{title} {count != null && <span>{count}</span>}</h3>{action}</div>
    {note && <p className="connector-group-note">{note}</p>}
    <ul>{rows.map(item=>{
      const added = owned(item);
      const native = ["slack","github","linear"].includes(item.route);
      const pending = !added && item.wait;
      const label = added ? t("管理","Manage") : pending ? t("正在登录","Signing in") :
        ["events","webhooks"].includes(item.route) ? t("设置","Set up") : t("添加","Add");
      return <li key={item.key}>
        <span className="connector-logo-badge"><ConnectorBrand brand={item.brand}/>
          {added && <span className="connector-check"><Check size={10} strokeWidth={3}/></span>}</span>
        <div className="connector-copy"><strong title={item.name}>{item.name}{item.tag && <em>{item.tag}</em>}</strong>
          <small title={item.detail}>{item.detail}</small></div>
        {added && native && <button type="button" className="connector-another" onClick={()=>onChoose(item)}
          aria-label={item.route === "github" ? t("添加其他组织","Add another org") : t("添加其他工作区","Add another workspace")}>
          {item.route === "github" ? t("添加组织","Add org") : t("添加工作区","Add workspace")}</button>}
        <button type="button" className="connector-pill" aria-label={label+" "+item.name}
          onClick={()=>added ? onManage() : onChoose(item)}>{label}</button>
      </li>;
    })}</ul>
  </section>;
}

export function BotAppsCatalog({bot,invoke,apps,custom,events,channels,entries,composio,step,renderStep,onChoose,onClose}) {
  const t = useLanguage();
  const [query,setQuery] = useState(""), [view,setView] = useState("all"), [expanded,setExpanded] = useState(false);
  const [listing,setListing] = useState(null), [revision,setRevision] = useState(0);
  const input = useRef(null), list = useRef(null), request = useRef(0);
  const q = query.trim().toLocaleLowerCase();
  const remote = Boolean(composio?.hasKey && (view === "catalog" || (q && view !== "mine" && view !== "custom")));
  useEffect(() => {
    const generation = ++request.current;
    setListing(null);
    if (!remote) return;
    const timeout = setTimeout(async () => {
      try {
        const next = await invoke("botServices",{id:bot.id,action:"apps",search:q});
        if (request.current === generation) setListing(next);
      } catch(e) {if (request.current === generation) setListing({error:errorText(e)});}
    },q ? 200 : 0);
    return ()=>{clearTimeout(timeout); request.current++;};
  },[remote,q,revision,bot.id,invoke]);
  async function more() {
    const generation = request.current;
    if (!listing?.cursor || listing.busy) return;
    setListing({...listing,busy:true});
    try {
      const next = await invoke("botServices",{id:bot.id,action:"apps",search:q,cursor:listing.cursor});
      if (request.current === generation) setListing({...next,apps:[...listing.apps,...next.apps]});
    } catch(e) {if (request.current === generation) setListing({...listing,error:errorText(e),busy:false});}
  }
  function pick(next) {setView(next);setQuery("");if(list.current)list.current.scrollTop=0;}
  function matches(item) {return [item.name,item.detail].some(value=>value?.toLocaleLowerCase().includes(q));}
  const mine = [...new Map(entries.map(e=>[e.catalogKey || e.key,e])).values()].map(entry=>{
    const direct = apps.find(a=>a.key===entry.catalogKey);
    return direct ? {...direct,catalogKey:direct.key,tag:entry.tag} : entry;
  }).sort((a,b)=>a.name.localeCompare(b.name));
  const owned = item => mine.some(e=>e.catalogKey === item.key || e.key === item.key);
  const toApp = a => ({key:"composio:"+a.slug,brand:a.slug,name:a.name,slug:a.slug,route:"service",
    detail:Array.isArray(a.description) ? t(...a.description) : a.description,
    wait:composio?.waits?.find(w=>w.app===a.slug)});
  const allCurated = curatedComposioApps.map(toApp);
  const available = allCurated.filter(a=>!owned(a));
  const preview = view === "all" && !expanded && available.length > 6;
  const remoteApps = (listing?.apps || []).map(toApp);
  const curatedHits = q ? searchableComposioApps.map(toApp).filter(matches) : [];
  const serviceRows = q ? [...curatedHits,...remoteApps.filter(a=>!curatedHits.some(hit=>hit.key===a.key))]
    .map(a=>({...a,tag:t("通过 Composio","via Composio")})) : preview ? available.slice(0,6) : available;
  const category = Object.hasOwn(connectorCategories,view) ? t(...connectorCategories[view]) : "";
  const direct = apps.filter(a=>(view === "all" || a.category === view) && matches(a))
    .map(a=>({...a,tag:mine.find(e=>e.catalogKey===a.key)?.tag}));
  const customRows = custom.filter(matches);
  if (q && ["all","composio"].includes(view) && matches(events)) customRows.push(events);
  if (q && ["all","custom"].includes(view)) customRows.push(...channels.filter(matches));
  const searchRows = [...direct,...(["all","custom"].includes(view) ? customRows : view==="composio" ? customRows.filter(item=>item===events) : [])];
  const showComposio = !["mine","custom","catalog"].includes(view);
  const back = () => onChoose(null);
  const browse = () => composio?.hasKey ? pick("catalog") : onChoose({key:"composio-key",brand:"composio",name:"Composio",route:"composio-key"});
  const group = (title,rows,options={}) => <CatalogGroup {...{title,rows,owned,onChoose}} onManage={onClose} count={rows.length} {...options}/>;
  const noMatch = <div className="connector-no-match"><p>{view === "mine" ? t(`${bot.name} 的应用中没有与“${query}”匹配的结果。`,`Nothing on ${bot.name} matches “${query}”.`) :
    t(`没有与“${query}”匹配的应用。`,`No app matches “${query}”.`)}</p>
    {["all","custom","composio","catalog"].includes(view) ? <div className="form-actions">
      <Button onClick={()=>{setQuery("");input.current?.focus();}}>{t("清除搜索","Clear search")}</Button>
      <Button icon={Plus} onClick={()=>onChoose(custom[0])}>{t("通过 URL 添加","Add by URL")}</Button></div> :
      <Button onClick={()=>{setView("all");input.current?.focus();}}>{t("搜索所有应用","Search all apps")}</Button>}</div>;
  if (step) return renderStep({back,browse:()=>{back();pick("catalog");}});
  let results;
  const withComposio = t("通过 Composio","With Composio");
  if (view === "mine") {
    const rows = mine.filter(matches);
    results = rows.length ? group(t("已添加","Added"),rows) : noMatch;
  } else if (view === "catalog") {
    results = <><div className="connector-group-heading"><button type="button" onClick={()=>onChoose({key:"service-settings",brand:"composio",name:"Composio",route:"service-settings"})}>{t("管理项目密钥","Manage project key")}</button></div>
      {remoteApps.length ? group(t("Composio 应用","Composio apps"),remoteApps) : !listing ? <p role="status">{t("正在读取 Composio 应用…","Reading Composio’s apps…")}</p> : !listing.error && noMatch}
      {listing?.error && <><Notice>{listing.error}</Notice><Button onClick={()=>setRevision(n=>n+1)}>{t("重试","Try again")}</Button></>}
      {listing?.cursor && <Button busy={listing.busy} onClick={more}>{t("显示更多","Show more")}</Button>}</>;
  } else if (q) {
    results = <>{searchRows.length > 0 && group(t("应用","Apps"),searchRows)}
      {showComposio && serviceRows.length > 0 && group(withComposio,serviceRows)}
      {!searchRows.length && !(showComposio && serviceRows.length) && (remote && !listing ? <p role="status">{t("正在搜索…","Searching…")}</p> : noMatch)}</>;
  } else {
    results = <>
      {direct.length > 0 && group(view === "all" ? t("应用","Apps") : category,direct)}
      {["all","composio"].includes(view) && group(withComposio,serviceRows,{count:null,
        note:t("通过你的 Composio 账号登录。","Signs in through your Composio account."),
        action:<button type="button" onClick={preview ? ()=>setExpanded(true) : browse}>{preview ? t("显示更多","Show more") : t("浏览 Composio 应用","Browse Composio apps")}</button>})}
      {["all","custom"].includes(view) && group(t("自定义","Custom"),customRows,{count:null})}
      {view === "composio" && group(t("项目事件","Project events"),[events],{count:null})}
      {view === "custom" && channels.length > 0 && group(t("频道","Channels"),channels)}
    </>;
  }
  const searchLabel = view === "mine" ? t("搜索已添加的应用","Search added apps") :
    view === "catalog" ? t("搜索 Composio 应用","Search Composio apps") : t("搜索应用","Search apps");
  return <Modal title={t(`向 ${bot.name} 添加应用`,`Add apps to ${bot.name}`)} wide className="connector-catalog" onClose={onClose}
    headerAction={<AddedButton entries={mine} pressed={view === "mine"} onClick={()=>pick(view === "mine" ? "all" : "mine")}/>}>
    <div className="connector-catalog-tools"><div className="connector-search-line"><label className="connector-search"><Search size={16}/>
      <input ref={input} data-autofocus type="search" aria-label={searchLabel} placeholder={searchLabel} value={query} onChange={e=>setQuery(e.target.value)}/></label>
      <Button icon={Plus} onClick={()=>onChoose(custom[0])}>{t("通过 URL 添加","Add by URL")}</Button></div>
      <CategoryFilters categories={[...new Set(apps.map(a=>a.category))]} view={view} onPick={pick}/></div>
    <div ref={list} className="connector-catalog-body">{results}</div>
  </Modal>;
}
