import type { Translate } from "./model.ts";
const types = ["image/png","image/jpeg","image/webp","image/gif","image/avif"];
export const botPictureAccept = [...types,".icns"].join(",");

// Modern ICNS entries contain PNG images at several sizes. Pick the closest large-enough one.
function icnsImage(bytes: Uint8Array<ArrayBuffer>) {
  if (bytes.length < 8 || bytes[0] !== 105 || bytes[1] !== 99 || bytes[2] !== 110 || bytes[3] !== 115) return null;
  const view = new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
  const end = view.getUint32(4);
  if (end !== bytes.length) return null;
  let best: Uint8Array<ArrayBuffer> | null = null, bestSide = 0;
  for (let start=8; start<end;) {
    if (start+8>end) return null;
    const size = view.getUint32(start+4), png = start+8;
    if (size<8 || start+size>end) return null;
    if (size>=32 && view.getUint32(png)===0x89504e47 && view.getUint32(png+4)===0x0d0a1a0a) {
      const side = Math.min(view.getUint32(png+16),view.getUint32(png+20));
      if (bestSide<512 ? side>bestSide : side>=512 && side<bestSide) {
        bestSide=side; best=bytes.subarray(png,start+size);
      }
    }
    start+=size;
  }
  return best ? new Blob([best],{type:"image/png"}) : null;
}

export function botPictureData(url: string, t: Translate) {
  const prefix = "data:image/png;base64,";
  if (!url.startsWith(prefix) || url.length === prefix.length)
    throw new Error(t("无法读取图片。", "Could not read picture."));
  return url.slice(prefix.length);
}

export async function cropBotPicture(file: Blob | undefined, t: Translate) {
  if (!file || file.size > 10*1024*1024) throw new Error(t("请选择 10 MB 以内的图片。","Choose a picture up to 10 MB."));
  const source = types.includes(file.type) ? file : icnsImage(new Uint8Array(await file.arrayBuffer()));
  if (!source) throw new Error(t("请选择 PNG、JPEG、WebP、GIF、AVIF 或 ICNS 图片。","Choose a PNG, JPEG, WebP, GIF, AVIF or ICNS picture."));
  let bitmap: ImageBitmap;
  try { bitmap = await createImageBitmap(source); }
  catch { throw new Error(t("无法读取此图片。","This picture could not be read.")); }
  try {
    const side = Math.min(bitmap.width,bitmap.height);
    if (side<128) throw new Error(t("图片的短边至少需要 128 像素。","The short side must be at least 128 pixels."));
    const canvas = document.createElement("canvas");
    canvas.width=canvas.height=512;
    const ctx=canvas.getContext("2d");
    if (!ctx) throw new Error(t("无法读取图片。", "Could not read picture."));
    ctx.imageSmoothingQuality="high";
    ctx.drawImage(bitmap,(bitmap.width-side)/2,(bitmap.height-side)/2,side,side,0,0,512,512);
    return botPictureData(canvas.toDataURL("image/png"), t);
  } finally { bitmap.close(); }
}
