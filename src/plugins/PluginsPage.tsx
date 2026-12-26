import { useEffect, useRef, useState } from "react";
import {
  BadgeCheck, BookOpen, Check, ChevronDown, ChevronRight, CodeXml, Columns3, Ellipsis, FileCheck2,
  FileUp, Globe, Languages, ListFilter, PenLine, Plug, Plus, RefreshCw, Search, Zap, type LucideIcon,
} from "lucide-react";
import type { EditorId, PluginCategory, PluginListing, PluginNavigation, PluginPreview, RegistryPackage } from "../../shared/contracts/plugins.mts";
import type { PluginReplies } from "../../shared/plugin-commands.mts";
import type { Invoke, OpenBotHome, RendererState, SelectPage, Translate } from "../model.ts";
import { usePreferences } from "../preferences.tsx";
import { Button, IconButton, Notice, Spinner, errorText } from "../ui.tsx";
import { filterPlugins, pluginInTab, pluginText, type PluginFilters, type Language } from "./catalog.ts";
import { RegistryDialog } from "./RegistryDialog.tsx";
import type { Stage } from "./PluginStage.tsx";
import { EditorDetail } from "./EditorDetail.tsx";
import { PinButton } from "./PinButton.tsx";
import { PluginArtwork } from "./PluginArtwork.tsx";
import { PluginDialog, type PluginSelection } from "./PluginDialog.tsx";
import "./plugins.css";

const categories: Record<PluginCategory, [LucideIcon, string, string]> = {
  productivity: [Zap, "效率", "Productivity"],
  coding: [CodeXml, "编程", "Coding"],
  language: [Languages, "翻译", "Translation"],
  planning: [Columns3, "项目管理", "Planning"],
  writing: [PenLine, "写作", "Writing"],
  integration: [Plug, "集成", "Integrations"],
  reference: [BookOpen, "资料与模板", "Reference & templates"],
};

