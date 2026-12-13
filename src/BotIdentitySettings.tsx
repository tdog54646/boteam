import type { Avatar, Bot, Labels, RunCommand } from "./model.ts";
import {useRef,useState} from "react";
import { ChevronLeft, ChevronRight, ImagePlus, Shuffle, Undo2 } from "lucide-react";
import { avatarOf,mascotColors,mascotOutfits,selectableMascots } from "../shared/bot-avatar.mts";
import { BotAvatar,readBotPicture } from "./BotAvatar";
import { cropBotPicture,botPictureAccept,botPictureData } from "./botPictureFile";
import { useLanguage } from "./preferences";
import { Button,Field,IconButton,Notice,errorText } from "./ui";
import { BotAvatarGenerator } from "./BotAvatarGenerator";
import "./bot-identity.css";

interface MascotPatch { avatar: string, color?: string | null, outfit?: string | null }
type PicturePatch = MascotPatch | {png: string};

const outfits: Labels = {tie:["领带","Tie"],detective:["侦探","Detective"],"hard-hat":["安全帽","Hard hat"],reviewer:["审阅者","Reviewer"],
  "night-shift":["夜班","Night shift"],artist:["艺术家","Artist"],scientist:["科学家","Scientist"],party:["派对","Party"],security:["安保","Security"]};

export function MascotPicker({bot,change,disabled=false}: {bot: Avatar & {id: string}, change: (patch: MascotPatch) => void, disabled?: boolean}) {
  const t=useLanguage(), avatar=avatarOf(bot);
  return <>
      <div className="bot-mascot-grid">{selectableMascots.map(id=><button type="button" key={id} aria-label={t("头像 ","Picture ")+id}
        aria-pressed={avatar==="mascot:"+id} disabled={disabled} onClick={()=>change({avatar:"mascot:"+id})}>
        <BotAvatar bot={{...bot,avatar:"mascot:"+id}} size={26}/></button>)}</div>
      {avatar.startsWith("mascot:") && <div className="mascot-look">
        <div className="mascot-swatches" role="group" aria-label={t("背景颜色","Tile color")}>
          {mascotColors.map(color=><button key={color} type="button" disabled={disabled} style={{background:color}}
            aria-label={t("背景颜色 ","Tile color ")+color} aria-pressed={(bot.avatarColor || mascotColors[0])===color}
            onClick={()=>change({avatar,color})}/>)}
          <input type="color" aria-label={t("自定义颜色","Custom color")} disabled={disabled} value={bot.avatarColor || mascotColors[0]}
            onChange={event=>change({avatar,color:event.target.value})}/>
        </div>
        <Field label={t("装扮","Outfit")}><select aria-label={t("装扮","Outfit")} value={bot.avatarOutfit && mascotOutfits.includes(bot.avatarOutfit)?bot.avatarOutfit:""}
          disabled={disabled} onChange={e=>change({avatar,outfit:e.target.value || null})}>
          <option value="">{t("无装扮","No outfit")}</option>
          {mascotOutfits.map(id=><option key={id} value={id}>{t(...(outfits[id] ?? [id,id]))}</option>)}
        </select></Field>
      </div>}
  </>;
}

