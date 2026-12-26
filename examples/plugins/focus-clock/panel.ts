// No imports. The panel runs as a regular, deferred browser script.
const text = (zh:string,en:string)=>document.documentElement.lang==="en"?en:zh
const button = document.querySelector<HTMLButtonElement>("#start")!
const titleField = document.querySelector<HTMLInputElement>("#title")!
const summary = document.getElementById("summary")!
const modes = Array.from(document.querySelectorAll<HTMLButtonElement>("[data-minutes]"))
const sessionLength = (minutes:number)=>minutes*60000
const initial = (minutes:number)=>({minutes,remaining:sessionLength(minutes),until:0})
let current={...initial(25),completed:0,title:""}
let revision=0
let blocked=true
let writes=Promise.resolve()
function fail(){
  blocked=true
  button.disabled=true
  summary.textContent=text("无法同步。请重新打开面板。","Unable to sync. Reopen this panel.")
}
function save(){
  const snapshot=JSON.stringify(current)
  writes=writes.then(async()=>{
    if(!blocked)revision=await plugin.write(revision,snapshot)
  }).catch(fail)
}
function draw(){
  if(blocked)return
  const remaining=current.until?Math.max(0,current.until-Date.now()):current.remaining
  if(current.until && remaining===0){
    if(current.minutes===25)current.completed++
    current={...current,...initial(current.minutes===25?5:25)}
    save()
    draw()
    return
  }
  const seconds=Math.ceil(remaining/1000)
  const progress=100*remaining/sessionLength(current.minutes)
  document.getElementById("time")!.textContent=String(Math.floor(seconds/60)).padStart(2,"0")+":"+String(seconds%60).padStart(2,"0")
  document.getElementById("progress")!.setAttribute("stroke-dasharray",progress+" 100")
  for(const mode of modes){
    mode.setAttribute("aria-pressed",String(Number(mode.dataset.minutes)===current.minutes))
    mode.disabled=!!current.until
  }
  button.textContent=current.until?text("暂停","Pause"):remaining<sessionLength(current.minutes)?text("继续","Resume"):text("开始","Start")
  summary.textContent=text("已完成 "+current.completed+" 次专注",current.completed+" sessions completed")
}
function change(minutes:number){
  if(blocked)return
  current={...current,...initial(minutes)}
  save()
  draw()
}
async function setup(){
  const data=await plugin.read()
  revision=data.revision
  if(data.value){
    const value=JSON.parse(data.value)
    if(![5,15,25].includes(value.minutes) || typeof value.title!=="string" ||
      ![value.remaining,value.until,value.completed].every(n=>Number.isSafeInteger(n)&&n>=0))throw Error()
    current=value
  }
  titleField.value=current.title
  if(document.documentElement.lang==="en"){
    titleField.placeholder="What will you work on?"
    titleField.setAttribute("aria-label","Focus task")
    document.querySelectorAll<HTMLElement>("[data-label]").forEach(el=>el.textContent=el.dataset.label!)
  }
  titleField.oninput=()=>{current.title=titleField.value;save()}
  for(const mode of modes)mode.onclick=()=>change(Number(mode.dataset.minutes))
  document.getElementById("reset")!.onclick=()=>change(current.minutes)
  button.onclick=()=>{
    if(current.until){
      current.remaining=Math.max(0,current.until-Date.now())
      current.until=0
    }else current.until=Date.now()+current.remaining
    save()
    draw()
  }
  blocked=button.disabled=false
  draw()
  window.setInterval(draw,250)
}
setup().catch(fail)
