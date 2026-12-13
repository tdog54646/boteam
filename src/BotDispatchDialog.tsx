import type { Account, Participant } from "./model.ts";
import { useState } from "react";
import { Button, Field, MemberList, Modal, Select } from "./ui";
import { useLanguage } from "./preferences";
import type { DispatchMode } from "../shared/bot-dispatch-intent.mts";
import { dispatchModeLabel, dispatchModes, isDispatchMode } from "./botDispatchDraft";

export function BotDispatchDialog({ candidates, accounts, permissionModes, onChoose, onClose }: {candidates: Participant[], accounts: Account[], permissionModes: Record<string, string[]>, onChoose: (mode: DispatchMode, bots: Participant[]) => void, onClose: () => void}) {
  const tr = useLanguage();
  const [mode, setMode] = useState<DispatchMode>("task");
  const [automatic, setAutomatic] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const readOnly = mode === "review" || mode === "question";
  const eligible = candidates.filter(bot => {
    const account = accounts.find(a => a.id === bot.accountId);
    return account?.status === "ready" && (!readOnly ||
      permissionModes?.[account.provider]?.some(value => value === "read-only" || value === "plan"));
  });
  const chosen = selected.map(id => eligible.find(bot => bot.id === id)).filter(bot => bot != null);
  return <Modal title={tr("派给 Bot", "Delegate to a bot")} onClose={onClose}>
    <form onSubmit={event => {
      event.preventDefault();
      if (eligible.length && (automatic || chosen.length)) onChoose(mode, automatic ? [] : chosen);
    }}>
      <Field label={tr("协作方式", "Action")}>
        <Select data-autofocus value={mode} onChange={event => {
          if (!isDispatchMode(event.target.value)) return;
          setMode(event.target.value);
          if (event.target.value !== "task") setSelected(ids => ids.slice(0, 1));
        }}>
          {dispatchModes.map(value => <option value={value} key={value}>{dispatchModeLabel(value, tr)}</option>)}
        </Select>
      </Field>
      <Field label={tr("接单人", "Assignee")}>
        <Select value={automatic ? "auto" : "pick"} onChange={event => setAutomatic(event.target.value === "auto")}>
          <option value="pick">{tr("指定 Bot", "Choose a bot")}</option>
          <option value="auto">{tr("由当前智能体选择", "Let the current agent choose")}</option>
        </Select>
      </Field>
      {!automatic && <MemberList bots={eligible} accounts={accounts} selected={selected}
        setSelected={setSelected} multi={mode === "task"}/>}
      {!eligible.length && <p className="info-line">{readOnly
        ? tr("没有可用的只读 Bot。审查和咨询需要只读或计划模式。", "No bot is available with the read-only or plan mode needed for this action.")
        : tr("没有已就绪的接单 Bot。", "No bot is ready to take this assignment.")}</p>}
      <div className="form-actions">
        <Button onClick={onClose}>{tr("取消", "Cancel")}</Button>
        <Button type="submit" variant="primary" disabled={!eligible.length || (!automatic && !chosen.length)}>
          {tr("插入指令", "Insert instruction")}
        </Button>
      </div>
    </form>
  </Modal>;
}
