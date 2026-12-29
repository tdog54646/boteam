import type { Chat, CommandCall, Invoke, ItemAction, ItemNavigation, RendererState } from "./model.ts";
import { useMemo, useRef, useState } from "react";
import { House, ListChecks, ListFilter, PanelRightClose, PanelsTopLeft, UsersRound } from "lucide-react";
import { BotItemsHome, BotItemDetail } from "./BotItemsPanel";
import { BotAvatar } from "./BotAvatar";
import { homeRequests, type ActivityLinks } from "./inbox.ts";
import { groupItemView } from "./botGroupItems";
import { useLanguage } from "./preferences";
import { IconButton, Notice, errorText } from "./ui";
import "./workspace-panel.css";
import "./bot-workbench.css";
import "./bot-workbench-tabs.css";
import "./bot-group-items.css";

import type { GroupFilter } from "./botGroupItems.ts";
interface GroupItemsProps extends ItemNavigation {
  group: Chat;
  activityLinks: ActivityLinks;
  snapshot: RendererState;
  invoke: Invoke;
  onClose: () => void;
  onOpenWorkspace: () => void;
  onSettings: () => void;
  selectedId?: string | null;
  onSelectItem: (itemId: string | null) => void;
}

const clearFilter: GroupFilter = {scope:"group",botIds:[],chatIds:[],needsYou:false};
export function BotGroupItemsPanel({group,snapshot,activityLinks,invoke,onClose,onOpenChat,onOpenWorkspace,onOpenItemResource,
  onSettings,selectedId,onSelectItem}: GroupItemsProps) {
  const t = useLanguage();
  const [filter,setFilter] = useState(clearFilter);
  const [filterOpen,setFilterOpen] = useState(false);
  const [walk,setWalk] = useState<string[]>([]);
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState("");
  const lock = useRef(false);
  const list = useMemo(() => groupItemView(group,snapshot.bots,snapshot.chats,filter),[group,snapshot.bots,snapshot.chats,filter]);
  const hasOtherSources = list.sources.some(chat => chat.id !== group.id);
  const requests = homeRequests(activityLinks.entries, {groupId: group.id, members: list.requestMembers});
  const owner = selectedId && list.members.find(bot => bot.items?.some(item => item.id === selectedId));
  const listBot = useMemo(() => ({id:"group:"+group.id,name:group.name,items:list.items}),[group.id,group.name,list.items]);
  function toggle(key: "botIds" | "chatIds",id: string) {
    setFilter(current => ({...current, [key]:current[key].includes(id)
      ? current[key].filter(other => other !== id) : [...current[key],id]}));
  }
  function open(id: string, ids?: string[]) {
    if (ids) setWalk(ids);
    onSelectItem(id);
  }
  async function act(...call: CommandCall<ItemAction>) {
    if (lock.current) return false;
    setBusy(true); lock.current = true; setError("");
    try { await invoke(...call); return true; }
    catch (e) { setError(errorText(e)); return false; }
    finally { setBusy(false); lock.current = false; }
  }
  return <aside className="workspace-panel bot-workbench group-items-panel" aria-label={t("群组事项","Group items")}>
    <header className="bot-workbench-bar">
      <span><House size={15}/> {t("主页","Home")}</span>
      <IconButton icon={PanelsTopLeft} label={t("打开工作区工具","Open workspace tools")} onClick={onOpenWorkspace}/>
      <IconButton icon={PanelRightClose} label={t("关闭群组面板","Close group panel")} onClick={onClose}/>
    </header>
    <Notice>{error}</Notice>
    <div className="bwt-scroll" hidden={!!owner}>
      <header className="group-items-heading">
        <span className="group-item-faces">{list.members.slice(0,3).map(bot => <BotAvatar key={bot.id} bot={bot} size={22}/>)}</span>
        <strong>{group.name}</strong>
        <IconButton icon={ListFilter} label={t("筛选事项","Filter items")} aria-expanded={filterOpen} onClick={() => setFilterOpen(!filterOpen)}/>
        <IconButton icon={UsersRound} label={t("群聊设置","Group chat settings")} onClick={onSettings}/>
      </header>
      {filterOpen && <div className="group-items-filter">
        {(hasOtherSources || filter.scope === "all") && <label className="group-item-scope">
          {t("事项范围","Item scope")}
          <select value={filter.scope} onChange={event => setFilter(current => ({...current, chatIds:[],
            scope:event.target.value === "all" ? "all" : "group"}))}>
            <option value="group">{t("本群","This group")}</option>
            <option value="all">{t("所有来源","All sources")}</option>
          </select>
        </label>}
        <label><input type="checkbox" checked={filter.needsYou} onChange={() => setFilter(current=>({...current,needsYou:!current.needsYou}))}/>{t("只看需要你的事项","Needs you only")}</label>
        <fieldset><legend>{t("Bot 成员","Members")}</legend>
          {list.members.map(bot => <label key={bot.id}><input type="checkbox" checked={filter.botIds.includes(bot.id)}
            onChange={() => toggle("botIds",bot.id)}/><BotAvatar bot={bot} size={15}/>{bot.name}</label>)}
        </fieldset>
        {filter.scope === "all" && list.sources.length > 0 && <fieldset><legend>{t("来源聊天","Source chat")}</legend>
          {list.sources.map(chat => <label key={chat.id}><input type="checkbox" checked={filter.chatIds.includes(chat.id)}
            onChange={() => toggle("chatIds",chat.id)}/>
            {chat.homeBotId ? (list.members.find(bot=>bot.id===chat.homeBotId)?.name || chat.name) + " · " + t("主聊天","Home") : chat.name}</label>)}
        </fieldset>}
      </div>}
      {list.active && <button type="button" className="bwt-text" onClick={() => setFilter(clearFilter)}>{t("清除筛选","Clear filters")}</button>}
      {list.items.length || requests.length ? <BotItemsHome bot={listBot} requests={requests} openRequest={activityLinks.open} members={list.members} chats={snapshot.chats}
        onOpenItem={open} act={act} busy={busy} hidden={!!owner}/> :
        <div className="item-all-clear"><ListChecks size={20}/><strong>{list.active
          ? t("没有符合条件的事项","No matching items") : t("这个群组暂时没有事项","No items from this group yet")}</strong>
          {!list.active && hasOtherSources && <button type="button" className="bwt-text"
            onClick={() => setFilter({...clearFilter,scope:"all"})}>{t("查看所有来源","Show all sources")}</button>}
        </div>}
    </div>
    {owner && selectedId && <BotItemDetail key={selectedId} itemId={selectedId} navigationItems={list.items}
      walkIds={walk.includes(selectedId) ? walk : undefined} bot={owner}
      onBack={() => {setWalk([]); onSelectItem(null);}} onOpenItem={open} {...{snapshot,invoke,act,busy,onOpenChat,onOpenItemResource}}/>}
  </aside>;
}
