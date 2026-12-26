import { app } from './kit.mts'

export const jsonLens=app({
  id:'json-lens',name:['JSON 浏览器','JSON explorer'],category:'coding',features:['file.open','file.save'],
  openWith:['json'],
  description:['折叠查看结构，搜索字段与值，定位语法错误并导出。','Inspect trees, find keys and values, locate syntax errors and export JSON.'],
  html:String.raw`<div class="bar"><button id="open" data-en="Open file">打开文件</button><button id="pretty" data-en="Format">格式化</button>
<button id="compact" data-en="Minify">压缩</button><button id="clear" data-en="Clear">清空</button>
<div class="spacer"></div><input type="search" id="search" placeholder="搜索字段或值" data-placeholder="Search keys and values">
<button id="export" class="primary" data-en="Save JSON">保存 JSON</button></div>
<main class="split"><section><div class="label"><span id="name"></span><span class="spacer"></span><span id="size"></span></div>
<textarea spellcheck="false" id="source" aria-label="JSON"></textarea></section>
<section class="pane"><div class="label"><span data-en="Tree">结构树</span><span class="spacer"></span>
<button id="all" data-en="Expand all">展开全部</button><button id="fold" data-en="Collapse">折叠</button></div><div id="tree"></div></section></main>
<footer><span id="status"></span><span class="spacer"></span><span class="mono" id="path">$</span></footer>`,
  css:String.raw`section{display:flex;flex-direction:column}.label{min-height:44px}.label button{background:transparent;border:0;box-shadow:none;padding:3px 5px}
#tree{flex:1;overflow:auto;font: .94rem/1.9 var(--mono);padding:14px 18px 24px}
details>div,details>details{margin-left:12px;padding-left:14px;border-left:1px solid var(--strong)}
summary{cursor:pointer;white-space:nowrap}summary::marker{color:var(--dim)}.prop{color:var(--key);cursor:pointer}.prop:hover{text-decoration:underline}.str{color:var(--ok)}.value{color:#b46821}.bad{color:var(--bad);white-space:pre-wrap}
#tree div{overflow-wrap:anywhere}#path{overflow:hidden;text-overflow:ellipsis}`,
  script:String.raw`const source=$('source'),tree=$('tree')
let valid=false, mode=2
$('name').textContent=t('示例 · 工作台','Example · Workspace')
source.value=JSON.stringify({workspace:"BoTeam",active:true,tools:[{name:"JSON lens",formats:["json","txt"],offline:true},{name:"Canvas",formats:["png"],offline:true}],preferences:{language:"zh",scale:1.15,privacy:{network:false,history:null}}},null,2)
function render(){
  tree.replaceChildren()
  const query=$('search').value.trim().toLowerCase()
  let count=0,matches=0
  $('size').textContent=new Blob([source.value]).size.toLocaleString()+' B'
  try {
    const value=JSON.parse(source.value,(_,v,context)=>typeof v==='number'?JSON.rawJSON(context.source):v)
    valid=true
    function visit(key,v,path,level,hit){
      if(count++>=3500||level>48)return null
      const numeric=JSON.isRawJSON(v)
      const child=v!==null && typeof v==='object' && !numeric
      const match=hit || !query || (key+' '+(child?'':numeric?v.rawJSON:String(v))).toLowerCase().includes(query)
      const line=el(child?'details':'div'), label=child?el('summary'):line
      const prop=el('span',key,'prop')
      prop.onclick=e=>{$('path').textContent=path}
      label.append(prop,': ')
      if(!child){
        if(!match)return null
        matches++;label.append(el('span',JSON.stringify(v),typeof v==='string'?'str':'value'))
      }else{
        const keys=Object.keys(v)
        label.append(el('span',Array.isArray(v)?'[ '+keys.length+' ]':'{ '+keys.length+' }','dim'))
        line.append(label);line.open=!!query || level<mode
        for(const k of keys){
          if(count>=3500)break
          const node=visit(k,v[k],path+(Array.isArray(v)?'['+k+']':'.'+k),level+1,match)
          if(node)line.append(node)
        }
        if(!match && line.children.length===1)return null
      }
      return line
    }
    const root=visit('$',value,'$',0,false)
    tree.append(root || el('p',t('无匹配结果','No matches'),'dim'))
    $('status').textContent=(query?matches+t(' 个匹配值',' matches'):t('JSON 有效','Valid JSON'))+'  ·  '+source.value.split('\n').length+t(' 行',' lines')+(count>=3500?t(' · 显示前 3500 个节点',' · First 3500 nodes'):'')
  }catch(e){
    valid=false
    const match=/position (\d+)/.exec(e.message)
    $('status').textContent=t('无效的 JSON','Invalid JSON')
    tree.append(el('p',source.value?e.message:t('输入 JSON 或打开文件','Enter JSON or open a file'),'bad'))
    if(match){
      const jump=el('button',t('定位错误','Locate error'))
      jump.onclick=()=>{source.focus();source.setSelectionRange(+match[1],+match[1]+1)}
      tree.append(jump)
    }
  }
  for(const id of ['pretty','compact','export'])$(id).disabled=!valid
}
// Only change whitespace between validated tokens. Keep duplicate keys, order and number literals.
function format(pretty){
  render()
  if(!valid)return
  let result='',depth=0,previous=''
  const indent=()=>'\n'+'  '.repeat(depth)
  for(const [token] of source.value.matchAll(/"(?:[^"\\]|\\.)*"|[{}\[\],:]|[^\s{}\[\],:"]+/g)){
    if(pretty){
      const close=token==='}'||token===']'
      if(close)depth--
      const afterOpen=previous==='{'||previous==='['
      if(previous===':')result+=' '
      else if(previous===','||afterOpen!==close)result+=indent()
      if(token==='{'||token==='[')depth++
    }
    result+=token
    previous=token
    if(result.length>8*1024*1024){
      $('status').textContent=t('格式化后文件过大，已保留原文','Result too large, source preserved')
      return
    }
  }
  source.value=result
  render()
}
$('pretty').onclick=()=>format(true)
$('compact').onclick=()=>format(false)
function load(file){if(file){$('name').textContent=file.name;source.value=file.data;render()}}
$('open').onclick=async()=>load(await plugin.openFile())
plugin.initialFile().then(load)
$('export').onclick=()=>{render();if(valid)save('document.json',source.value)}
$('clear').onclick=()=>{source.value='';$('name').textContent='JSON';source.focus();render()}
$('all').onclick=()=>{mode=50;render()};$('fold').onclick=()=>{mode=1;render()}
source.oninput=$('search').oninput=debounce(render,100)
render()`,
})
