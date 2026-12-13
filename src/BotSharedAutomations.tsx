import type { SharedEvent, SharedSchedule, AutomationChoices, AutomationSelection, Bot, Invoke, PickId, RendererState, ScheduleInput, SharedAutomation } from "./model.ts";
import { BotComposioEvents } from './BotComposioEvents';
import React,{useEffect,useState} from 'react';
import { useLanguage } from './preferences';
import { Button,Field,Modal,Notice,errorText } from './ui';
import { ScheduleForm } from './Schedules';

type AutomationKey = "schedules" | "eventSuggestions";
interface AutomationProps {
  botId: string;
  invoke: Invoke;
  selection: AutomationSelection;
  update: React.Dispatch<React.SetStateAction<AutomationSelection>>;
  disabled: boolean;
  revision: number;
}

function Details({entry}: {entry: SharedSchedule | SharedEvent}) {
  return <><p>{'rrule' in entry ? entry.rrule : [entry.source,entry.event].join(' · ')}{'timezone' in entry && entry.timezone && ' · '+entry.timezone} · {entry.results}</p>
    {'textContains' in entry && entry.textContains && <p>{entry.textContains}</p>}<pre>{entry.prompt}</pre></>;
}

export function AutomationPreview({parts,configure,configureEvent}: {parts: SharedAutomation, configure?: (part: SharedSchedule) => void, configureEvent?: (part: SharedEvent) => void}) {
  const t=useLanguage();
  return <div className="bot-template-preview">
    {(parts.schedules || []).map(row=><details key={'s'+row.id}><summary>{t('计划','Schedule')} · {row.name}</summary>
      <Details entry={row}/>
      {configure && <Button onClick={()=>configure(row)}>{t('设置本机运行计划','Configure local schedule')}</Button>}
    </details>)}
    {(parts.eventSuggestions || []).map(row=><details key={'e'+row.id}><summary>{t('待配置事件','Event suggestion')} · {row.name}</summary><Details entry={row}/>
      {configureEvent && <Button onClick={()=>configureEvent(row)}>{t('配置事件','Configure event')}</Button>}
    </details>)}
    {parts.setupNote && <details><summary>{t('分享者的设置说明','Setup note from sharer')}</summary><pre>{parts.setupNote}</pre></details>}
  </div>;
}

export function BotImportedAutomations({bot,snapshot,invoke,onSchedule}: {bot: Bot, snapshot: RendererState, invoke: Invoke, onSchedule: PickId}) {
  const t=useLanguage(),[edit,setEdit]=useState<SharedSchedule | null>(null),[event,setEvent]=useState<SharedEvent | null>(null),[busy,setBusy]=useState(false),[error,setError]=useState('');
  if (!bot.sharedAutomation) return null;
  const drafts=bot.sharedAutomation;
  if (!(event || edit || drafts.schedules?.length || drafts.eventSuggestions?.length || drafts.setupNote)) return null;
  async function save({name,prompt,projectId,rule}: ScheduleInput) {
    if (!edit) return;
    setBusy(true);setError('');
    try {
      const job=await invoke('botConfigureSharedSchedule',{id:bot.id,partId:edit.id,name,prompt,projectId,rule});
      setEdit(null);onSchedule(job);
    } catch(e){setError(errorText(e));}
    finally {setBusy(false);}
  }
  return <><AutomationPreview parts={drafts} configure={row=>{setError('');setEdit(row);}} configureEvent={setEvent}/>
    {event && <Modal title={t("配置事件建议","Configure event suggestion")} onClose={()=>setEvent(null)}>
      <BotComposioEvents botId={bot.id} invoke={invoke} initialSuggestion={event}/>
    </Modal>}
    {edit && <Modal title={t('配置导入计划','Configure imported schedule')} onClose={()=>{if(!busy)setEdit(null);}}>
      <p>{t('按本机时间运行，结果发送到本机聊天。保存后可在计划详情中启用。','Uses local time and sends results to local chat. Enable it in the schedule details after saving.')}</p>
      <ScheduleForm initial={{botId:bot.id,name:edit.name.slice(0,120),prompt:edit.prompt}} state={{...snapshot,bots:[bot]}}
        busy={busy} error={error} onClose={()=>setEdit(null)} onSave={save}/>
    </Modal>}
  </>;
}

export function ShareAutomationChoices({botId,invoke,selection,update,disabled,revision}: AutomationProps) {
  const t=useLanguage(),[choices,setChoices]=useState<AutomationChoices | null>(null),[error,setError]=useState('');
  useEffect(()=>{
    let live=true;setError('');
    invoke('botShareAutomationChoices',{id:botId}).then(data=>{
      if (!live) return;
      setChoices(data);
      update(old=>({...old,setupNote:old.setupNote ?? data.setupNote,
        ...Object.fromEntries((['schedules','eventSuggestions'] as const).map(key=>[key,(old[key] || []).filter(row=>
          data[key].some(current=>JSON.stringify(current)===JSON.stringify(row)))]))}));
    },(e: unknown)=>{if(live)setError(errorText(e));});
    return ()=>{live=false;};
  },[invoke,botId,update,revision]);
  function toggle(key: AutomationKey,row: AutomationChoices[AutomationKey][number],include: boolean) {
    update(old=>({...old,[key]:include?[...(old[key] || []),row]:(old[key] || []).filter(r=>r.id!==row.id)}));
  }
  return <>
    {choices && (['schedules','eventSuggestions'] as const).map(key=>(choices[key]||[]).map(row=>{
      const checked=selection[key]?.some(r=>r.id===row.id) || false;
      return <div className="bot-template-preview" key={key+row.id}>
        <label className="bot-option bot-share-choice">
          <span>{key==='schedules'?t('计划','Schedule'):t('事件建议','Suggested event')} · {row.name}</span>
          <input type="checkbox" checked={checked} disabled={disabled} onChange={e=>toggle(key,row,e.target.checked)}/>
        </label>{checked && <Details entry={row}/>}
      </div>;
    }))}
    <label className="bot-option bot-share-choice"><span>{t('包含设置说明','Include a setup note')}</span>
      <input type="checkbox" disabled={disabled} checked={Boolean(selection.includeSetupNote)} onChange={e=>update(old=>({...old,includeSetupNote:e.target.checked}))}/>
    </label>
    {selection.includeSetupNote && <Field label={t('给接收者的设置说明','Setup note for recipient')}>
      <textarea value={selection.setupNote || ''} disabled={disabled} maxLength={2000} rows={3} onChange={e=>{const text=e.target.value;update(old=>({...old,setupNote:text}));}}/>
    </Field>}
    <Notice>{error}</Notice>
  </>;
}
