import { app } from './kit.mts'

export const palette=app({
  id:'palette',name:['配色检查器','Color lab'],category:'reference',features:['file.save'],
  description:['计算文字对比度，生成色阶与互补色，导出 CSS 变量清单。','Measure text contrast, generate tones and complementary colors, export variables.'],
  html:String.raw`<div class="bar"><label data-en="Text">文字</label><input id="fg" value="#163753" maxlength="7"><input type="color" id="fgColor">
<button id="swap">⇄</button><label data-en="Background">背景</label><input id="bg" value="#edf6ff" maxlength="7"><input type="color" id="bgColor">
<span class="spacer"></span><button id="save" class="primary" data-en="Export variables">导出变量</button></div>
<main class="pad"><section><article id="sample"><b>Aa</b><h2 data-en="A legible pair of colors">清晰易读的颜色组合</h2>
<p data-en="Quick brown fox · 0123456789">工作台文字预览 · 0123456789</p></article><aside>
<small data-en="Contrast ratio">对比度</small><h1 id="ratio"></h1><div id="checks"></div></aside></section>
<h3 data-en="Tints & shades">色阶</h3><div id="tones"></div><h3 data-en="Color wheel">色轮</h3><div id="wheel"></div></main>
<footer data-en="Select a color to set it as your new text color.">单击色块可将它设为文字色。</footer>`,
  css:String.raw`input{width:90px;font-family:var(--mono)}input[type=color]{padding:3px!important;width:36px;height:34px}
main{max-width:1180px;align-self:center;width:100%}section{display:grid;grid-template-columns:2fr 1fr;gap:22px}
article,aside{padding:1.7em;border-radius:13px;border:1px solid var(--line)}article b{font-size:5.6em;line-height:1.28;letter-spacing:-.05em}article p{padding-top:8px}
aside h1{font-size:2.75em;letter-spacing:-.04em}aside div div{display:flex;justify-content:space-between;font-size:.91em;margin-top:9px}
h3{margin:20px 0 10px}#tones,#wheel{display:flex;gap:5px;flex-wrap:wrap}main button{flex:1;min-height:86px;min-width:80px;display:flex;align-items:end;justify-content:center;font: .88em var(--mono);border-radius:9px}`,
  script:String.raw`const rgb=hex=>[1,3,5].map(i=>parseInt(hex.slice(i,i+2),16))
const hex=rgb=>'#'+rgb.map(n=>Math.round(n).toString(16).padStart(2,'0')).join('')
function lum(values){
  const [r,g,b]=values.map(n=>n/255).map(n=>n<=.04045?n/12.92:Math.pow((n+.055)/1.055,2.4))
  return .2126*r+.7152*g+.0722*b
}
function hue(angle){
  const k=n=>(n+angle/30)%12
  return [0,8,4].map(n=>255*(.52-.36*Math.max(-1,Math.min(k(n)-3,9-k(n),1))))
}
let variables=''
function draw(){
  const a=$('fg').value,b=$('bg').value
  if(![a,b].every(c=>/^#[0-9a-f]{6}$/i.test(c))){$('save').disabled=true;return}
  $('save').disabled=false;$('sample').style.color=$('fgColor').value=a;$('sample').style.backgroundColor=$('bgColor').value=b
  const x=lum(rgb(a)),y=lum(rgb(b)),ratio=(Math.max(x,y)+.05)/(Math.min(x,y)+.05)
  $('ratio').textContent=ratio.toFixed(2)+' : 1';$('checks').replaceChildren()
  for(const [label,min] of [['AA · '+t('正文','Normal'),4.5],['AA · '+t('大字','Large'),3],['AAA · '+t('正文','Normal'),7]]){
    const row=el('div',label),mark=el('strong',ratio>=min?t('通过','Pass'):t('未通过','Fail'))
    mark.style.color=ratio>=min?'var(--ok)':'var(--bad)';row.append(mark);$('checks').append(row)
  }
  variables=':root {\n  --ink: '+a+';\n  --background: '+b+';\n'
  const [r,g,blue]=rgb(a)
  const origin=(Math.atan2(Math.sqrt(3)*(g-blue),2*r-g-blue)*180/Math.PI+360)%360
  for(const mode of ['tones','wheel']){
    $(mode).replaceChildren()
    for(let i=0;i<8;i++){
      const c=mode==='wheel'?hue(origin+45*i):rgb(a).map(n=>i<4?255-(255-n)*(.12+.22*i):n*(1-(i-4)*.18))
      const color=hex(c),btn=el('button',color)
      btn.style.backgroundColor=color;btn.style.color=lum(c)>.18?'#101010':'#fff'
      btn.onclick=()=>{$('fg').value=color;draw()};$(mode).append(btn)
      variables+='  --'+mode+'-'+(i+1)+': '+color+';\n'
    }
  }
  variables+='}\n'
}
for(const key of ['fg','bg']){$(key).oninput=draw;$(key+'Color').oninput=()=>{$(key).value=$(key+'Color').value;draw()}}
$('swap').onclick=()=>{const old=$('fg').value;$('fg').value=$('bg').value;$('bg').value=old;draw()}
$('save').onclick=()=>save('colors.txt',variables)
draw()`,
})
