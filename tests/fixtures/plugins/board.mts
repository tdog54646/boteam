import { app } from './kit.mts'

export const board=app({
  id:'board',name:['本地看板','Personal board'],category:'planning',features:['storage.local','file.save','file.open'],
  description:['拖动卡片安排进度，跨重启保留，支持导入导出。','Organize cards by drag and drop, keep changes locally, import and export boards.'],
  html:String.raw`<div class="bar"><form id="add"><input id="title" required maxlength="240" placeholder="输入卡片标题" data-placeholder="New card title" autocomplete="off"><button class="primary" data-en="+ Add">＋ 添加</button></form>
<span class="spacer"></span><button id="undo" data-en="Undo">撤销</button><button id="open" data-en="Import">导入</button><button id="export" data-en="Export">导出</button></div>
<main id="columns"></main><footer><span id="summary"></span><span class="spacer"></span><span id="saved"></span></footer>`,
  css:String.raw`#add{display:flex;gap:8px}#title{width:min(340px,40vw)}
main{display:grid;grid-template-columns:repeat(3,minmax(200px,1fr));gap:16px;padding:22px;align-items:stretch}
section{background:var(--base);padding:14px;border-radius:12px;border:1px solid transparent}
section.over{border-color:var(--key);background:var(--soft)}
h3{display:flex;align-items:center;gap:9px;padding:2px 3px 14px}h3:before{content:"";height:10px;width:10px;border-radius:50%;background:#96a3ba}
section:nth-child(2) h3:before{background:#e3973b}section:nth-child(3) h3:before{background:#25ae88}h3 small{font-weight:450}
article{margin-bottom:10px;padding:13px 13px 9px;background:var(--bg);border-radius:9px;border:1px solid var(--line);box-shadow:var(--shadow);cursor:grab}
article p{white-space:pre-line;overflow-wrap:anywhere;font-size:1.02rem;line-height:1.6;user-select:none}article div{display:flex;gap:4px;margin-top:10px}
article button{background:none;box-shadow:none;padding:1px 6px;border:0;font-size:.91rem;color:var(--dim)}
article input{width:100%}
section>small{display:block;margin:14px 0;text-align:center}.saved{color:var(--ok)}`,
  script:String.raw`const names=[t('待开始','To do'),t('进行中','In progress'),t('已完成','Done')]
let cards=[],revision=0,history=[],moving=null,busy=true
function decode(value){
  const list=JSON.parse(value)
  if(!Array.isArray(list)||list.length>160||list.some(c=>!c||typeof c.title!=='string'||!c.title.trim()||c.title.length>240||![0,1,2].includes(c.lane)))throw Error(t('无效的看板','Invalid board'))
  return list.map(c=>({title:c.title,lane:c.lane}))
}
async function commit(next,undo=false){
  if(busy)return false
  busy=true
  try{
    next=decode(JSON.stringify(next))
    revision=await plugin.write(revision,JSON.stringify(next))
    if(!undo){history.push(cards);if(history.length>20)history.shift()}else history.pop()
    cards=next
    $('saved').textContent=t('已保存到本机','Saved locally');$('saved').className='saved'
    draw();return true
  }catch(e){say(t('保存失败。请检查卡片数量，或重新打开以读取其他窗口的更改。','Save failed. Check size or reopen to load changes.'));return false}
  finally{busy=false}
}
function move(index,lane){return commit(cards.map((c,i)=>i===index?{...c,lane}:c))}
function draw(){
  $('columns').replaceChildren()
  names.forEach((name,lane)=>{
    const box=el('section'),head=el('h3',name)
    const count=cards.filter(c=>c.lane===lane).length
    head.append(el('small',count));box.append(head)
    cards.forEach((c,i)=>{
      if(c.lane!==lane)return
      const card=el('article'),buttons=el('div'),label=el('p',c.title);card.draggable=true
      card.ondragstart=e=>{moving=i;e.dataTransfer.setData('text/plain',String(i))}
      card.ondragend=()=>{moving=null;document.querySelectorAll('.over').forEach(e=>e.classList.remove('over'))}
      const button=(text,fn)=>{const b=el('button',text);b.onclick=fn;buttons.append(b)}
      function edit(){
        const field=el('input');field.value=c.title;field.maxLength=240
        field.onkeydown=e=>{
          if(e.isComposing)return
          if(e.key==='Enter'&&field.value.trim())commit(cards.map((v,j)=>j===i?{...v,title:field.value.trim()}:v))
          if(e.key==='Escape')draw()
        }
        field.onblur=()=>{if(!busy)draw()};label.replaceWith(field);field.focus();field.select()
      }
      label.ondblclick=edit
      button(t('编辑','Edit'),edit);button(t('删除','Delete'),()=>commit(cards.filter((_,j)=>i!==j)))
      buttons.append(el('span','','spacer'))
      if(lane)button('←',()=>move(i,lane-1))
      if(lane<2)button('→',()=>move(i,lane+1))
      card.append(label,buttons);box.append(card)
    })
    if(!count)box.append(el('small',t('拖动卡片至此','Drop a card here')))
    box.ondragover=e=>{if(moving!==null){e.preventDefault();box.classList.add('over')}}
    box.ondragleave=()=>box.classList.remove('over')
    box.ondrop=e=>{e.preventDefault();if(moving!==null)move(moving,lane);moving=null}
    $('columns').append(box)
  })
  $('summary').textContent=cards.filter(c=>c.lane===2).length+' / '+cards.length+t(' 已完成',' done')
  $('undo').disabled=!history.length
}
$('add').onsubmit=async e=>{e.preventDefault();const title=$('title').value.trim();if(title&&await commit([...cards,{title,lane:0}]))$('title').value=''}
$('undo').onclick=()=>history.length && commit(history.at(-1),true)
$('export').onclick=()=>save('board.json',JSON.stringify(cards,null,2))
$('open').onclick=async()=>{const f=await plugin.openFile();if(f)await commit(decode(f.data))}
plugin.read().then(data=>{revision=data.revision;cards=data.value?decode(data.value):[];busy=false;draw()})`,
})
