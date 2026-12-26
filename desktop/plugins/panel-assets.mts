import { randomUUID } from 'node:crypto'
import type { PluginBounds, PluginRuntimeSpec } from '../../shared/contracts/plugins.mts'

const csp=[
  "default-src 'none'", "script-src 'self'", "style-src 'self'", "img-src data: blob:",
  "frame-src 'none'", "frame-ancestors 'none'", "object-src 'none'", "base-uri 'none'",
  "connect-src 'none'", "worker-src 'none'", "form-action 'none'", "media-src 'none'",
].join('; ')

export function panelResources({panel}:PluginRuntimeSpec,language:'zh'|'en',dark:boolean,scale:number) {
  if ('editor' in panel) throw new Error('System editors require an isolated document session')
  const root='boteam-plugin://'+randomUUID()+'/'
  const url=root+'index.html'
  const files=new Map<string,[string,string]>([
    [url,['text/html',`<!doctype html><html lang="${language}" data-theme="${dark?'dark':'light'}">
      <head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1">
      <link rel="stylesheet" href="/panel.css"><script defer src="/panel.js"></script></head>
      <body>${panel.html}</body></html>`]],
    [root+'panel.js',['text/javascript',panel.script]],
    [root+'panel.css',['text/css',`:root{color-scheme:${dark?'dark':'light'};--scale:${scale}}\n`+panel.css]],
  ])
  return {url,accepts:(target:string)=>files.has(target),serve(target:string) {
    const file=files.get(target)
    if (!file) return new Response(null,{status:404})
    return new Response(file[1],{headers:{
      'Content-Type':file[0]+'; charset=utf-8','Content-Security-Policy':csp,'Referrer-Policy':'no-referrer',
      'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','X-DNS-Prefetch-Control':'off',
      'Permissions-Policy':'camera=(), microphone=(), fullscreen=(), display-capture=(), geolocation=(), clipboard-read=(), clipboard-write=(), usb=(), serial=(), bluetooth=(), payment=()',
    }})
  }}
}

// Even a bad placement request cannot paint over the host navigation or close button.
export function panelBounds(bounds:PluginBounds,area:{width:number;height:number},zoom:number) {
  const x=Math.max(46,Math.round(bounds.x*zoom))
  const y=Math.max(70,Math.round(bounds.y*zoom))
  return {x,y,width:Math.max(0,Math.min(area.width-x,Math.round(bounds.width*zoom))),
    height:Math.max(0,Math.min(area.height-y,Math.round(bounds.height*zoom)))}
}
