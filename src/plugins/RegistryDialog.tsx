import { useEffect, useState } from "react";
import { FileCheck2, RefreshCw, Trash2 } from "lucide-react";
import type { PluginRegistry, RegistryRequest, RegistrySource } from "../../shared/contracts/plugins.mts";
import type { Invoke } from "../model.ts";
import { usePreferences } from "../preferences.tsx";
import { Button, Field, Modal, Notice, Spinner, errorText } from "../ui.tsx";

export function RegistryDialog({invoke,onClose,reload,browse}:{
  invoke:Invoke; onClose:()=>void; reload:()=>void; browse:(source:RegistrySource)=>void;
}) {
  const {t,language:locale}=usePreferences();
  const language=locale==="en"?"en":"zh";
  const [sources,setSources]=useState<PluginRegistry[]>();
  const [url,setUrl]=useState("");
  const [key,setKey]=useState("");
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  useEffect(()=>{
    let valid=true;
    invoke("pluginRegistry",{operation:"list"}).then(result=>{if(valid)setSources(result);})
      .catch(reason=>{if(valid)setError(errorText(reason));});
    return ()=>{valid=false;};
  },[invoke]);
  async function perform(input:RegistryRequest){
    if(busy)return;
    setBusy(true);
    setError("");
    try{
      const next=await invoke("pluginRegistry",{...input,language});
      if(input.operation==="subscribe" && next.some(item=>!sources?.find(old=>old.source===item.source && old.checkedAt===item.checkedAt))){
        setUrl("");
        setKey("");
      }
      setSources(next);
      reload();
    }catch(reason){setError(errorText(reason));}
    finally{setBusy(false);}
  }
  return <Modal wide className="plugin-dialog" title={t("插件订阅源","Plugin sources")}
    subtitle={t("按需刷新，安装和版本更新均需单独审核。","Refresh on demand. Review each installation and update.")} onClose={()=>{if(!busy)onClose();}}>
    <div className="plugin-dialog-body">
      {!sources && !error && <Spinner/>}
      {sources?.map(item=><section key={item.source} className="plugin-block registry-entry">
        <div className="plugin-event"><h3>{item.publisher}</h3>
          <span>{t(item.count+" 个插件",item.count+" plugins")} · {t("第 "+item.sequence+" 版","Index "+item.sequence)}</span></div>
        <span className="plugin-note">{item.location??t("离线签名文件","Signed offline file")}</span>
        <code>SHA-256 · {item.source.slice(9)}</code>
        <p className="plugin-note">{t("上次检查 ","Checked ")}{new Date(item.checkedAt).toLocaleString(locale)}
          {" · "}{t("有效至 ","Valid until ")}{new Date(item.expires).toLocaleDateString(locale)}</p>
        {item.broken?<Notice>{t("缓存未通过校验，请重新刷新。","Verification failed. Refresh the source.")}</Notice>:
          item.expires<=Date.now() && <Notice>{t("索引已过期，刷新后才能安装。","Catalog expired. Refresh before installing.")}</Notice>}
        <div className="plugin-inline">
          <Button disabled={busy||!!item.broken} onClick={()=>browse(item.source)}>{t("浏览插件","Browse plugins")}</Button>
          <Button icon={RefreshCw} disabled={busy} onClick={()=>perform({operation:"refresh",source:item.source,sequence:item.sequence})}>
            {item.location?t("刷新","Refresh"):t("选择新版索引","Load newer index")}</Button>
          <Button icon={Trash2} disabled={busy} onClick={()=>perform({operation:"remove",source:item.source,sequence:item.sequence})}>
            {t("移除订阅源","Remove source")}</Button>
        </div>
      </section>)}
      <section className="plugin-block">
        <h3>{t("添加签名索引","Add signed catalog")}</h3>
        <p className="plugin-note">{t("先从可信渠道取得发布公钥。仅凭签名无法判断代码是否安全。换新公钥时，请移除原订阅源并重新审核插件。",
          "Obtain the public key independently. Signatures do not guarantee safe code. Remove the old source and review plugins again after a key change.")}</p>
        <Field label={t("发布公钥","Publisher key")}><input placeholder="ed25519:…" value={key} disabled={busy} spellCheck={false}
          autoComplete="off" onChange={event=>setKey(event.target.value)}/></Field>
        <Field label={t("HTTPS 索引地址（留空可选择本地文件）","HTTPS catalog URL (leave empty for a local file)")}>
          <input type="url" placeholder="https://plugins.example.org/catalog.boteam-registry" value={url} disabled={busy}
            onChange={event=>setUrl(event.target.value)}/></Field>
        <Button variant="primary" icon={FileCheck2} disabled={!key.trim()||!sources} busy={busy}
          onClick={()=>perform({operation:"subscribe",key:key.trim(),location:url.trim()||null})}>
          {url.trim()?t("检查并订阅","Verify & subscribe"):t("选择本地签名索引","Choose a signed file")}</Button>
      </section>
    </div>
    <Notice>{error}</Notice>
  </Modal>;
}
