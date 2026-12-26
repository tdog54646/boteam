import { app } from './kit.mts'

export const referenceDesk=app({
  id:'reference-desk',name:['本地资料库','Local reference library'],category:'reference',features:['storage.local','file.open','file.save'],
  privateChat:true,tool:{name:'search_library',backend:'worker',description:'Search an approved private reference library for short matching excerpts.'},
  description:['导入文档、检索段落，可把检索工具仅交给本轮 Bot。','Search private notes locally and optionally grant search for one turn.'],
  html:String.raw`<div class="bar"><button id="open" data-en="Import text">导入文本</button><button id="export" data-en="Export">导出</button>
<span class="spacer"></span><button id="commit" class="primary" data-en="Save library">保存资料</button></div>
<main class="split"><section><div class="label" data-en="Separate paragraphs with a blank line">用空行分隔段落</div>
<textarea id="notes" placeholder="在这里输入资料，或导入本机文本…" data-placeholder="Enter notes or import a text file"></textarea></section>
<section class="pane pad"><form><input id="q" placeholder="搜索已保存的内容" data-placeholder="Search saved notes" maxlength="400" required>
<button data-en="Search">搜索</button></form><div id="hits"></div></section></main>
<footer><span id="state"></span><span class="spacer"></span><span data-en="Optional turn tool · search_library">可选本轮工具 · search_library</span></footer>`,
  css:String.raw`section{display:flex;flex-direction:column}form{display:flex;gap:10px}form input{flex:1}#hits{overflow:auto}article{padding:14px;background:var(--bg);border:1px solid var(--line);border-radius:10px;margin-top:12px;overflow-wrap:anywhere;white-space:pre-wrap}
article small{color:var(--key);display:block;margin-bottom:5px}#hits>p{margin-top:20px;color:var(--dim)}`,
  script:String.raw`let revision=0,saved=''
function state(){const size=new TextEncoder().encode($('notes').value).length
  $('state').textContent=(saved===$('notes').value?t('本机资料','Local notes'):t('尚未保存','Unsaved'))+' · '+size+' / 24000 B'
  $('commit').disabled=size>24000
}
plugin.read().then(data=>{revision=data.revision;saved=$('notes').value=data.value||'';state()})
$('notes').oninput=state
$('open').onclick=async()=>{const f=await plugin.openFile();if(f){$('notes').value=f.data;state()}}
$('export').onclick=()=>save('library.txt',$('notes').value)
$('commit').onclick=async()=>{
  const text=$('notes').value
  revision=await plugin.write(revision,text);saved=text;state();say(t('资料已保存','Library saved'))
}
document.querySelector('form').onsubmit=async e=>{
  e.preventDefault()
  const hits=await plugin.worker('search',{query:$('q').value,notes:saved})
  $('hits').replaceChildren()
  for(const hit of hits){
    const card=el('article');card.append(el('small','# '+hit.section),hit.text);$('hits').append(card)
  }
  if(!hits.length)$('hits').append(el('p',t('没有匹配的段落','No matching paragraphs')))
}`,
  worker:String.raw`function search({query,notes}){
  const words=query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  return (notes??'').split(/\n\s*\n/).map((text,i)=>({section:i+1,text:text.trim()}))
    .filter(p=>p.text&&words.length&&words.every(w=>p.text.toLowerCase().includes(w)))
    .slice(0,6).map(p=>{
      const start=Math.max(0,p.text.toLowerCase().indexOf(words[0])-100)
      return {section:p.section,text:p.text.slice(start,start+600)}
    })
}
exports.call=(action,input)=>action==='search'?search(input):[]
exports.tool=(name,input)=>name==='search_library'?search(input):[]`,
})