export function BotIdentitySettings({bot,run,busy}: {bot: Bot, run: RunCommand<"botSetPicture" | "editBot">, busy: boolean}) {
  const t=useLanguage(), avatar=avatarOf(bot);
  const [name,setName]=useState(bot.name);
  const [kept,setKept]=useState<PicturePatch | null>(null), [error,setError]=useState(""), [loading,setLoading]=useState(false);
  const [dragging,setDragging]=useState(false);
  const lock=useRef(false), picker=useRef<HTMLInputElement>(null);
  const disabled=busy||loading;
  const previousLook = {avatar,color:bot.avatarColor ?? null,outfit:bot.avatarOutfit ?? null};
  async function currentPicture(): Promise<PicturePatch> {
    return avatar.startsWith("upload:") ? {png:botPictureData(await readBotPicture(bot.id,avatar),t)} : previousLook;
  }
  async function change(next: PicturePatch | Blob,undo=false) {
    if (lock.current || busy) return;
    lock.current=true;setLoading(true);setError("");
    try {
      const previous=await currentPicture();
      const patch=next instanceof Blob ? {png:await cropBotPicture(next,t)} : next;
      if (await run("botSetPicture",{id:bot.id,expected:avatar,revision:bot.avatarRevision ?? 0,...patch})) setKept(undo ? null : previous);
    } catch (e) {setError(errorText(e));}
    finally {lock.current=false;setLoading(false);}
  }
  function step(by: number) {
    const index=selectableMascots.indexOf(avatar.slice(7));
    const next=index<0 && by<0 ? selectableMascots.length-1 : (Math.max(-1,index)+by+selectableMascots.length)%selectableMascots.length;
    change({avatar:"mascot:"+selectableMascots[next]});
  }
  return <div className="bot-identity-settings">
    <Notice>{error}</Notice>
    <form onSubmit={event=>{event.preventDefault();if (!disabled && name.trim() && name.trim()!==bot.name) run("editBot",{id:bot.id,name:name.trim()});}}>
      <Field label={t("Bot 名称","Bot name")}><input value={name} maxLength={120} onChange={e=>setName(e.target.value)}/></Field>
      <Button type="submit" disabled={disabled||!name.trim()||name.trim()===bot.name}>{t("保存名称","Save name")}</Button>
    </form>
    <section tabIndex={0} aria-label={t("Bot 头像","Bot picture")} className={"bot-picture-picker"+(dragging?" dragging":"")}
      onPaste={e=>{const file=Array.from(e.clipboardData.files).find(f=>f.type.startsWith("image/"));if(file){e.preventDefault();change(file);}}}
      onDragOver={e=>{if(e.dataTransfer.types.includes("Files")){e.preventDefault();setDragging(true);}}}
      onDragLeave={e=>{if(!(e.relatedTarget instanceof Node) || !e.currentTarget.contains(e.relatedTarget))setDragging(false);}}
      onDrop={e=>{e.preventDefault();setDragging(false);const files=Array.from(e.dataTransfer.files);const file=files.find(f=>f.type.startsWith("image/"))||files[0];if(file)change(file);}}>
      <div className="bot-picture-preview">
        <IconButton icon={ChevronLeft} label={t("上一个头像","Previous picture")} disabled={disabled} onClick={()=>step(-1)}/>
        <BotAvatar bot={bot} size={68}/>
        <IconButton icon={ChevronRight} label={t("下一个头像","Next picture")} disabled={disabled} onClick={()=>step(1)}/>
      </div>
      <MascotPicker bot={bot} change={change} disabled={disabled}/>
      <input type="file" ref={picker} hidden accept={botPictureAccept} onChange={e=>{if(e.target.files?.[0])change(e.target.files[0]);e.target.value="";}}/>
      <div className="bot-picture-tools">
        <Button icon={ImagePlus} disabled={disabled} onClick={()=>picker.current?.click()}>{t("上传图片","Upload picture")}</Button>
        <IconButton icon={Shuffle} disabled={disabled} label={t("随机头像","Shuffle picture")} onClick={()=>{
          const pool=selectableMascots.filter(id=>"mascot:"+id!==avatar);
          change({avatar:"mascot:"+pool[Math.floor(Math.random()*pool.length)]});
        }}/>
        {kept && <IconButton icon={Undo2} disabled={disabled} label={t("撤销头像更改","Undo picture change")} onClick={()=>change(kept,true)}/>}
      </div>
      <BotAvatarGenerator key={bot.id} owner={bot.id} disabled={disabled} apply={async png=>{
        const previous=await currentPicture();
        await window.boteam.invoke("botSetPicture",{id:bot.id,expected:avatar,revision:bot.avatarRevision ?? 0,png});
        setKept(previous);
      }}/>
      <small>{t("可将图片拖到这里，或粘贴剪贴板中的图片。","Drop or paste a picture here.")}</small>
    </section>
  </div>;
}
