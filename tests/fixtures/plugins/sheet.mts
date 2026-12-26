import { app } from './kit.mts'

export const sheet=app({
  id:'sheet',name:['表格编辑器','Table editor'],category:'productivity',features:['file.open','file.save'],
  openWith:['csv','tsv'],
  description:['编辑 CSV 和 TSV，筛选、排序和统计数值列。','Edit CSV and TSV files with filtering, sorting and numeric totals.'],
  html:String.raw`<div class="bar"><button id="open" data-en="Open CSV / TSV">打开 CSV / TSV</button><button id="new" data-en="New">新建</button>
<button id="row" data-en="+ Row">＋ 行</button><button id="column" data-en="+ Column">＋ 列</button>
<div class="spacer"></div><input id="filter" type="search" placeholder="筛选行" data-placeholder="Filter rows"><button id="save" class="primary" data-en="Export CSV">导出 CSV</button></div>
<div class="label"><b id="name"></b><span class="spacer"></span><label class="protect"><input type="checkbox" id="protect" checked>
<span data-en="Export possible formulas as text">导出时将疑似公式转为文本</span></label> · <span data-en="First row contains column names">首行为表头</span></div>
<main><table><thead id="headers"></thead><tbody id="cells"></tbody></table></main>
<footer><span id="info"></span><span class="spacer"></span><span id="sum"></span></footer>`,
  css:String.raw`table{border-spacing:0;min-width:100%;font-variant-numeric:tabular-nums}td,th{border-bottom:1px solid var(--line);border-right:1px solid var(--line);padding:0;min-width:145px;white-space:nowrap;text-align:left}
th{background:var(--base);position:sticky;top:0;z-index:2}td:first-child,th:first-child,td:last-child,th:last-child{min-width:36px;width:42px;text-align:center;color:var(--dim);font-size:.88rem;background:var(--base)}
td textarea,th input[type=text]{padding:10px 12px;font:inherit;border:0;display:block;border-radius:0;line-height:20px;min-height:40px;background:transparent}
td textarea{height:40px;overflow:auto;white-space:pre}th input[type=text]{display:inline-block;width:calc(100% - 43px);padding:11px 12px}
td textarea:focus,th input:focus{box-shadow:inset 0 0 0 2px var(--ok);outline:0;background:var(--bg)}th button,td button{background:none;border:0;box-shadow:none;color:var(--dim);font-size:1rem;padding:5px 9px}
.protect{display:flex;align-items:center;gap:4px;cursor:pointer}.label b{overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
#sum{color:var(--ok);font-weight:550}tbody tr:hover{background:var(--base)}`,
  script:String.raw`const input=(row,col,header=false)=>{
  const node=el(header?'input':'textarea')
  if(header)node.type='text'
  node.value=row[col]??'';node.spellcheck=false
  node.setAttribute('aria-label',(header?'Header ':'Cell ')+(col+1))
  node.oninput=()=>{row[col]=node.value;stats()}
  node.onfocus=()=>{selected=col;stats()}
  return node
}
let rows=[[t('项目','Item'),t('负责人','Owner'),t('进度','Progress'),t('工时','Hours')],['Onboarding','Alex','75%',12],['Design','Casey','50%',8],['QA','Sam','20%',4]].map(r=>r.map(String))
let visible=[],selected=3,sort=-1,direction=1
$('name').textContent=t('示例 · 迭代计划','Example · Iteration')
function parse(text,delimiter){
  const data=[];let r=[],field='',quoted=false
  for(let i=0;i<text.length;i++){
    const c=text[i]
    if(c==='"'){
      if(quoted && text[i+1]==='"'){field+='"';i++}
      else quoted=!quoted
    }else if(!quoted && c===delimiter){r.push(field);field=''}
    else if(!quoted && (c==='\r'||c==='\n')){
      if(c==='\r'&&text[i+1]==='\n')i++
      r.push(field);data.push(r);r=[];field=''
    }else field+=c
    if(r.length>=128||data.length>2000)throw new Error(t('最多 2000 行、128 列','Limit: 2000 rows and 128 columns'))
  }
  if(quoted)throw new Error(t('引号未闭合','Unterminated quoted field'))
  if(field||r.length||!data.length){r.push(field);data.push(r)}
  const n=Math.max(...data.map(row=>row.length))
  if(n*data.length>30000 || data.length>2000)throw new Error(t('表格过大','Table too large'))
  for(const row of data)while(row.length<n)row.push('')
  return data
}
function stats(){
  $('info').textContent=visible.length+' / '+(rows.length-1)+t(' 行',' rows')+'   ·   '+rows[0].length+t(' 列',' columns')
  const nums=visible.map(r=>r[selected]?.trim()).filter(n=>n && Number.isFinite(+n)).map(Number)
  const total=nums.reduce((a,b)=>a+b,0)
  $('sum').textContent=nums.length?(rows[0][selected]||'#'+(selected+1))+'   ·   Σ '+total.toLocaleString()+'    '+t('均值 ','Avg ')+(total/nums.length).toLocaleString():''
}
function draw(){
  const h=el('tr');h.append(el('th','#'))
  rows[0].forEach((_,col)=>{
    const box=el('th'),btn=el('button',sort!==col?'⇅':direction===1?'↑':'↓')
    btn.title=t('按此列排序','Sort by column')
    btn.onclick=()=>{
      direction=sort===col?-direction:1;sort=selected=col
      rows=[rows[0],...rows.slice(1).sort((a,b)=>direction*a[col].localeCompare(b[col],undefined,{numeric:true}))]
      draw()
    }
    box.append(input(rows[0],col,true),btn);h.append(box)
  })
  h.append(el('th',''));$('headers').replaceChildren(h)
  const q=$('filter').value.toLowerCase()
  visible=rows.slice(1).filter(r=>r.some(c=>c.toLowerCase().includes(q)))
  const body=$('cells');body.replaceChildren()
  for(const row of visible){
    const tr=el('tr');tr.append(el('td',rows.indexOf(row)))
    row.forEach((_,col)=>{const box=el('td');box.append(input(row,col));tr.append(box)})
    const last=el('td'),remove=el('button','×')
    remove.title=t('删除此行','Delete row');remove.onclick=()=>{rows.splice(rows.indexOf(row),1);draw()}
    last.append(remove);tr.append(last);body.append(tr)
  }
  stats()
}
$('row').onclick=()=>{if(rows.length>=2000 || (rows.length+1)*rows[0].length>30000)return say(t('表格过大','Table too large'))
  rows.push(rows[0].map(()=>''));$('filter').value='';draw();$('cells').lastChild.querySelector('textarea').focus()}
$('column').onclick=()=>{if(rows[0].length>=128 || rows.length*(rows[0].length+1)>30000)return say(t('表格过大','Table too large'))
  rows.forEach(row=>row.push(''));draw();[...$('headers').querySelectorAll('input')].at(-1).focus()}
$('filter').oninput=debounce(draw,120)
function reset(name,data){$('name').textContent=name;rows=data;selected=0;sort=-1;$('filter').value='';draw()}
$('new').onclick=()=>reset(t('未命名','Untitled'),[['A','B','C'],['','','']])
$('open').onclick=async()=>load(await plugin.openFile())
plugin.initialFile().then(load)
function load(file){
  if(!file)return
  reset(file.name,parse(file.data,file.name.toLowerCase().endsWith('.tsv')?'\t':','))
}
$('save').onclick=()=>{
  const safe=$('protect').checked
  const quote=value=>{
    const looksLikeFormula=/^\s*[=+\-@＝＋－＠]/.test(value)&&!/^[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?%?$/i.test(value.trim())
    const prefix=safe&&looksLikeFormula?"'":''
    return '"'+prefix+value.replaceAll('"','""')+'"'
  }
  save('table.csv',rows.map(r=>r.map(quote).join(',')).join('\r\n'))
}
draw()`,
})
