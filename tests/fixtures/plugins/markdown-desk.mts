import { app } from './kit.mts'

export const markdownDesk=app({
  id:'markdown-desk',name:['Markdown 工作台','Markdown desk'],category:'writing',features:['file.open','file.save'],
  openWith:['md','txt'],
  description:['双栏实时预览，编辑标题、引用、清单和代码块。','Live two-pane editing for headings, blockquotes, lists and code.'],
  html:String.raw`<div class="bar"><button id="open" data-en="Open file">打开文件</button><button id="heading">H2</button>
<button id="strong"><b>B</b></button><button id="code">&lt;/&gt;</button>
<button id="check" data-en="Checklist">待办</button><div class="spacer"></div>
<button id="preview" data-en="Reading mode">阅读模式</button><button class="primary" id="save" data-en="Save as…">另存为</button></div>
<main class="split"><textarea id="editor" spellcheck="false" aria-label="Markdown"></textarea><article id="page"></article></main>
<footer><span id="name"></span><span class="spacer"></span><span id="total"></span></footer>`,
  css:String.raw`#editor{background:var(--base);line-height:1.75}#page{padding:30px 36px 70px;line-height:1.85;overflow-wrap:anywhere}
main.read{grid-template-columns:1fr}main.read #page{width:min(100%,820px);margin:auto;max-height:100%;height:100%;border:none}
#page h1{font-size:2rem;letter-spacing:-.04em;border-bottom:1px solid var(--line);padding-bottom:.5em}
#page h2{font-size:1.4rem;margin:1.2em 0 .4em}#page p,#page pre{margin:.65rem 0}#page blockquote{margin:1em 0;border-left:3px solid var(--key);background:var(--soft);padding:.6em 1em}
#page code,#page pre{font-size:.92em;background:var(--base);border-radius:6px;padding:.17em .4em}#page pre{padding:1em;overflow:auto}
#page hr{margin:1em 0;border:0;border-bottom:1px solid var(--line)}#page .done{color:var(--dim);text-decoration:line-through}`,
  script:String.raw`const editor=$('editor'),page=$('page'),tick=String.fromCharCode(96),fence=tick.repeat(3)
$('name').textContent=t('示例 · 随笔.md','Example · Notes.md')
editor.value=t('# 工作台随笔\n\n这是一份可编辑的 **Markdown** 样例。修改左侧内容即可预览。\n\n> 用自己的节奏记录每一个想法。\n\n## 本周计划\n\n- [x] 整理资料\n- [ ] 完成原型\n- [ ] 邀请试用\n\n## 代码片段\n','# Workbench notes\n\nEdit this **Markdown** example on the left to see changes.\n\n> Make space for new ideas.\n\n## This week\n\n- [x] Gather research\n- [ ] Build prototype\n- [ ] Invite testers\n\n## Example\n')+fence+'js\nconst version = 2\n'+fence
function inline(box,text){
  const re=new RegExp('(\\*\\*[^*]+\\*\\*|'+tick+'[^'+tick+']+'+tick+'|\\*[^*]+\\*)','g')
  for(const part of text.split(re)) {
    if(part.startsWith('**')&&part.endsWith('**'))box.append(el('strong',part.slice(2,-2)))
    else if(part.startsWith(tick)&&part.endsWith(tick))box.append(el('code',part.slice(1,-1)))
    else if(part.startsWith('*')&&part.endsWith('*'))box.append(el('em',part.slice(1,-1)))
    else box.append(part)
  }
}
function render(){
  const source=editor.value,lines=source.split('\n');page.replaceChildren()
  let block=null
  for(const line of lines.slice(0,6000)){
    if(line.startsWith(fence)){if(block)block=null;else{block=el('pre');page.append(block)}continue}
    if(block){block.append(line+'\n');continue}
    if(!line.trim())continue
    if(/^---+$/.test(line)){page.append(el('hr'));continue}
    const heading=/^(#{1,6})\s+(.*)/.exec(line),item=/^[-*] (?:\[([x ])\] )?(.*)/i.exec(line)
    const box=el(heading?'h'+heading[1].length:item?'div':line.startsWith('> ')?'blockquote':'p')
    if(item){
      const done=item[1]?.toLowerCase()==='x'
      if(done)box.className='done'
      box.append(item[1]?done?'☑  ':'☐  ':'•  ')
    }
    inline(box,heading?heading[2]:item?item[2]:line.replace(/^> /,''));page.append(box)
  }
  $('total').textContent=source.length+t(' 字符',' chars')+'  ·  '+lines.length+t(' 行',' lines')+(lines.length>6000?t(' · 仅预览前 6000 行',' · Preview limited to 6000 lines'):'')
}
for(const [id,prefix,suffix] of [['heading','## ',''],['strong','**','**'],['code',tick,tick],['check','- [ ] ','']])$(id).onclick=()=>{
  const a=editor.selectionStart,b=editor.selectionEnd,text=editor.value.slice(a,b)
  editor.setRangeText(prefix+text+suffix,a,b,'end')
  editor.focus();editor.setSelectionRange(a+prefix.length,b+prefix.length);render()
}
$('preview').onclick=()=>{
  const read=document.querySelector('main').classList.toggle('read')
  editor.hidden=read;$('preview').textContent=read?t('编辑','Edit'):t('阅读模式','Reading mode')
}
function load(f){if(f){editor.value=f.data;$('name').textContent=f.name;render()}}
$('open').onclick=async()=>load(await plugin.openFile())
plugin.initialFile().then(load)
$('save').onclick=()=>save('notes.md',editor.value)
editor.oninput=debounce(render,90)
render()`,
})