type MenuOption = {label: string; action: () => void; icon?:LucideIcon; selected?:boolean};
function Dropdown({label, icon:Icon, options, primary, active}: {
  label:string; icon:LucideIcon; options:MenuOption[]; primary?:boolean; active?:boolean;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const outside = (event:Event) => {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setOpen(false);
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    root.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus();
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
    };
  }, [open]);
  function close() {
    setOpen(false);
    root.current?.querySelector("button")?.focus();
  }
  return <div className="plugins-dropdown" ref={root} onKeyDown={event => {
    if (!open) return;
    if (event.key === "Escape") {
      event.stopPropagation();
      close();
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const rows = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
      const i = rows.findIndex(row => row === document.activeElement);
      rows[(i + (event.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length]?.focus();
    }
  }}>
    <button type="button" aria-label={label} title={label} aria-expanded={open} aria-haspopup="menu"
      className={primary ? "btn secondary plugins-add" : "icon-btn" + (active ? " active" : "")}
      onClick={() => setOpen(value => !value)}>
      <Icon size={17} strokeWidth={1.85}/>{primary && <>{label}<ChevronDown size={15}/></>}
    </button>
    {open && <div className="plugins-popover" role="menu" aria-label={label}>
      {options.map(({label, action, icon:ItemIcon, selected}) =>
        <button type="button" role="menuitem" key={label} onClick={() => { close(); action(); }}>
          {ItemIcon && <ItemIcon size={15}/>}{label}{selected && <Check size={14}/>}
        </button>)}
    </div>}
  </div>;
}

function Shortcut({binding}: {binding:string}) {
  const mac = /Mac/i.test(navigator.platform);
  const keys = binding.split("+");
  const keyName = (key:string) => {
    if (key === "Mod") return mac ? "⌘" : "Ctrl";
    if (mac && key === "Alt") return "⌥";
    if (mac && key === "Shift") return "⇧";
    return key;
  };
  return <span className="plugins-keys">{keys.map(key => <kbd key={key}>{keyName(key)}</kbd>)}</span>;
}

function categoryName(category: PluginCategory, t:Translate) {
  const [,zh,en] = categories[category];
  return t(zh,en);
}

function Listing({entry, index, language, onOpen, busy, launch, item, pin}: {
  item?:PluginNavigation; pin:(item:PluginNavigation)=>void;
  launch:(entry:PluginListing)=>void; entry:PluginListing; index:number; language:Language; onOpen:()=>void; busy:boolean;
}) {
  const {t} = usePreferences();
  const {install,source} = entry;
  const name = pluginText(entry.name,language);
  const description = pluginText(entry.description,language);
  const builtin = source === "builtin";
  const status = install?.blockedReason ? t("已停用","Suspended") : install?.quarantined ? t("已隔离", "Quarantined") :
    install?.candidate ? t("更新待审", "Review update") : entry.update ? t("有更新", "Update available") :
      install?.enabled ? t("已启用", "Enabled") : t("未启用", "Disabled");
  return <article className="plugin-listing">
    <button className="plugin-open" type="button" onClick={onOpen} disabled={busy} title={description} aria-label={name}>
      <span className="plugin-rank">{index}</span>
      <PluginArtwork editor={builtin ? entry.editor : undefined}/>
      <span className="plugin-copy">
        <span className="plugin-title"><strong dir="auto">{name}</strong>
          {builtin && <BadgeCheck size={14} aria-label={t("系统默认","System default")}/>}</span>
        <span className="plugin-description" dir="auto">{description}</span>
        <span className="plugin-meta">
          <span>{builtin ? t("系统默认","System default") : source==="local" ? t("本地文件", "Local file") : entry.release?.publisher??t("订阅源","Subscription")} · {categoryName(entry.category,t)}</span>
          {entry.retired && <small>{t("已下架", "Retired")}</small>}
          {source==="local" && <small>{t("未验证", "Unverified")}</small>}
          {entry.release && <small>{entry.release.expires<=Date.now()?t("已过期","Expired"):t("已签名","Signed")}</small>}
          {entry.execution==="trusted-worker" && <small>{t("本机代码","Native code")}</small>}
          {entry.scope==="private" && <small>{t("私聊","Private chat")}</small>}
          {install && <small data-enabled={install.enabled}>{status}</small>}
        </span>
      </span>
    </button>
    {item && <PinButton compact item={item} change={pin} disabled={busy}/>}
    {install?.enabled && entry.scope==="workspace" && <Button className="plugin-launch" variant="primary" disabled={busy}
      onClick={()=>launch(entry)}>{t("打开","Open")}</Button>}
    <Button className="plugin-review" onClick={onOpen} disabled={busy}>
      {install ? t("管理", "Manage") : t("审核并安装", "Review & install")}
    </Button>
  </article>;
}

async function readCatalog(invoke:Invoke, live:()=>boolean) {
  const catalog = await invoke("pluginList", {});
  while (live() && catalog.entries.length < catalog.total) {
    const part = await invoke("pluginList", {offset:catalog.entries.length});
    if (part.revision !== catalog.revision || !part.entries.length) throw new Error("插件目录已变化，请刷新。");
    catalog.entries.push(...part.entries);
  }
  return catalog;
}

export interface PluginPageProps {
  navigation:PluginNavigation[]; pin:(entry:PluginNavigation)=>void; openStage:(stage:Stage)=>void;
  state:RendererState; invoke:Invoke; select:SelectPage; openBotHome:OpenBotHome; initialBot:string;
}

export function PluginsPage(props: PluginPageProps) {
  const {state,invoke,select} = props;
  const {t,language:locale,shortcuts} = usePreferences();
  const language = locale === "en" ? "en" : "zh";
  const [catalog,setCatalog] = useState<PluginReplies["pluginList"]>();
  const [reload,setReload] = useState(0);
  const [loading,setLoading] = useState(true);
  const [error,setError] = useState("");
  const [selection,setSelection] = useState<PluginSelection>();
  const [editor,setEditor] = useState<EditorId>();
  function launch(entry:PluginListing) {
    if (!entry.install?.enabled || entry.scope!=="workspace") return;
    const {id,revision} = entry.install;
    setSelection(undefined);
    props.openStage({launch:{id,revision},name:entry.name,source:entry.source,editor:entry.editor});
  }
  const [picking,setPicking] = useState(false);
  const [query,setQuery] = useState("");
  const [source,setSource] = useState<PluginFilters["source"]>();
  const [registries,showRegistries] = useState(false);
  const [selectedCategory,setCategory] = useState<PluginCategory>();
  const [tab,setTab] = useState<PluginFilters["tab"]>("all");
  const [order,setOrder] = useState<PluginFilters["order"]>("featured");
  const search = useRef<HTMLInputElement>(null);
  useEffect(() => {
    let live = true;
    setLoading(true);
    setError("");
    readCatalog(invoke, () => live).then(result => {
      if (live) setCatalog(result);
    }).catch(reason => { if (live) setError(errorText(reason)); }).finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [state.pluginRevision,invoke,reload]);
  useEffect(() => {
    function find(event:KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing || selection || editor || registries || !(event.metaKey || event.ctrlKey) || event.key !== "f") return;
      event.preventDefault();
      search.current?.select();
    }
    document.addEventListener("keydown",find);
    return () => document.removeEventListener("keydown",find);
  },[selection,editor,registries]);
  async function pick(builtin?:string, checkOnly=false, registry?:RegistryPackage) {
    if (picking) return;
    setPicking(true);
    setError("");
    try {
      const preview:PluginPreview | null = await invoke("pluginPick",{builtin,registry,checkOnly,language});
      if (preview) setSelection({preview,checkOnly});
    } catch (reason) { setError(errorText(reason)); }
    finally { setPicking(false); }
  }
  const entries = catalog?.entries ?? [];
  const installed = entries.filter(item => item.install).length;
  const retired = entries.filter(item => item.retired).length;
  const tabs = [
    ["all", retired ? t("目录","Catalog") : t("全部", "All"), entries.length - retired],
    ["installed", t("已安装", "Installed"), installed],
    ["available", t("未安装", "Not installed"), entries.length - installed],
  ] as const;
  function categoriesFor(next: PluginFilters["tab"]) {
    const keys = (Object.keys(categories) as PluginCategory[]).filter(key=>
      entries.some(item=>item.category===key && pluginInTab(item,next)));
    return keys.length > 1 ? keys : [];
  }
  const listedCategories = categoriesFor(tab);
  const category = selectedCategory && listedCategories.includes(selectedCategory) ? selectedCategory : undefined;
  const visible = filterPlugins(entries,{language,query,tab,category,source,order});
  const filtered = !!(source || category || query.trim() || order !== "featured");
  function reset() {
    setSource(undefined); setCategory(undefined); setQuery(""); setOrder("featured"); setTab("all");
  }
  const apps = visible.filter(item=>item.scope);
  const templates = visible.filter(item=>!item.scope);
  const group = (rows:PluginListing[]) => <div className="plugins-grid">
    {rows.map((entry,i)=><Listing key={entry.source+":"+entry.id} entry={entry} language={language} index={i+1} launch={launch}
      item={props.navigation.find(item=>item.launch.id===entry.install?.id)} pin={props.pin}
      busy={picking} onOpen={()=>entry.source==="builtin" && entry.editor ? setEditor(entry.editor) : entry.install ? setSelection({id:entry.install.id}) :
        entry.source!=="builtin" && entry.source!=="local" ? void pick(undefined,false,{id:entry.id,source:entry.source}) : void pick(entry.id)}/>)}
  </div>;
  const focusBot = state.bots.find(bot => bot.id === props.initialBot);
  const focus = selection && "id" in selection ? entries.find(entry => entry.install?.id === selection.id) : undefined;
  const heading = category ? categoryName(category,t) : query.trim() ? t("搜索结果", "Search results")
    : tab === "installed" ? t("已安装", "Installed") : tab === "available" ? t("可安装", "Available")
      : source === "local" ? t("本地插件", "Local plugins") : apps.length ? t("应用插件", "Apps") : t("模板与命令","Templates and commands");
  const system=entries.find(row=>row.source==="builtin" && row.editor===editor);
  return <>
    <div className="page-scroll plugins-page" hidden={!!editor && !!system}>
      <section className="plugins-content" aria-labelledby="plugins-title">
        <header className="plugins-heading">
          <div><h1 id="plugins-title">{t("插件", "Plugins")}</h1>
            <p>{t("在工作台里打开工具，编辑文件，扩展会话", "Open tools, edit files and extend chats in your workspace")}
              {shortcuts.openPlugins && <Shortcut binding={shortcuts.openPlugins}/>}</p>
          </div>
          <div className="plugins-heading-actions">
            <Dropdown primary icon={Plus} label={t("添加插件","Add plugin")} options={[
              {label:t("从本地文件安装","Install from file"),icon:FileUp,action:()=>void pick()},
              {label:t("插件订阅源","Plugin sources"),icon:Globe,action:()=>showRegistries(true)},
              {label:t("仅校验清单","Validate manifest"),icon:FileCheck2,action:()=>void pick(undefined,true)},
            ]}/>
            <Dropdown icon={Ellipsis} label={t("更多插件操作","More plugin actions")} options={[
              {label:t("原生插件与技能","Native plugins and skills"),icon:Plug,action:()=>select("extensions")},
              {label:t("键盘快捷键","Keyboard shortcuts"),icon:Columns3,action:()=>select("shortcuts")},
            ]}/>
          </div>
        </header>
        <div className="plugins-toolbar">
          <div className="plugins-tabs" role="group" aria-label={t("安装状态","Installation")}>
            {tabs.map(([key,title,n]) => <button key={key} type="button" aria-pressed={tab===key}
              onClick={() => {
                if (!category || !categoriesFor(key).includes(category)) setCategory(undefined);
                setTab(key);
              }}>{title} <span>{n}</span></button>)}
          </div>
          <label className="plugins-search"><Search size={17}/>
            <input ref={search} type="search" aria-label={t("搜索插件","Search plugins")} placeholder={t("搜索插件","Search plugins")}
              value={query} onChange={event=>setQuery(event.target.value)}/>
          </label>
          <Dropdown icon={ListFilter} label={t("筛选与排序","Filter and sort")} active={!!source || order!=="featured"} options={[
            {label:t("全部来源","All sources"),action:()=>setSource(undefined),selected:!source},
            {label:t("系统默认","System default"),action:()=>setSource("builtin"),selected:source==="builtin"},
            {label:t("本地文件","Local file"),action:()=>setSource("local"),selected:source==="local"},
            {label:t("签名订阅源","Signed catalogs"),action:()=>setSource("registry"),selected:!!source?.startsWith("registry")},
            {label:t("推荐顺序","Recommended order"),action:()=>setOrder("featured"),selected:order==="featured"},
            {label:t("按名称排序","Sort by name"),action:()=>setOrder("name"),selected:order==="name"},
          ]}/>
          <IconButton label={t("刷新插件目录","Refresh catalog")} icon={RefreshCw}
            className={loading ? "plugins-refreshing" : ""} disabled={loading} onClick={()=>setReload(value=>value+1)}/>
        </div>
        {listedCategories.length>0 && <div className="plugins-categories" role="group" aria-label={t("分类","Categories")}>
          {listedCategories.map(key => {
            const [Icon,zh,en] = categories[key];
            return <button key={key} type="button" aria-pressed={category===key}
              onClick={() => setCategory(key===category ? undefined : key)}><Icon size={16}/>{t(zh,en)}</button>;
          })}
        </div>}
        {catalog?.safeMode && <Notice>{t("安全模式已暂停所有工作台插件。正常重启后可重新使用。", "Safe mode is suspending all plugins. Restart normally to use them.")}</Notice>}
        {focusBot && <p className="plugin-note">{t("为以下 Bot 管理授权","Managing permissions for")} · {focusBot.name}</p>}
        <Notice>{error}</Notice>
        <div className="plugins-results-heading">
          <h2>{heading}</h2>
          <span>{apps.length ? t("· "+apps.length+" 个可运行的插件","· "+apps.length+" interactive apps") :
            t("· "+templates.length+" 个插件","· "+templates.length+" plugins")}</span>
          {filtered || tab!=="all" ? <button type="button" onClick={reset}>{t("清除筛选","Clear filters")}</button> :
            <button type="button" onClick={()=>setTab("installed")}>{t("管理已安装","Manage installed")}<ChevronRight size={14}/></button>}
        </div>
        {apps.length>0 && group(apps)}
        {apps.length>0 && templates.length>0 && <div className="plugins-results-heading">
          <h2>{t("模板与命令","Templates and commands")}</h2><span>· {templates.length}</span>
        </div>}
        {templates.length>0 && group(templates)}
        {!visible.length && <div className="plugins-empty">
          {loading ? <Spinner/> : <><p>{tab==="installed" && !installed ? t("还没有安装插件。","No installed plugins yet.") :
            t("没有符合条件的插件。","No matching plugins.")}</p>
            <Button onClick={reset}>{t("浏览全部插件","Browse all plugins")}</Button></>}
        </div>}
      </section>
    </div>
    {registries && <RegistryDialog invoke={invoke} onClose={()=>showRegistries(false)} reload={()=>setReload(n=>n+1)}
      browse={id=>{reset();setSource(id);showRegistries(false);}}/>}
    {editor && system && <EditorDetail key={editor} editor={editor} entry={system} entries={entries}
      navigation={props.navigation.find(item=>item.launch.id===system.install?.id)} pin={props.pin}
      invoke={invoke} language={language} launch={launch} choose={setEditor} safeMode={!!catalog?.safeMode}
      reload={()=>setReload(n=>n+1)} manage={()=>{if(system.install)setSelection({id:system.install.id});}}/>}
    {selection && <PluginDialog {...props} launch={launch} selection={selection} listing={focus} safeMode={!!catalog?.safeMode}
      language={language} setSelection={setSelection} reload={()=>setReload(n=>n+1)}/>}
  </>;
}
