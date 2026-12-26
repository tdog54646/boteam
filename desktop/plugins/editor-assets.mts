import { randomUUID } from 'node:crypto'
import { extname } from 'node:path'
import type { EditorId } from '../../shared/contracts/plugins.mts'
import { editors } from '../../shared/plugin-editors.mts'
import { editorBundle } from './editor-bundle.mts'
import { editorClient } from './editor-client.mts'
import type { EditorAppearance } from './editor-protocol.mts'

const mime:Record<string,string>={
  '.html':'text/html; charset=utf-8','.css':'text/css; charset=utf-8','.js':'text/javascript; charset=utf-8',
  '.woff2':'font/woff2',
}

// Only adapt host-specific messages in verified, bundled UI code. Keep the
// editor API, document formats, original files and their checksums intact.
function editorCopy(id:EditorId,data:Buffer,language:EditorAppearance['language']) {
  const t=(zh:string,en:string)=>language==='zh'?zh:en
  const source=data.toString('utf8')
  if(id==='excalidraw')return source
    .replace('Saving files needs the Orca desktop app',t('当前无法保存文件。','Saving files is unavailable.'))
    .replace("Orca couldn't ask to open this link",t('无法请求打开此链接。','Unable to request opening this link.'))
  return source
    .replace("The image with markup is over Orca's 64 MiB limit, too large to save.",
      t('标注后的图片超过 64 MiB，无法保存。','The marked-up image exceeds the 64 MiB save limit.'))
    .replace("Orca didn't take the markup: ",t('无法应用标注。','Could not apply the markup. '))
    .replace("Orca doesn't let plugins copy images yet. ${rt} saves the markup into the image",
      t('不支持直接复制图片。按 ${rt} 保存标注','Copying images is unavailable. Press ${rt} to save the markup'))
    .replace('; Export saves a copy as a new PNG.',t('，或导出为新的 PNG 图片。',', or export a new PNG.'))
    .replace('" instead."',t('"。"','"."'))
    .replace("This image is too large to mark up (${c.megapixels} megapixels; the limit is ${me/1e6}). Switch to Orca's viewer in the view toggle.",
      t('图片过大，无法标注。请将图片缩小到 ${me/1e4} 万像素以内。','This image is too large to mark up. Reduce it to ${me/1e6} megapixels or less.'))
    .replace('Image Markup 2 needs a newer Orca. Update Orca, or switch to its viewer in the view toggle.',
      t('无法启动图片标注。请更新 BoTeam 后重试。','Image Markup could not start. Update BoTeam and try again.'))
}

export function editorResources(id:EditorId,entry:string,appearance:EditorAppearance) {
  const spec=editors[id]
  if(!spec.files.some(file=>file.entry===entry))throw new Error('Unknown document handler')
  const root='boteam-editor://'+randomUUID()+'/'
  const url=root+entry
  const nonce=randomUUID()
  const files=new Map<string,Buffer>()
  const options={...appearance,links:id==='excalidraw',exportFiles:!!spec.export.length}
  const init='<script nonce="'+nonce+'">('+editorClient.toString()+')('+JSON.stringify(options)+')</script>'
  const bundle=editorBundle(id)
  const html=editorCopy(id,bundle.get('editor/'+entry)!,appearance.language).replaceAll('<script>','<script nonce="'+nonce+'">')
    .replace('<head>',()=>'<head>'+init)
  files.set(url,Buffer.from(html))
  for(const [name,data] of bundle) {
    if(!name.startsWith('editor/assets/') || !mime[extname(name)])continue
    const adapt=name.endsWith('.js') && data.includes('Orca')
    files.set(root+name.slice(7),adapt?Buffer.from(editorCopy(id,data,appearance.language)):data)
  }
  const csp=[
    "default-src 'none'","script-src 'self' 'nonce-"+nonce+"'",
    "worker-src 'self' blob:","style-src 'self' 'unsafe-inline'","font-src 'self' data: blob:",
    "img-src 'self' data: blob:","connect-src 'self'","frame-src 'none'","frame-ancestors 'none'",
    "object-src 'none'","form-action 'none'","base-uri 'none'","media-src 'none'",
  ].join('; ')
  return {url,accepts:(target:string)=>files.has(target),serve(target:string){
    const file=files.get(target)
    if(!file)return new Response(null,{status:404})
    return new Response(Uint8Array.from(file),{headers:{
      'Content-Type':mime[extname(target)]!,'Content-Security-Policy':csp,'Referrer-Policy':'no-referrer',
      'X-Content-Type-Options':'nosniff','Cache-Control':'no-store','X-DNS-Prefetch-Control':'off',
      'Permissions-Policy':'camera=(), microphone=(), geolocation=(), clipboard-read=(), payment=()',
    }})
  }}
}
