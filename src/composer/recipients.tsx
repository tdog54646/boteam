import React, { useEffect, useId, useRef, useState } from "react";
import { AtSign, Check, UsersRound, X } from "lucide-react";
import { BotAvatar } from "../BotAvatar";
import { shiftMentions } from "../mentions";
import type { Account, NamedEntity } from "../model";
import { useLanguage } from "../preferences";
import { accountLabel, IconButton, identityLabel } from "../ui";
import { insertMention, mentionAt, withoutRecipient, type InputRoute } from "./input";
import type { DraftEditor } from "./useDraftEditor";

type Search = NonNullable<ReturnType<typeof mentionAt>>;

export function useRecipientPicker(
  editor: DraftEditor, route: InputRoute, accounts: Account[], closePopup: () => void,
) {
  const tr = useLanguage();
  const { input, edit, textarea } = editor;
  const { selected, text, botMentions } = input;
  const { candidates, groupMembers, tokens, isGroup } = route;
  const [picker, setPicker] = useState<Search | "all" | null>(null);
  // An alternate draft or a storage event can replace the query under an open picker.
  const mention = picker && picker !== "all" && /[@＠]/u.test(text.charAt(picker.start)) &&
    text.slice(picker.start + 1, picker.end) === picker.term ? picker : null;
  const open = picker === "all" || mention !== null;
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const menuId = useId();
  const query = mention?.term.toLowerCase() || "";
  const matchesEveryone = isGroup && groupMembers.length > 0 && tr("全体成员", "Everyone").toLowerCase().includes(query);
  const shown = candidates.flatMap(bot => {
    const account = accounts.find(item => item.id === bot.accountId);
    return [bot.name, bot.computer, account?.note, account?.email, account?.identity]
      .some(value => value?.toLowerCase().includes(query)) ? [{ bot, account }] : [];
  });
  const onlyMatch = mention && shown.length === 1 ? shown[0]?.bot : undefined;
  const editing = mention && (isGroup || shown.length > 0) &&
    !tokens.some(token => token.start === mention.start && token.end === mention.end);

  function close() { setPicker(null); }
  useEffect(() => {
    if (!open) return;
    function outside(event: PointerEvent) {
      if (!(event.target instanceof Node) || !root.current?.contains(event.target)) close();
    }
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open]);

  function move(event: React.KeyboardEvent<HTMLElement>) {
    if (event.key === "Escape") {
      event.preventDefault();
      close();
      (mention ? textarea : trigger).current?.focus();
    }
    if (!["ArrowDown", "ArrowUp"].includes(event.key) || !menu.current) return;
    const options = [...menu.current.querySelectorAll<HTMLElement>(".recipient-option")];
    if (!options.length) return;
    event.preventDefault();
    const i = document.activeElement instanceof HTMLElement ? options.indexOf(document.activeElement) : -1;
    const next = event.key === "ArrowDown" ? i + 1 : i <= 0 ? options.length - 1 : i - 1;
    options[next % options.length]?.focus();
  }
  function select(ids: string[]) {
    const selected = [...new Set(ids)];
    if (mention) {
      edit({
        selected, text: text.slice(0, mention.start) + text.slice(mention.end),
        botMentions: shiftMentions(botMentions, mention.start, mention.end, 0),
      });
    } else edit({ selected });
    close();
    textarea.current?.focus();
  }
  function remove(id: string) {
    edit(withoutRecipient(input, route, id));
    close();
  }
  function choose(bot: NamedEntity) {
    if (mention && (!isGroup || route.groupDispatch || !groupMembers.some(member => member.id === bot.id) || route.ambiguous)) {
      const end = tokens.find(token => token.start === mention.start)?.end ?? mention.end;
      const { caret, ...patch } = insertMention(input, bot, mention.start, end);
      edit(patch, caret);
      close();
    } else if (!mention && (route.managerRouting ? route.addressed : route.recipients).includes(bot.id)) {
      remove(bot.id);
      textarea.current?.focus();
    } else select([...selected, bot.id]);
  }
  function search(text: string, caret: number) {
    const next = mentionAt(text, caret);
    if (next || mention) setPicker(next);
  }
  function resolve(search: Search) {
    closePopup();
    setPicker(search);
    textarea.current?.focus();
  }
  function toggle() {
    closePopup();
    setPicker(open ? null : "all");
  }
  return {
    root, trigger, menu, menuId, open, matchesEveryone, shown, onlyMatch, editing, close, move, select, choose,
    remove, search, resolve, toggle, showAll: () => setPicker("all"),
    closeAndFocus() { close(); textarea.current?.focus(); },
  };
}

