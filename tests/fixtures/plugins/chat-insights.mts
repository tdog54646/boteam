import { app } from './kit.mts'

export const chatInsights=app({
  id:'chat-insights',name:['会话仪表盘','Chat dashboard'],category:'planning',features:['items.readCounts'],
  privateChat:true,events:['task.finished'],
  description:['显示本会话事项分布和最近任务的完成情况。','View item counts and recent task outcomes in one private chat.'],
  html:String.raw`<div class="bar"><strong data-en="Chat overview">会话概览</strong><span class="spacer"></span><span id="stamp" class="dim"></span>
<button id="refresh" data-en="Refresh">刷新</button></div><main><section><h3 data-en="Item status">事项分布</h3><div id="stats"></div>
<div class="track" id="track"></div></section>
<section><h3 data-en="Recent outcomes">任务记录</h3><p class="dim" data-en="Counts only. Up to 40 results received during this process.">仅保留本次进程收到的最近 40 个完成状态，不读取消息正文。</p>
<div id="events"></div></section></main>`,
  css:String.raw`main{background:var(--base);padding:24px}section{background:var(--bg);padding:22px;border:1px solid var(--line);border-radius:12px;box-shadow:var(--shadow);margin-bottom:18px}
#stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(100px,1fr));gap:15px;margin:20px 0}.stat{padding:12px;border-radius:8px;background:var(--base)}
.stat strong{display:block;font-size:2.2rem}.track{background:var(--base);height:10px;border-radius:20px;overflow:hidden;display:flex}
#events{margin-top:16px;display:flex;gap:8px;flex-wrap:wrap}#events span{border:1px solid var(--line);padding:6px 10px;border-radius:6px}
p{font-size:.93rem;margin-top:5px}`,
  script:String.raw`const names=['planned','working','waiting','needs_you','done','canceled']
const zh=['待开始','进行中','等待中','需要你','已完成','已取消'],eng=['Planned','Working','Waiting','Needs you','Done','Canceled']
const colors=['#7e94ae','#5476e1','#c39242','#c36d4d','#1eab8e','#bbb']
let busy=false
async function refresh(){
  if(busy)return
  busy=true
  try{
    const counts=await plugin.counts(),outcomes=await plugin.worker('list')
    const total=Object.values(counts).reduce((a,b)=>a+b,0)
    $('stats').replaceChildren();$('track').replaceChildren()
    names.forEach((k,i)=>{const box=el('div','','stat'),n=el('strong',counts[k]),bar=el('b')
      n.style.color=bar.style.backgroundColor=colors[i]
      bar.style.width=(total?counts[k]*100/total:0)+'%'
      box.append(el('small',t(zh[i],eng[i])),n);$('stats').append(box);$('track').append(bar)})
    $('events').replaceChildren()
    for(const entry of outcomes){
      const ok=entry.status==='completed'
      const badge=el('span',new Date(entry.time).toLocaleTimeString()+'  '+(ok?t('成功','Completed'):t('失败','Failed')))
      badge.style.color=ok?'var(--ok)':'var(--bad)';$('events').append(badge)
    }
    if(!outcomes.length)$('events').append(el('small',t('暂无任务完成记录','No outcomes yet')))
    $('stamp').textContent=new Date().toLocaleTimeString()
  }finally{busy=false}
}
$('refresh').onclick=refresh
refresh();setInterval(refresh,5000)`,
  worker:String.raw`const outcomes=[]
exports.observe=(name,data)=>{
  if(name==='task.finished'){
    outcomes.unshift({time:Date.now(),status:data.status})
    outcomes.length=Math.min(outcomes.length,40)
  }
}
exports.call=action=>action==='list'?outcomes:[]`,
})
