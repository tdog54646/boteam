import { useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { Archive, MessageSquare, Search, UsersRound } from "lucide-react";
import { chatSearch } from "./chatSearch.ts";
import { ChatRowTitle } from "./ChatRowTitle.tsx";
import { useLanguage } from "./preferences.tsx";
import { shortDate } from "./SidebarParts.tsx";
import { Notice, Spinner } from "./ui.tsx";
import type { WorkspaceProps } from "./model.ts";
import { useMessageResults } from "./workspace/useQuery.ts";
import "./chat-search.css";

interface SearchOptions {
  query:string;
  projectId:string;
  botId:string;
  days:number;
  includeArchived:boolean;
  count:number;
}
export interface SearchPosition {
  options:SearchOptions;
  top:number;
  messageId?:string;
}
interface Props extends Pick<WorkspaceProps,"state"|"invoke"> {
  position:RefObject<SearchPosition | null>;
  select(chatId:string,messageId?:string):void;
  prepareConversation():void;
}

const pageSize = 32;
const initial = {query:"",projectId:"",botId:"",days:0,includeArchived:false,count:pageSize};
export function ChatSearch({ state, invoke, select, prepareConversation, position }: Props) {
  const t = useLanguage();
  const [options,setOptions] = useState(() => position.current?.options ?? initial);
  const { query, projectId, botId, days, includeArchived, count } = options;
  const term = query.trim();
  const list = useRef<HTMLDivElement>(null);
  const restore = useRef(position.current);
  const since = useMemo(() => days ? Date.now() - days*86400000 : undefined, [days]);
  const found = useMessageResults(invoke, {
    scope:"messages",query:term,includeArchived,projectId:projectId || undefined,botId:botId || undefined,since,
  },state.revision,count);
  const { chats, projects, bots } = state;
  const chatById = useMemo(() => new Map(chats.map(c => [c.id,c])), [chats]);
  const projectNames = useMemo(() => new Map(projects.map(p => [p.id,p.name])), [projects]);
  const hidden = state.delegation.continuationInputs;
  const matches = useMemo(() => {
    const eligible = chats.filter(c => (!projectId || c.projectId === projectId) &&
      (!botId || c.members.includes(botId)) && (!since || Date.parse(c.updatedAt) >= since));
    return chatSearch(eligible,projects,hidden,includeArchived)(term,[]);
  },[chats,projects,hidden,term,includeArchived,projectId,botId,since]);
  const hits = (found.data?.hits ?? []).filter(hit => {
    const chat = chatById.get(hit.chatId);
    return chat && (includeArchived || !chat.archived) && !hidden.has(hit.messageId);
  });
  const more = found.data?.next || hits.length > count;
  const loading = found.loading || !!found.data?.next && found.data.hits.length < count;
  useLayoutEffect(() => {
    if (!loading && list.current && restore.current) {
      list.current.scrollTop = restore.current.top;
      restore.current = null;
    }
  },[loading]);
  function update(patch:Partial<SearchOptions>) {
    position.current = null;
    restore.current = null;
    if (list.current) list.current.scrollTop = 0;
    setOptions(old => ({...old,...patch,count:pageSize}));
  }
  function open(chatId:string,messageId?:string) {
    position.current = { options, messageId, top:list.current?.scrollTop ?? 0 };
    select(chatId,messageId);
  }
  const preload = {onPointerEnter:prepareConversation,onFocus:prepareConversation};
  return <div className="quick-search">
    <label className="quick-search-input">
      <Search size={16}/>
      <input autoFocus data-autofocus type="search" maxLength={4096}
        aria-label={t("搜索会话名称或消息", "Search chat names or messages")}
        placeholder={t("搜索聊天、消息、项目或文件夹", "Search chats, messages, projects or folders")}
        value={query} onChange={e => update({query:e.target.value})}/>
      {loading && <Spinner size={14}/>}
    </label>
    <div className="message-filters">
      <select aria-label={t("筛选项目","Filter by project")} value={projectId} onChange={e => update({projectId:e.target.value})}>
        <option value="">{t("所有项目","All projects")}</option>
        {projectId && !projectNames.has(projectId) && <option disabled value={projectId}>{t("项目已移除","Project removed")}</option>}
        {projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
      </select>
      <select aria-label={t("筛选 Bot","Filter by bot")} value={botId} onChange={e => update({botId:e.target.value})}>
        <option value="">{t("所有 Bot","All bots")}</option>
        {botId && !bots.some(b => b.id === botId && !b.archived) && <option disabled value={botId}>{t("Bot 不可用","Bot unavailable")}</option>}
        {bots.filter(b => !b.archived).map(b => <option key={b.id} value={b.id}>{b.name}</option>)}
      </select>
      <select aria-label={t("筛选时间","Filter by time")} value={days} onChange={e => update({days:Number(e.target.value)})}>
        <option value={0}>{t("全部时间","All time")}</option>
        {[1,7,30,90].map(n => <option key={n} value={n}>{n === 1 ? t("过去 24 小时","Last 24 hours") : t("近 "+n+" 天","Last "+n+" days")}</option>)}
      </select>
      <label><input type="checkbox" checked={includeArchived} onChange={e => update({includeArchived:e.target.checked})}/>
        {t("包含归档","Include archived")}</label>
    </div>
    <div className="search-results" ref={list} aria-busy={loading}>
      {found.error && <Notice>{found.error}</Notice>}
      {term && matches.length > 0 && <h3>{t("会话和项目","Chats and projects")}</h3>}
      {matches.map(chat => {
        const Icon = chat.archived ? Archive : chat.kind === "group" ? UsersRound : MessageSquare;
        return <button key={chat.id} {...preload} onClick={() => open(chat.id)}>
          <Icon size={16}/><ChatRowTitle>{chat.name}</ChatRowTitle>
          {chat.projectId && projectNames.has(chat.projectId) && <small className="search-result-project">{projectNames.get(chat.projectId)}</small>}
          <time>{shortDate(chat.updatedAt)}</time>
        </button>;
      })}
      {hits.length > 0 && <h3>{t("消息","Messages")}</h3>}
      {hits.slice(0,count).map(hit => {
        const chat = chatById.get(hit.chatId)!;
        const {name,author,createdAt,snippet} = hit.detail!;
        const date = new Date(createdAt);
        const speaker = author === "user" && name === "我" ? t("我","You") : name;
        const source = [chat.projectId && projectNames.get(chat.projectId),chat.name].filter(Boolean).join(" / ");
        return <button key={hit.messageId} className="message-result" data-match={hit.messageId}
          aria-current={position.current?.messageId === hit.messageId ? "true" : undefined}
          {...preload} onClick={() => open(chat.id,hit.messageId)}>
          <span className="message-result-info">
            <strong>{speaker}</strong>
            {chat.archived && <small>{t("已归档","Archived")}</small>}
            <span title={source}>{source}</span>
            <time dateTime={createdAt}>{Number.isFinite(date.getTime()) ?
              date.toLocaleString(t("zh-CN","en-US"),{dateStyle:"medium",timeStyle:"short"}) : createdAt}</time>
          </span>
          <span className="message-snippet">{snippet.before}<mark>{snippet.match}</mark>{snippet.after}</span>
        </button>;
      })}
      {more && <button type="button" className="search-more" disabled={loading} onClick={() =>
        setOptions(old => ({...old,count:old.count+pageSize}))}>{t("加载更多消息","Load more messages")}</button>}
      {!loading && !found.error && !matches.length && !hits.length && <p>{term ?
        t("没有找到匹配的对话", "No matching chats") : t("暂无对话", "No chats yet")}</p>}
    </div>
  </div>;
}
