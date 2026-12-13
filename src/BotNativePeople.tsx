import type { BotBinding, NamedEntity } from "./model.ts";
import {useMemo,useEffect,useState} from "react";
import {Button,Field,Notice,errorText} from "./ui";
import {useLanguage} from "./preferences";

import { useBotService, type NativeView } from "./botServices";
import type { NativePeopleOperation, NativeProvider } from "../desktop/bot-service-types.mts";

type Account = NativeView["accounts"][number];
interface NativePeopleProps extends BotBinding {
  provider: NativeProvider;
  account: Account;
  installation?: Account["installations"][number] | null;
}
type PeopleInput = Exclude<NativePeopleOperation, {operation:"list"}>;

export function BotNativePeople({bot,invoke,provider,account,installation}: NativePeopleProps) {
  const t=useLanguage();
  const [people,setPeople]=useState<NamedEntity[]>([]),[open,setOpen]=useState(false),[query,setQuery]=useState("");
  const [person,setPerson]=useState<NamedEntity | null>(null),[error,setError]=useState(""),[busy,setBusy]=useState(false);
  const service=useBotService(invoke,bot.id,"nativePeople");
  const scope=useMemo(()=>({provider,accountId:account.id,installationId:installation?.id || ""}),
    [provider,account.id,installation?.id]);
  useEffect(()=>{
    let active=true;
    service("list",scope).then(result=>{if(active)setPeople(result);}).catch((e: unknown)=>{if(active)setError(errorText(e));});
    return ()=>{active=false;};
  },[service,scope]);
  async function perform(input: PeopleInput) {
    if(busy)return;
    setError("");setBusy(true);
    try {
      const result=input.operation==="remove" ? await service("remove",{...scope,userId:input.userId})
        : input.operation==="add" ? await service("add",{...scope,query:input.query,userId:input.userId})
        : await service("search",{...scope,query:input.query});
      if(!Array.isArray(result))setPerson(result);
      else {setPeople(result);setPerson(null);setQuery("");}
    } catch(e){setPerson(null);setError(errorText(e));}
    finally{setBusy(false);}
  }
  return <details className="native-people"><summary>{t("谁可以提问","Who can ask")}{installation && " · "+installation.login}</summary>
    <div><strong>{account.label}</strong><small>{t("主人","Owner")}</small></div>
    {people.map(member=><div key={member.id}><span>{member.name}</span><Button disabled={busy} onClick={()=>perform({operation:"remove",userId:member.id})}>{t("移除","Remove")}</Button></div>)}
    <Button disabled={busy} onClick={()=>setOpen(!open)}>{t("添加成员","Add people")}</Button>
    {open && <form onSubmit={e=>{e.preventDefault();void perform({operation:"search",query});}}>
      <Field label={provider==="github" ? t("GitHub 用户名","GitHub username") : t("Linear 成员姓名或邮箱","Linear member name or email")}>
        <input value={query} onChange={e=>{setQuery(e.target.value);setPerson(null);}} disabled={busy} required/>
      </Field>
      <Button type="submit" disabled={!query.trim() || busy}>{t("查找成员","Find person")}</Button>
      {person && <div><span>{person.name}</span><Button disabled={busy || person.id===account.id || people.some(p=>p.id===person.id)}
        onClick={()=>perform({operation:"add",query,userId:person.id})}>{t("允许提问","Allow to ask")}</Button></div>}
    </form>}
    <Notice>{error}</Notice>
  </details>;
}
