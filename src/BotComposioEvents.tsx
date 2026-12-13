import type { SharedEvent, Invoke } from "./model.ts";
import {useEffect,useState} from 'react';
import {Button,Field,Notice,errorText} from './ui';
import {useLanguage} from './preferences';

import type { ComposioAction, ComposioState, SubscriptionView, SaveRuleAction } from "../desktop/bot-composio-events.mts";

type EventDraft = Omit<SaveRuleAction, "action" | "id"> & {trigger: string};
type EventInput<T = ComposioAction> = T extends ComposioAction ? Omit<T, "id"> : never;

export function BotComposioEvents({botId,invoke,initialSuggestion}: {botId: string; invoke: Invoke; initialSuggestion?: SharedEvent}) {
  const t=useLanguage();
  const [state,setState]=useState<ComposioState | null>(null),[error,setError]=useState(''),[busy,setBusy]=useState(false);
  const [origin,setOrigin]=useState(''),[port,setPort]=useState('0'),[secret,setSecret]=useState('');
  const fresh=()=>({name:initialSuggestion?.name || '',prompt:initialSuggestion?.prompt || '',trigger:'',textContains:initialSuggestion?.textContains || '',
    source:initialSuggestion?.source,event:initialSuggestion?.event,draftId:initialSuggestion?.id,allTriggers:false,enabled:false});
  const [edit,setEdit]=useState<EventDraft | null>(()=>initialSuggestion ? fresh() : null),[notice,setNotice]=useState('');
  const [remote,setRemote]=useState<SubscriptionView | null>(null),[config,setConfig]=useState('{}');
  useEffect(()=>{
    let live=true;
    invoke('botComposioEvents',{id:botId,action:'state'}).then(s=>{
      if(live){setState(s);setOrigin(s.receiver?.origin || '');setPort(String(s.receiver?.port || 0));}
    }).catch((e: unknown)=>{if(live)setError(errorText(e));});
    return ()=>{live=false;};
  },[botId,invoke]);
  async function run(data: EventInput){
    const {action}=data;
    setBusy(true);setError('');setNotice('');
    try {
      const s=await invoke('botComposioEvents',{...data,id:botId});
      if(!('receiver' in s)) {setRemote(s);return;}
      setState(s);setRemote(null);
      if(s.receiver)setPort(String(s.receiver.port));
      if(action==='sign')setSecret('');
      if(action==='saveRule'){setEdit(null);setNotice(t('事件规则已保存','Event rule saved'));}
    } catch(e){setError(errorText(e));} finally{setBusy(false);}
  }
  const field=<K extends keyof EventDraft>(key: K,value: EventDraft[K])=>setEdit(e=>e && {...e,[key]:value});
  if(!state) return <Notice>{error}</Notice>;
  return <section className="bot-sharing">
    <h3>{t('Composio 项目事件','Composio project events')}</h3>
    {!state.hasProject ? <p>{t('添加 Composio 项目密钥后可配置事件接收。','Add a Composio project key to configure events.')}</p> : <>
      <details className="bot-inset">
        <summary>{t('项目接收地址','Project webhook endpoint')}</summary>
        <Field label={t('公开 HTTPS 代理地址','Public HTTPS proxy origin')}><input type="url" value={origin} onChange={e=>setOrigin(e.target.value)} placeholder="https://"/></Field>
        <Field label={t('本机回环端口','Local loopback port')} hint={t('填写 0 可自动分配端口。','Enter 0 to select an available port.')}><input type="number" min="0" max="65535" value={port} onChange={e=>setPort(e.target.value)}/></Field>
        <Button disabled={busy || !origin} onClick={()=>run({action:'prepare',origin,port:Number(port)})}>{t('生成接收地址','Prepare endpoint')}</Button>
        {state.receiver && <>
          <Field label={t('Composio Webhook 地址','Composio webhook URL')}><input readOnly value={state.receiver.url} onFocus={e=>e.target.select()}/></Field>
          <p>{t('将 HTTPS 代理转发至','Forward the HTTPS proxy to')} <code>127.0.0.1:{state.receiver.port}</code>。{t('保留请求路径、请求正文和签名头。','Preserve the request path, body, and signing headers.')}</p>
          <Field label={t('订阅签名密钥','Subscription signing secret')}><input type="password" autoComplete="off" value={secret} onChange={e=>setSecret(e.target.value)} placeholder="whsec_…"/></Field>
          <Button disabled={busy || !secret} onClick={()=>run({action:'sign',secret})}>{t('保存签名并接收','Save secret and receive')}</Button>
          <Button disabled={busy} onClick={()=>run({action:'inspect'})}>{t('检查项目订阅','Check project subscription')}</Button>
          {remote && <><p>{remote.place==='other' ? t('项目当前发送到其他地址','The project currently sends events elsewhere')+' · '+remote.display : remote.place==='ours' ? t('项目已发送到本机','The project sends events here') : t('项目尚未设置订阅','No project subscription')}</p>
            <Button disabled={busy} onClick={()=>run({action:'register',expected:remote.version})}>{remote.place==='other' ? t('替换现有订阅并接收','Replace existing subscription and receive') : t('连接项目并接收','Connect project and receive')}</Button>
            {remote.place==='ours' && <Button disabled={busy} onClick={()=>run({action:'unregister',expected:remote.version})}>{t('移除项目订阅','Remove project subscription')}</Button>}</>}
          {state.receiver.active && <Button disabled={busy} onClick={()=>run({action:'stop'})}>{t('停止本机接收','Stop local receiver')}</Button>}
          <p role="status">{state.receiver.active ? t('已启用签名接收','Signed receiver enabled') : t('接收已停用','Receiver disabled')}</p>
        </>}
        <Notice>{state.listenError}</Notice>
      </details>
      <p>{t('事件用户','Event user')} · <code>{state.userId}</code></p>
      {state.rules.map(r=><div className="bot-option" key={r.id}><span className="bot-option-content">{r.name} · {r.enabled ? t('已启用','Enabled') : t('已停用','Disabled')}</span>
        <Button disabled={busy} onClick={()=>setEdit({...r,source:r.source ?? undefined,event:r.event ?? undefined,ruleId:r.id,allTriggers:!r.trigger,enabled:!!r.enabled})}>{t('编辑','Edit')}</Button>
        <Button disabled={busy} onClick={()=>run({action:'removeRule',ruleId:r.id})}>{t('移除','Remove')}</Button></div>)}
      {!edit ? <Button disabled={busy} onClick={()=>setEdit(fresh())}>{t('添加事件规则','Add event rule')}</Button> : <>
        <Field label={t('规则名称','Rule name')}><input value={edit.name} maxLength={200} onChange={e=>field('name',e.target.value)}/></Field>
        <Field label={t('Composio 触发器名称','Composio trigger slug')}><input value={edit.trigger} disabled={edit.allTriggers} onChange={e=>field('trigger',e.target.value)} placeholder="GITHUB_NEW_ISSUES_EVENT"/></Field>
        <label><input type="checkbox" checked={edit.allTriggers} onChange={e=>setEdit({...edit,allTriggers:e.target.checked,trigger:''})}/>{t('接收此 Bot 的全部触发器','Match all triggers for this bot')}</label>
        <Field label={t('事件包含文字','Event text contains')}><input value={edit.textContains || ''} maxLength={200} onChange={e=>field('textContains',e.target.value)}/></Field>
        <Field label={t('处理指令','Event instructions')}><textarea value={edit.prompt} maxLength={20000} onChange={e=>field('prompt',e.target.value)}/></Field>
        <label><input type="checkbox" checked={edit.enabled} onChange={e=>field('enabled',e.target.checked)}/>{t('启用此规则，将结果发送到本机 Bot 聊天','Enable rule and send results to the local bot chat')}</label>
        <div className="bot-share-actions"><Button disabled={busy || !edit.name.trim() || !edit.prompt.trim() || (!edit.trigger.trim() && !edit.allTriggers)} onClick={()=>run({...edit,action:'saveRule'})}>{t('保存事件规则','Save event rule')}</Button>
          <Button disabled={busy} onClick={()=>setEdit(null)}>{t('取消','Cancel')}</Button></div>
        {edit.ruleId && edit.trigger && <details><summary>{t('项目触发器','Project trigger')}</summary>
          <Field label={t('触发器配置 JSON','Trigger configuration JSON')}><textarea value={config} onChange={e=>setConfig(e.target.value)}/></Field>
          <Button disabled={busy} onClick={()=>edit.ruleId && run({action:'activateTrigger',ruleId:edit.ruleId,config})}>{t('为此 Bot 启用项目触发器','Activate project trigger for this bot')}</Button>
        </details>}
      </>}
    </>}
    {notice && <p role="status">{notice}</p>}<Notice>{error}</Notice>
  </section>;
}
