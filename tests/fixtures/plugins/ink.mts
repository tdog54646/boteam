import { app } from './kit.mts'

export const ink=app({
  id:'ink',name:['自由画板','Canvas'],category:'productivity',features:['file.save','file.open'],
  description:['自由绘制、标注箭头和形状，导出 PNG 或继续编辑。','Draw, annotate with arrows and shapes, export PNG or save an editable board.'],
  html:String.raw`<div class="bar"><button id="open" data-en="Open board">打开画板</button><button id="undo" data-en="Undo">撤销</button>
<button id="redo" data-en="Redo">重做</button><button id="clear" data-en="Clear">清空</button>
<span class="spacer"></span><button id="save" data-en="Save board">保存画板</button><button id="png" class="primary" data-en="Export PNG">导出 PNG</button></div>
<main><div class="tools" id="tools"></div><section><canvas width="1440" height="900" id="canvas"></canvas></section></main>
<footer><span id="info"></span><span class="spacer"></span>1440 × 900</footer>`,
  css:String.raw`main{display:flex;align-items:center;justify-content:center;flex-direction:column;background:var(--base);gap:14px;padding:18px}
section{flex:1;min-height:0;width:100%;display:flex;align-items:center;justify-content:center;container-type:size}
canvas{width:min(100%,160cqh);height:auto;cursor:crosshair;touch-action:none;box-shadow:0 2px 14px #0001;border-radius:6px;background:white}
.tools{display:flex;align-items:center;justify-content:center;flex-wrap:wrap;gap:5px;box-shadow:var(--shadow);background:var(--bg);border:1px solid var(--line);padding:6px;border-radius:13px}
.tools button{border:0;box-shadow:none;padding:5px 8px;font-size:.95rem}.tools .color{width:20px;height:20px;border-radius:50%;margin-inline:3px}
.color[aria-pressed=true]{outline:1.5px solid var(--ink);outline-offset:2px}.tools input{width:82px;margin-left:5px}`,
  script:String.raw`const canvas=$('canvas'),ctx=canvas.getContext('2d')
let marks=[],undone=[],active=null,brush=0,color='#222b42',width=5
const modes=['✎ '+t('画笔','Pen'),'↗ '+t('箭头','Arrow'),'□ '+t('矩形','Box'),'○ '+t('圆形','Oval'),'╱ '+t('线段','Line')]
const colors=['#222b42','#4166ed','#10a38e','#ec685f','#e3a12b','#9a61d9']
function buttons(options,isColor){
  const group=options.map((x,i)=>{
    const node=el('button',isColor?'':x,isColor?'color':'mode')
    node.title=x
    if(isColor)node.style.backgroundColor=x
    node.setAttribute('aria-pressed',String(!i));$('tools').append(node)
    node.onclick=()=>{group.forEach(b=>b.setAttribute('aria-pressed',String(b===node)));if(isColor)color=x;else brush=i}
    return node
  })
}
buttons(modes,false);buttons(colors,true)
const range=el('input');range.type='range';range.min=1;range.max=26;range.value=5;range.oninput=()=>width=+range.value;$('tools').append(range)
function stroke({brush,color,width,points}){
  const [x,y]=points[0],[a,b]=points.at(-1)
  ctx.strokeStyle=color;ctx.fillStyle=color;ctx.lineWidth=width;ctx.lineCap='round';ctx.lineJoin='round';ctx.beginPath()
  if(brush===2)ctx.rect(x,y,a-x,b-y)
  else if(brush===3)ctx.ellipse((a+x)/2,(b+y)/2,Math.abs(a-x)/2,Math.abs(b-y)/2,0,0,Math.PI*2)
  else{
    ctx.moveTo(x,y)
    if(!brush)for(const p of points)ctx.lineTo(...p)
    else ctx.lineTo(a,b)
    if(brush===1){
      const angle=Math.atan2(b-y,a-x),r=width*2+16
      for(const turn of [-.52,.52]){ctx.moveTo(a,b);ctx.lineTo(a-r*Math.cos(angle+turn),b-r*Math.sin(angle+turn))}
    }
  }
  ctx.stroke()
}
function paint(){
  ctx.fillStyle='#fff';ctx.fillRect(0,0,1440,900)
  for(const mark of marks)stroke(mark)
  if(active)stroke(active)
  $('undo').disabled=!marks.length;$('redo').disabled=!undone.length
  $('info').textContent=marks.length+t(' 个图形',' strokes')
}
function pos(e){const r=canvas.getBoundingClientRect();return [Math.round((e.clientX-r.left)*1440/r.width),Math.round((e.clientY-r.top)*900/r.height)]}
canvas.onpointerdown=e=>{canvas.setPointerCapture(e.pointerId);active={brush,color,width,points:[pos(e)]}}
canvas.onpointermove=e=>{if(!active)return;if(active.brush)active.points[1]=pos(e);else active.points.push(pos(e));paint()}
canvas.onpointerup=e=>{if(active){active.points.push(pos(e));marks.push(active);active=null;undone=[];paint()}}
canvas.onpointercancel=()=>{active=null;paint()}
$('undo').onclick=()=>{if(marks.length)undone.push(marks.pop());paint()}
$('redo').onclick=()=>{if(undone.length)marks.push(undone.pop());paint()}
$('clear').onclick=()=>{undone=marks.reverse();marks=[];paint()}
$('png').onclick=()=>downloadCanvas(canvas,'canvas.png')
$('save').onclick=()=>save('canvas.json',JSON.stringify(marks))
$('open').onclick=async()=>{
  const file=await plugin.openFile();if(!file)return
  const list=JSON.parse(file.data)
  if(!Array.isArray(list)||list.length>5000||!list.every(m=>m&&Number.isInteger(m.brush)&&modes[m.brush]&&colors.includes(m.color)&&Number.isInteger(m.width)&&m.width>0&&m.width<27&&Array.isArray(m.points)&&m.points.length&&m.points.every(p=>Array.isArray(p)&&p.length===2&&p.every(n=>Number.isFinite(n)&&Math.abs(n)<100000))))return say(t('请选择有效的画板文件','Choose a valid board'))
  marks=list;undone=[];paint()
}
paint()`,
})
