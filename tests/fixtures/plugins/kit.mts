import type { PanelFeature, PluginCapability, PluginCategory, PluginEvent, PluginManifest, PluginRuntimeSpec } from '../../../shared/contracts/plugins.mts'

type Words=[string,string]
const text=([zh,en]:Words)=>({zh,en})
interface Options {
  id:string; name:Words; description:Words; category:PluginCategory
  features:PanelFeature[]; html:string; css:string; script:string
  openWith?:PluginRuntimeSpec['openWith']
  worker?:string; events?:PluginEvent[]; privateChat?:boolean; tool?:PluginRuntimeSpec['tool']
}
const reasons:Record<Exclude<PluginCapability,'draft.insert'|'service.check'>,Words>={
  'panel.open':['显示交互界面。插件页面不能访问工作台桥。','Display an interactive view without the workbench bridge.'],
  'storage.local':['在本机保存面板的数据。卸载后删除。','Save local panel data until uninstall.'],
  'file.open':['导入你选择的文件副本。','Import a file you explicitly choose.'],
  'file.save':['将结果写入你通过保存对话框选择的位置。','Write an exported file to a location you choose.'],
  'items.readCounts':['显示本会话事项的状态分布。','Read item counts for this conversation.'],
  'worker.run':['运行本机代码。进程具有当前用户的系统权限。','Run a process with your local user privileges.'],
  'events.task':['观察本会话任务的成功或失败状态，不含正文。','Observe task outcomes in this chat without message bodies.'],
  'tool.use':['支持单轮检索。远程服务还可在面板中手动查询，每次调用前核对实际参数。','Select for a single task. Remote search also supports manual queries. Review every call.'],
}

// These shared helpers are inlined in each download. The guest requires no BoTeam source files.
const style=`
:root{--bg:#fff;--base:#f7f8fa;--ink:#1c2029;--dim:#727887;--line:#e3e6eb;--strong:#cdd4df;--key:#365fcf;--soft:#eaeeff;--ok:#087e68;--bad:#c33d3d;--shadow:0 1px 3px #16274c0b;--mono:ui-monospace,SFMono-Regular,Consolas,monospace}
:root[data-theme=dark]{--bg:#1e2024;--base:#17191c;--ink:#edeff4;--dim:#a4adbb;--line:#353941;--strong:#4a505b;--key:#99adff;--soft:#283256;--ok:#52d9b0;--bad:#ff8a8a}
*{box-sizing:border-box}html,body{padding:0;margin:0;height:100%;color:var(--ink);background:var(--bg);font:calc(14px * var(--scale))/1.55 -apple-system,BlinkMacSystemFont,system-ui,sans-serif}
body{display:flex;flex-direction:column}button,input,textarea,select{font:inherit;color:inherit;background:var(--bg)}
button,input:not([type=range]),select{border:1px solid var(--line);padding:.43em .8em;border-radius:7px;line-height:1.45;min-width:0}
button{cursor:pointer;font-weight:500;box-shadow:var(--shadow);white-space:nowrap}button:hover{border-color:var(--strong);background:var(--base)}button:active{transform:translateY(1px)}
button[aria-pressed=true]{color:var(--key);background:var(--soft);border-color:transparent}
button:disabled{opacity:.48;cursor:default}button.primary{background:var(--ink);color:var(--bg);border-color:var(--ink)}
:focus-visible{outline:2px solid var(--key);outline-offset:1px}
.bar{display:flex;align-items:center;flex-wrap:wrap;gap:8px;padding:12px 20px;border-bottom:1px solid var(--line);font-size:.94rem}
.spacer{flex:1}small,.dim{color:var(--dim)}strong,h1,h2,h3{font-weight:600}h1,h2,h3,p{margin:0}
h2{font-size:1.15rem}h3{font-size:1rem}.mono,textarea,pre,code{font-family:var(--mono)}
textarea{display:block;width:100%;height:100%;border:none;padding:20px;resize:none;font-size:.95rem;line-height:1.65;tab-size:2}
textarea:focus-visible{outline:0;box-shadow:inset 0 0 0 1px var(--key)}
main{flex:1;min-height:0;overflow:auto}.split{display:grid;grid-template-columns:1fr 1fr}.split>*{min-width:0;overflow:auto}.split>*+*{border-left:1px solid var(--line)}
.pad{padding:22px}.pane{background:var(--base)}.label{display:flex;gap:7px;align-items:center;color:var(--dim);font-size:.88rem;padding:8px 16px;border-bottom:1px solid var(--line)}
footer{display:flex;gap:16px;padding:8px 18px;font-size:.86rem;align-items:center;border-top:1px solid var(--line);color:var(--dim);white-space:nowrap;overflow:hidden}
#notice{position:fixed;z-index:100;bottom:38px;left:50%;transform:translateX(-50%);padding:9px 18px;background:var(--ink);color:var(--bg);font-size:.92rem;border-radius:9px;box-shadow:0 4px 24px #141b3033;max-width:80%;overflow-wrap:anywhere}
[hidden]{display:none!important}input[type=range]{accent-color:var(--key);min-width:0}
`
const script=`
'use strict';
const $=id=>document.getElementById(id),en=document.documentElement.lang==='en',t=(zh,eng)=>en?eng:zh
function el(tag,text,cl){const node=document.createElement(tag);if(text!==undefined)node.textContent=text;if(cl)node.className=cl;return node}
for (const e of document.querySelectorAll('[data-en]')) if(en)e.textContent=e.dataset.en
for (const e of document.querySelectorAll('[data-placeholder]')) if(en)e.placeholder=e.dataset.placeholder
let noticeTimer
function say(message){const bar=$('notice');bar.textContent=message;bar.hidden=false;clearTimeout(noticeTimer);noticeTimer=setTimeout(()=>bar.hidden=true,3800)}
function fail(e){say(e?.message||t('操作失败','Operation failed'))}
window.addEventListener('unhandledrejection',e=>fail(e.reason))
async function save(name,data){if(await plugin.saveFile(name,data))say(t('已保存','Saved'))}
function downloadCanvas(canvas,name){return save(name,canvas.toDataURL('image/png').split(',')[1])}
function debounce(fn,delay){let timer;return (...args)=>{clearTimeout(timer);timer=setTimeout(()=>fn(...args),delay)}}
`
export function app(data:Options):PluginManifest {
  const {id,category,features,html,css,worker,events=[],tool}=data
  const caps:(keyof typeof reasons)[]=['panel.open',...features]
  if (worker) caps.push('worker.run')
  if (events.includes('task.finished')) caps.push('events.task')
  if (tool) caps.push('tool.use')
  return {manifestVersion:2,apiVersion:2,engines:{boteam:'1.0.0'},id,category,version:'1.0.0',
    author:'BoTeam',name:text(data.name),description:text(data.description),execution:worker?'trusted-worker':'sandboxed-ui',
    contributes:{templates:[],commands:[],cards:[],serviceRefs:[]},settings:[],
    capabilities:caps.map(id=>({id,required:true,reason:text(reasons[id])})),
    runtime:{scope:data.privateChat?'private':'workspace',features,...(data.openWith && {openWith:data.openWith}),
      panel:{html:html+'<output id="notice" role="status" hidden></output>',css:style+'\n'+css,script:script+'\n'+data.script},
      ...(worker && {worker:{script:worker,events}}),...(tool && {tool})},
  }
}