type Picker = ReturnType<typeof useRecipientPicker>;

export function RecipientMenu({ picker, route }: {picker: Picker; route: InputRoute}) {
  const tr = useLanguage();
  const { groupMembers, addressed } = route;
  const label = route.isGroup ? tr("选择接收人", "Choose recipients") : tr("提及 Bot", "Mention a bot");
  return <div className="recipient-menu" ref={picker.menu} id={picker.menuId} role="group"
    aria-label={label} onKeyDown={picker.move}>
    <div className="recipient-menu-header">
      <strong>{label}</strong>
      <IconButton icon={X} label={tr("关闭接收人列表", "Close recipients")} onClick={picker.closeAndFocus}/>
    </div>
    {picker.matchesEveryone && <button type="button" className="recipient-option"
      onClick={() => picker.select(groupMembers.map(bot => bot.id))}>
      <UsersRound size={16} />
      <span>{tr("全体成员", "Everyone")}</span>
      <small>{groupMembers.length} {tr("位", " members")}</small>
    </button>}
    {picker.shown.map(({ bot, account }) => <button type="button" key={bot.id} className="recipient-option"
      aria-pressed={addressed.includes(bot.id)} onClick={() => picker.choose(bot)}>
      <BotAvatar bot={bot} size={22}/>
      <span>{bot.name}<small>
        {bot.computer || accountLabel(account)}
        {account?.note ? ` · ${identityLabel(account)}` : ""}
      </small></span>
      {addressed.includes(bot.id) && <Check size={15} />}
    </button>)}
    {!picker.shown.length && !picker.matchesEveryone &&
      <p className="menu-empty">{tr("没有匹配的已启用 Bot", "No matching enabled bots")}</p>}
  </div>;
}

export function RecipientTrigger({ picker, disabled }: {picker: Picker; disabled: boolean}) {
  const tr = useLanguage();
  const label = tr("选择接收人", "Choose recipients");
  return <button type="button" className="recipient-trigger" disabled={disabled} aria-expanded={picker.open}
    aria-controls={picker.open ? picker.menuId : undefined} title={label} aria-label={label} ref={picker.trigger}
    onKeyDown={event => { if (event.key === "ArrowDown" && picker.open) picker.move(event); }}
    onClick={picker.toggle}>
    <AtSign size={15} />
  </button>;
}

interface RecipientChipsProps { picker: Picker; route: InputRoute; bots: NamedEntity[]; text: string }

export function RecipientChips({ picker, route, bots, text }: RecipientChipsProps) {
  const tr = useLanguage();
  const { addressed, unresolvedMentions } = route;
  if (route.match || (!addressed.length && !unresolvedMentions.length)) return null;
  const mention = route.isBotDirect || route.dispatching;
  return <div className="recipient-chips">
    {addressed.map(id => {
      const name = route.candidates.find(bot => bot.id === id)?.name || bots.find(bot => bot.id === id)?.name || tr("已移除的 Bot", "Removed bot");
      return <button type="button" key={id}
        aria-label={mention ? tr(`移除对 ${name} 的提及`, `Remove mention of ${name}`)
          : tr(`移除接收人 ${name}`, `Remove recipient ${name}`)}
        title={mention ? tr("移除提及", "Remove mention") : tr("移除接收人", "Remove recipient")}
        onClick={() => picker.remove(id)}>
        @{name}<X size={11} />
      </button>;
    })}
    {unresolvedMentions.map(({ start, end }) => {
      const name = text.slice(start + 1, end);
      return <button type="button" key={start}
        aria-label={tr(`为 @${name} 选择 Bot`, `Choose bot for @${name}`)}
        onClick={() => picker.resolve({ start, end, term: name })}>
        @{name} · {tr("选择 Bot", "Choose bot")}
      </button>;
    })}
  </div>;
}
