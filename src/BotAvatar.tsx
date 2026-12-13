import type { Avatar } from "./model.ts";
import React, { useEffect, useState } from "react";
import { avatarOf, botMascot, darkMascotTile, mascotColors } from "../shared/bot-avatar.mts";

type OutfitRect = [x: number, y: number, width: number, height: number];
interface OutfitLayout {
  sheet: [width: number, height: number];
  layers: Record<string, {rect: OutfitRect, at: OutfitRect, faceRect?: OutfitRect}>;
}

const faces = import.meta.glob<string>("../assets/bot-avatars/*.webp", { eager: true, import:"default" });
const sheets = import.meta.glob<string>("../assets/bot-avatars/outfits/*.webp", {eager:true,import:"default"});
const layouts = import.meta.glob<OutfitLayout>("../assets/bot-avatars/outfits/*.json", {eager:true,import:"default"});
const images = new Map<string, Promise<string>>();

function OutfitLayer({sheet,dimensions,rect,at}: {sheet: string, dimensions: OutfitLayout["sheet"], rect: OutfitRect, at: OutfitRect}) {
  const [width,height]=dimensions, [sx,sy,sw,sh]=rect;
  const [left,top,w,h]=at.map(n=>n/128*100+"%");
  return <span style={{position:"absolute",overflow:"hidden",left,top,width:w,height:h}}>
    <img src={sheet} alt="" draggable={false} decoding="async" style={{display:"block",maxWidth:"none",
      width:width/sw*100+"%",height:height/sh*100+"%",transform:`translate(${-sx/width*100}%, ${-sy/height*100}%)`}}/>
  </span>;
}

export function readBotPicture(id: string, avatar: string) {
  const key = id + "/" + avatar;
  const cached = images.get(key);
  if (cached) return cached;
  const load = window.boteam.invoke("botReadPicture",{id,avatar}).catch((error: unknown) => {
    images.delete(key); throw error;
  });
  images.set(key,load);
  if (images.size > 32) {
    const first = images.keys().next();
    if (!first.done) images.delete(first.value);
  }
  return load;
}

export function BotAvatar({ bot, size = 24 }: {bot: Avatar & {id: string}, size?: number}) {
  const avatar = avatarOf(bot), id = bot?.id;
  const [upload,setUpload] = useState<{avatar: string, src: string} | null>(null);
  useEffect(() => {
    if (!avatar.startsWith("upload:") || !id) return;
    let active = true;
    readBotPicture(id,avatar).then(src => {if (active) setUpload({avatar,src});}).catch(() => {});
    return () => {active = false;};
  },[id,avatar]);
  const mascot = avatar.startsWith("mascot:") ? avatar.slice(7) : botMascot(id);
  const photo = avatar.startsWith("upload:") && upload && upload.avatar === avatar && upload.src;
  const color = bot?.avatarColor || mascotColors[0];
  const root = "../assets/bot-avatars/outfits/"+bot?.avatarOutfit;
  const layout = layouts[root+".json"], art = layout?.layers[mascot], sheet = sheets[root+".webp"];
  const base: React.CSSProperties = {position:"absolute",inset:0,width:"100%",height:"100%",objectFit:"contain"};
  return <span className="bot-mascot" aria-hidden="true" style={{flex:"none",display:"inline-block",position:"relative",
    width:size,height:size,overflow:"hidden",borderRadius:"22%",backgroundColor:color}}>
    {!photo && darkMascotTile(color) && <img src={faces[`../assets/bot-avatars/${mascot}-rim.webp`]} style={base} draggable={false} alt=""/>}
    {!photo && layout && sheet && art?.faceRect
      ? <OutfitLayer sheet={sheet} dimensions={layout.sheet} rect={art.faceRect} at={[0,0,128,128]}/>
      : <img src={photo || faces[`../assets/bot-avatars/${mascot}.webp`]} style={base} alt="" draggable={false}/>}
    {!photo && layout && sheet && art && <OutfitLayer sheet={sheet} dimensions={layout.sheet} rect={art.rect} at={art.at}/>}
  </span>;
}
