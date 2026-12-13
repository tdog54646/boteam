import type { Invoke, NamedEntity, PeerMember, PeerRoster } from "./model.ts";
import {useEffect,useState} from 'react';
import { peerMemberKey } from '../shared/bot-peer-member.mts';
import { Field,MemberList,Notice,Select,errorText } from './ui';
import { useLanguage } from './preferences';

export function PeerGroupMembers({invoke,existing,selected,onChange}: {invoke: Invoke, existing: PeerMember[], selected: PeerMember[], onChange: (bots: PeerMember[]) => void}) {
  const tr=useLanguage();
  const [hosts,setHosts]=useState<NamedEntity[]>([]);
  const [hostId,setHostId]=useState('');
  const [roster,setRoster]=useState<PeerMember[]>([]);
  const [error,setError]=useState('');
  const [loading,setLoading]=useState(false);
  useEffect(()=>{
    let live=true;
    invoke('botPeerList').then(({hosts})=>{if (live) setHosts(hosts);},(e: unknown)=>{if (live) setError(errorText(e));});
    return ()=>{live=false;};
  },[invoke]);
  useEffect(()=>{
    let live=true;
    setError('');setRoster([]);
    if (!hostId) {setLoading(false);return;}
    setLoading(true);
    invoke('botPeerRoster',{id:hostId}).then(({bots}: PeerRoster)=>{
      const computer=hosts.find(h=>h.id===hostId)?.name || hostId;
      if (live) setRoster(bots.filter(b=>!b.paused && b.canAnswer!==false).map(bot=>({
        botId:bot.id,hostId,id:peerMemberKey({hostId,botId:bot.id}),name:bot.name,provider:bot.provider,computer,
      })));
    },(e: unknown)=>{if (live) setError(errorText(e));}).finally(()=>{if (live) setLoading(false);});
    return ()=>{live=false;};
  },[invoke,hostId,hosts]);
  if (!hosts.length && !existing.length && !error) return null;
  const rows=[...new Map([...roster,...existing,...selected].map(m=>[m.id,m])).values()]
    .filter(m=>hostId ? m.hostId===hostId : selected.some(s=>s.id===m.id));
  const selectedIds=selected.map(m=>m.id);
  return <>
    <Field label={tr('其他电脑上的成员','Members on other computers')}>
      <Select value={hostId} onChange={e=>setHostId(e.target.value)}>
        <option value="">{tr('选择已配对的电脑','Choose a paired computer')}</option>
        {hosts.map(h=><option key={h.id} value={h.id}>{h.name}</option>)}
      </Select>
    </Field>
    {loading && <p className="info-line" role="status">{tr('正在读取成员…','Loading members…')}</p>}
    {hostId && !loading && !error && !rows.length && <p className="info-line">{tr('这台电脑暂无可用的 Bot','No available bots on this computer')}</p>}
    {rows.length>0 && <MemberList bots={rows} accounts={[]} selected={selectedIds}
      setSelected={ids=>onChange([...new Map([...selected,...rows].filter(m=>ids.includes(m.id)).map(m=>[m.id,m])).values()])}/>}
    <Notice>{error}</Notice>
  </>;
}
