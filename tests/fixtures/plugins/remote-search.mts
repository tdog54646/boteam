import { app } from './kit.mts'

export const remoteSearch=app({
  id:'remote-search',name:['远程文档检索','Remote document search'],category:'integration',features:['storage.local'],
  privateChat:true,tool:{name:'search',backend:'https',description:'Search a user-selected HTTPS MCP document service for one turn.'},
  description:['检查专属 MCP 服务，维护查询列表，逐次批准工具请求。','Inspect a dedicated MCP connection and organize queries for approved tool calls.'],
  html:String.raw`<main class="pad"><section><div class="row"><h2 data-en="Document search · MCP">文档检索 · MCP</h2>
<button id="check" data-en="Refresh">刷新状态</button></div><p id="status"></p>
<p class="dim" data-en="Configure the HTTPS service in plugin permissions. Choose the tool for a single turn in chat. Read the actual query before approving a network request.">在插件权限中登记 HTTPS 服务。聊天中选择「仅本轮使用」，向外部发送前请核对每次请求的查询内容。</p></section>
<section><h2 data-en="Saved searches">常用查询</h2>
<form><input id="query" maxlength="320" required placeholder="输入检索条件" data-placeholder="Search terms"><button data-en="+ Save">＋ 收藏</button>
<button class="primary" id="search" type="button" data-en="Review & search" disabled>确认并检索</button></form>
<div id="hits" role="status"></div><div id="list"></div></section></main>`,
  css:String.raw`main{background:var(--base)}section{padding:24px;background:var(--bg);margin:0 auto 20px;border:1px solid var(--line);border-radius:12px;max-width:800px}p{margin-top:12px}
#hits{white-space:pre-wrap;overflow-wrap:anywhere}#list .query{border:0;box-shadow:none;white-space:normal;overflow-wrap:anywhere;text-align:left;color:var(--key)}
form,.row,#list div{display:flex;align-items:center;gap:10px;justify-content:space-between}form{margin-block:16px}input{flex:1}#list div{border-top:1px solid var(--line);padding:12px 0}#list span{overflow-wrap:anywhere}`,
  script:String.raw`let list=[],version=0
function draw(){
  $('list').replaceChildren()
  list.forEach((value,i)=>{
    const row=el('div'),remove=el('button',t('移除','Remove'))
    remove.onclick=()=>commit(list.filter((_,n)=>n!==i))
    const choose=el('button',value,'query');choose.onclick=()=>{$('query').value=value;$('query').focus()}
    row.append(choose,remove);$('list').append(row)
  })
}
async function commit(next){version=await plugin.write(version,JSON.stringify(next));list=next;draw()}
plugin.read().then(data=>{version=data.revision;list=JSON.parse(data.value||'[]');draw()})
document.querySelector('form').onsubmit=async e=>{e.preventDefault();const value=$('query').value.trim()
  if(value){await commit([value,...list.filter(v=>v!==value)].slice(0,32));$('query').value=''}}
$('search').onclick=async()=>{
  const q=$('query').value.trim()
  if(!q)return $('query').focus()
  $('search').disabled=true;$('hits').textContent=t('正在等待确认…','Awaiting confirmation…')
  try{
    const texts=await plugin.search(q)
    $('hits').textContent=texts?(texts.join('\n\n')||t('没有结果','No results')):t('已取消','Canceled')
  }catch{$('hits').textContent=t('检索失败，请检查网络或重新关联。','Search failed. Check your connection or link the service again.')}
  finally{$('search').disabled=false}
}
$('check').onclick=async()=>{
  const info=await plugin.info()
  $('search').disabled=!info.toolReady
  $('status').textContent=info.toolReady?t('已登记 · search','Registered · search'):t('未关联 · 请打开权限与 Bot','Not linked · open Access & Bots')
}
$('check').click()`,
})
