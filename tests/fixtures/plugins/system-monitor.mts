import { app } from './kit.mts'

export const systemMonitor=app({
  id:'system-monitor',name:['系统监视器','System monitor'],category:'productivity',features:[],
  description:['实时查看每个 CPU 核心负载、内存占用和运行时间。','Watch CPU cores, memory usage and uptime from your device.'],
  html:String.raw`<div class="bar"><i id="dot"></i><strong id="status" data-en="Connecting…">正在连接…</strong>
<span class="spacer"></span><span class="dim" id="stamp"></span><button id="toggle" data-en="Pause">暂停</button></div>
<main><div class="metrics">
<section><h3>CPU</h3><strong id="cpu">—</strong><canvas id="cpuChart" width="940" height="245"></canvas><small id="kind"></small></section>
<section><h3 data-en="Memory">物理内存</h3><strong id="memory">—</strong><canvas id="memoryChart" width="940" height="245"></canvas><small id="capacity"></small></section>
</div><section class="cores"><h3 data-en="Logical CPU cores">逻辑核心</h3><div id="cores"></div></section></main>
<footer><span id="system"></span><span class="spacer"></span><span id="uptime"></span></footer>`,
  css:String.raw`#dot{width:8px;height:8px;border-radius:50%;background:#28af87}.bar strong{font-weight:500}
main{background:var(--base);padding:24px}.metrics{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:18px}
section{background:var(--bg);padding:22px;border:1px solid var(--line);border-radius:14px;box-shadow:var(--shadow)}.metrics strong{display:block;font-size:2.5rem;letter-spacing:-.045em}
canvas{display:block;width:100%;height:115px;margin:10px 0 18px}h3{font-size:.93rem;color:var(--dim);font-weight:520}
.cores{margin-top:18px}#cores{display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:22px 18px;margin-top:20px}
#cores label{font-size:.88rem;font-variant-numeric:tabular-nums}#cores label span{float:right;color:var(--dim)}#cores b{display:block;background:var(--line);border-radius:6px;height:7px;margin:7px 0 3px;overflow:hidden}
#cores i{height:100%;display:block;background:#2eb18d;transition:width .45s;border-radius:6px}`,
  script:String.raw`const usage=[],ram=[]
let paused=false,busy=false,last=null
function plot(id,list,color){
  const canvas=$(id),ctx=canvas.getContext('2d'),w=canvas.width,h=canvas.height
  ctx.clearRect(0,0,w,h)
  ctx.strokeStyle=getComputedStyle(document.documentElement).getPropertyValue('--line')
  for(let n=0;n<=4;n++){ctx.beginPath();ctx.moveTo(0,h*n/4);ctx.lineTo(w,h*n/4);ctx.stroke()}
  if(!list.length)return
  canvas.dataset.samples=String(list.length)
  canvas.title=t('最近采样次数 ','Samples ')+list.length
  const dx=(w-14)/Math.max(1,list.length-1),start=7
  ctx.strokeStyle=color;ctx.lineWidth=4;ctx.lineJoin='round';ctx.beginPath()
  for(let i=0;i<list.length;i++)ctx.lineTo(start+i*dx,h-3-list[i]*(h-6))
  ctx.stroke()
  const fill=ctx.createLinearGradient(0,0,0,h)
  fill.addColorStop(0,color+'65');fill.addColorStop(1,color+'05')
  const x=start+(list.length-1)*dx
  ctx.lineTo(x,h);ctx.lineTo(start,h);ctx.closePath();ctx.fillStyle=fill;ctx.fill()
  ctx.beginPath();ctx.arc(x,h-3-list.at(-1)*(h-6),6,0,Math.PI*2);ctx.fillStyle=color;ctx.fill()
}
const percent=v=>(v*100).toFixed(1)+'%'
async function refresh(){
  if(paused||busy)return
  busy=true
  try{
    const data=await plugin.worker('sample')
    if(paused)return
    if(!data.cores.length)throw Error(t('无法读取 CPU 计数器','CPU counters unavailable'))
    const previous=last;last=data.cores
    if(!previous || previous.length!==last.length)return
    const cores=last.map((current,i)=>{
      const elapsed=current.total-previous[i].total
      return elapsed?Math.max(0,Math.min(1,1-(current.idle-previous[i].idle)/elapsed)):0
    })
    const cpu=cores.reduce((s,n)=>s+n,0)/cores.length
    const used=(data.total-data.free)/data.total
    usage.push(cpu);ram.push(used)
    if(usage.length>60){usage.shift();ram.shift()}
    $('cpu').textContent=percent(cpu);$('memory').textContent=percent(used)
    $('capacity').textContent=((data.total-data.free)/1073741824).toFixed(2)+' / '+(data.total/1073741824).toFixed(1)+' GiB · '+t('总量减可用量','Total minus free')
    $('kind').textContent=data.model+' · '+data.cores.length+t(' 核',' cores')
    plot('cpuChart',usage,'#2eb18d');plot('memoryChart',ram,'#6686e9')
    $('cores').replaceChildren()
    cores.forEach((n,i)=>{const label=el('label','CPU '+(i+1)),bar=el('b'),fill=el('i')
      fill.style.width=percent(n);bar.append(fill);label.append(el('span',percent(n)),bar);$('cores').append(label)})
    $('status').textContent=t('实时采样 · 1 秒','Live · 1 s')
    $('system').textContent=data.platform+' · '+data.arch
    $('uptime').textContent=t('已运行 ','Uptime ')+Math.floor(data.uptime/3600)+'h '+Math.floor(data.uptime/60%60)+'m'
    $('stamp').textContent=new Date().toLocaleTimeString()
  }catch(e){paused=true;$('status').textContent=t('采样失败，点击继续重试','Sampling failed. Resume to retry.');$('toggle').textContent=t('继续','Resume');fail(e)}
  finally{busy=false}
}
$('toggle').onclick=()=>{paused=!paused;$('toggle').textContent=paused?t('继续','Resume'):t('暂停','Pause');$('dot').style.backgroundColor=paused?'#999':'#28af87';if(!paused){last=null;refresh()}else $('status').textContent=t('已暂停','Paused')}
refresh();setInterval(refresh,1000)`,
  worker:String.raw`const os=process.getBuiltinModule('node:os')
exports.call=action=>{
  if(action!=='sample')throw Error('Unsupported')
  const next=os.cpus()
  const cores=next.map(({times})=>({total:Object.values(times).reduce((s,n)=>s+n,0),idle:times.idle}))
  return {cores,model:next[0]?.model,total:os.totalmem(),free:os.freemem(),uptime:os.uptime(),platform:os.type(),arch:os.arch()}
}`,
})
