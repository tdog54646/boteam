import React,{useEffect,useState} from "react";
import {Button,Field,Notice,errorText} from "./ui";
import {useLanguage} from "./preferences";

export function BotNativePeople({bot,invoke,provider,account,installation}) {
  const t=useLanguage();
  const [people,setPeople]=useState([]),[open,setOpen]=useState(false),[query,setQuery]=useState("");
  const [person,setPerson]=useState(null),[error,setError]=useState(""),[busy,setBusy]=useState(false);
  const request=(operation,extra={})=>invoke("botServices",{id:bot.id,action:"nativePeople",operation,
    provider,accountId:account.id,installationId:installation?.id || "",...extra});
  useEffect(()=>{
    let active=true;
    request("list").then(result=>{if(active)setPeople(result);}).catch(e=>{if(active)setError(errorText(e));});
    return ()=>{active=false;};
  },[bot.id,provider,account.id,installation?.id,invoke]);
  async function perform(operation,extra) {
    if(busy)return;
    setError("");setBusy(true);
    try {
      const result=await request(operation,extra);
      if(operation==="search")setPerson(result);
      else {setPeople(result);setPerson(null);setQuery("");}
    } catch(e){setPerson(null);setError(errorText(e));}
    finally{setBusy(false);}
  }
  return <details className="native-people"><summary>{t("谁可以提问","Who can ask")}{installation && " · "+installation.login}</summary>
    <div><strong>{account.label}</strong><small>{t("主人","Owner")}</small></div>
    {people.map(member=><div key={member.id}><span>{member.name}</span><Button disabled={busy} onClick={()=>perform("remove",{userId:member.id})}>{t("移除","Remove")}</Button></div>)}
    <Button disabled={busy} onClick={()=>setOpen(!open)}>{t("添加成员","Add people")}</Button>
    {open && <form onSubmit={e=>{e.preventDefault();void perform("search",{query});}}>
      <Field label={provider==="github" ? t("GitHub 用户名","GitHub username") : t("Linear 成员姓名或邮箱","Linear member name or email")}>
        <input value={query} onChange={e=>{setQuery(e.target.value);setPerson(null);}} disabled={busy} required/>
      </Field>
      <Button type="submit" disabled={!query.trim() || busy}>{t("查找成员","Find person")}</Button>
      {person && <div><span>{person.name}</span><Button disabled={busy || person.id===account.id || people.some(p=>p.id===person.id)}
        onClick={()=>perform("add",{query,userId:person.id})}>{t("允许提问","Allow to ask")}</Button></div>}
    </form>}
    <Notice>{error}</Notice>
  </details>;
}
