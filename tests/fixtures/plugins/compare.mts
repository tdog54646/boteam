import { app } from './kit.mts'

export const compare=app({
  id:'compare',name:['文本对比','Text diff'],category:'coding',features:['file.open','file.save'],
  openWith:['txt','md','xml','diff','log','yaml','yml','json','csv','tsv'],
  description:['逐行比较两份文本，标出增删并导出对比结果。','Compare two texts line by line and export additions and removals.'],
  html:String.raw`<div class="bar"><button id="left" data-en="Open original">打开原文</button><button id="right" data-en="Open revision">打开新版</button>
<button id="swap" data-en="Swap">交换</button><label><input type="checkbox" id="trim"><span data-en="Ignore whitespace">忽略空白</span></label>
<div class="spacer"></div><button id="export" class="primary" data-en="Export diff">导出差异</button></div>
<main><div class="split"><textarea id="a" aria-label="Before" spellcheck="false"></textarea>
<textarea id="b" aria-label="After" spellcheck="false"></textarea></div>
<div class="label"><strong data-en="Changes">差异</strong><span class="spacer"></span><span id="plus"></span><span id="minus"></span></div>
<div id="diff" class="mono"></div></main>`,
  css:String.raw`main{display:grid;grid-template-rows:minmax(135px,38%) auto 1fr;overflow:hidden}.label{background:var(--base);border-top:1px solid var(--line)}
#diff{overflow:auto;line-height:1.85;padding-bottom:20px;font-size:.93rem}#diff div{display:flex;padding-inline:10px;white-space:pre-wrap;overflow-wrap:anywhere}
#diff b{display:inline-block;flex:0 0 3.8em;text-align:right;padding-right:1.2em;font-weight:450;color:var(--dim);user-select:none;border-right:1px solid var(--line);margin-right:10px}
.ins{background:#18ba8c18}.del{background:#f6505917}.ins,#plus{color:var(--ok)}.del,#minus{color:var(--bad)}`,
  script:String.raw`$('a').value=t('目标：完成工作台\n阶段一：设计\n阶段二：实现\n等待验收','Workspace project\nStage one: Design\nStage two: Build\nAwaiting review')
$('b').value=t('目标：完成工作台\n阶段一：设计\n阶段二：实现\n阶段三：验收\n测试通过','Workspace project\nStage one: Design\nStage two: Build\nStage three: Review\nTests passed')
let patch=''
function diff(){
  const a=$('a').value.split('\n'),b=$('b').value.split('\n'),n=a.length,m=b.length
  $('diff').replaceChildren();$('export').disabled=true
  if(n*m>4000000||n+m>12000){$('diff').textContent=t('行数过多，请拆分后再比较','Too many lines. Split the input.');$('plus').textContent=$('minus').textContent='';return}
  const key=s=>$('trim').checked?s.trim().replace(/\s+/g,' '):s
  const x=a.map(key),y=b.map(key),table=Array.from({length:n+1},()=>new Uint16Array(m+1))
  for(let i=n-1;i>=0;i--)for(let j=m-1;j>=0;j--)
    table[i][j]=x[i]===y[j]?1+table[i+1][j+1]:Math.max(table[i][j+1],table[i+1][j])
  let i=0,j=0,plus=0,minus=0
  patch='--- before\n+++ after\n@@ -1,'+n+' +1,'+m+' @@\n'
  while(i<n||j<m){
    const row=el('div');let line,op=' '
    const before=i,after=j
    if(i<n && j<m && x[i]===y[j]){line=a[i++];j++}
    else if(i===n || (j<m && table[i][j+1]>table[i+1][j])){op='+';line=b[j++];plus++;row.className='ins'}
    else {op='-';line=a[i++];minus++;row.className='del'}
    row.append(el('b',i===before?'':i),el('b',j===after?'':j),el('span',op+' '+line))
    patch+=op+line+'\n';$('diff').append(row)
  }
  $('plus').textContent='+'+plus;$('minus').textContent='−'+minus;$('export').disabled=false
}
$('a').oninput=$('b').oninput=debounce(diff,150);$('trim').onchange=diff
for(const [button,id] of [['left','a'],['right','b']])$(button).onclick=async()=>{const f=await plugin.openFile();if(f){$(id).value=f.data;diff()}}
$('swap').onclick=()=>{const a=$('a').value;$('a').value=$('b').value;$('b').value=a;diff()}
$('export').onclick=()=>{diff();if(!$('export').disabled)save('changes.diff',patch)}
diff()
plugin.initialFile().then(file=>{if(file){$('a').value=file.data;$('b').value=file.data;diff()}})`,
})
