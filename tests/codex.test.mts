import { Workspace } from '../desktop/workspace.mts'
import { partial } from './fixtures/partial.mts'
import type { CodexMethod, CodexParams } from '../desktop/adapters/codex-types.mts'
import type { AgentEvent, Assignment, ToolActivity } from '../desktop/adapters/types.mts'
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import { syncBuiltinESMExports } from 'node:module'
import { getEventListeners } from 'node:events'
import path from 'node:path'
import * as codex from '../desktop/adapters/codex.mts'
import { detect, login, options, prepare, run } from '../desktop/adapters/codex.mts'
import { locate } from '../desktop/native.mts'
import { CodexRpc, nativeError } from '../desktop/adapters/codex-rpc.mts'

test('system Codex switches from the signed bundle to the newly installed CLI while managed discovery keeps the bundle', async (t) => {
  const desktop = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex'
  if (process.platform !== 'darwin' || !(await fs.stat(desktop).catch(() => null))?.isFile()) {
    return t.skip('Requires the installed macOS desktop client')
  }
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'boteam-cli-path-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const standalone = path.join(dir, 'codex')
  const previous = process.env.PATH
  process.env.PATH = dir + path.delimiter + previous
  const access = fs.access
  try {
    // Hide other standalone installations on this test host without modifying them.
    fs.access = async (file,...args) => {
      if (file === desktop || file === standalone) return access(file,...args)
      throw Object.assign(new Error('not installed'),{code:'ENOENT'})
    }
    syncBuiltinESMExports()
    assert.equal((await locate('codex',dir,{systemDefault:true})).bin,desktop)
    await fs.writeFile(standalone,'#!/bin/sh\nexit 0\n',{mode:0o700})
    assert.equal((await locate('codex',dir,{systemDefault:true})).bin,standalone)
    const result = await locate('codex', dir)
    assert.equal(result.bin, desktop)
    assert.equal(result.source, dir)
    assert.equal(result.appInstalled, true)
  } finally {
    fs.access = access
    syncBuiltinESMExports()
    process.env.PATH = previous
  }
})

// Speaks the native JSON-lines protocol and rejects credentials or API overrides on disk/env.
const program = `#!/usr/bin/env node
const fs = require('node:fs'), readline = require('node:readline');
const out = (o) => process.stdout.write(JSON.stringify(o)+'\\n');
const notify = (method,params) => out({method,params});
let account, threadId, delegationServer, turnId = 'turn-1';
async function delegate(meta) {
 const params = scenario.worker ? {name:scenario.worker,arguments:{value:'worker-bridge'}} : scenario.plugin ? {name:'plugin_search',arguments:{query:'orchard'}} : scenario.items ? {name:'bot_item',arguments:{action:'list'}}
   : {name:'delegate_to_member',arguments:{botId:'worker',task:'inspect fixtures',mode:'task'}};
 const response=await fetch(delegationServer.url,{method:'POST',headers:{'Content-Type':'application/json',...delegationServer.http_headers},
   body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{...params,_meta:meta}})});
 return (await response.json()).result;
}
const optFile = require('node:path').join(__dirname, 'scenario.json');
const scenario = fs.existsSync(optFile) ? JSON.parse(fs.readFileSync(optFile, 'utf8')) : {};
if(process.argv.includes('--help')){console.log('Usage of codex --no-daemon');process.exit(0)}
if(process.argv.includes('generate-json-schema')) {
 const names=scenario.schemaMethods || ['model/list','mcpServerStatus/list','thread/compact/start','thread/start','account/rateLimits/read','skills/list','collaborationMode/list','thread/goal/set','review/start','thread/read','thread/fork'];
 const dir=process.argv[process.argv.indexOf('--out')+1];
 fs.writeFileSync(require('node:path').join(dir,'ClientRequest.json'),JSON.stringify({oneOf:names.map(name=>({properties:{method:{enum:[name]}}}))}));
 process.exit(0);
}
if(scenario.system) {
 if(scenario.writerAt && process.env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE) process.exit(8);
 if(process.argv.some(a=>a.startsWith('forced_login_method=')||a.startsWith('model_provider=')||a.startsWith('cli_auth_credentials_store=')) || process.env.OPENAI_API_KEY!=='fixture-only') process.exit(8);
} else if(process.env.OPENAI_API_KEY || process.env.OPENAI_BASE_URL || process.env.CODEX_ACCESS_TOKEN) process.exit(1);
readline.createInterface({input:process.stdin}).on('line', async line => {
 const {method,id,params:p,result:r} = JSON.parse(line);
 const reply = result => out({id,result});
 if (method === 'initialize') return reply({});
 if (method === 'initialized') return;
 if (method === 'config/read') return reply({config:{...scenario.nativePolicy,model_provider:scenario.system && !scenario.firstParty?'custom':'openai',cli_auth_credentials_store:process.argv.includes('cli_auth_credentials_store="file"')?'file':'ephemeral',forced_login_method:'chatgpt',chatgpt_base_url:'https://chatgpt.com/backend-api/',openai_base_url:scenario.external ? 'https://example.test' : 'https://chatgpt.com/backend-api/codex'}});
 if (method === 'account/login/start') {
   if(p.type==='chatgpt') {
     reply({type:p.type,loginId:'login',authUrl:scenario.externalLogin ? 'https://example.test/oauth' : 'https://auth.openai.com/oauth/authorize'});
     notify('account/login/completed',{loginId:'login',success:true});return;
   }
   fs.writeFileSync(__dirname+'/bootstrap-seen','yes');
   if(p.type!=='chatgptAuthTokens' || p.refreshToken || fs.existsSync(process.env.CODEX_HOME+'/auth.json')) process.exit(2);
   const claims=JSON.parse(Buffer.from(p.accessToken.split('.')[1],'base64url'));
   account={type:'chatgpt',email:claims['https://api.openai.com/profile'].email,planType:p.chatgptPlanType};return reply({type:p.type});
 }
 if(method==='model/list') return reply(p.cursor
   ? {data:[{model:'second',displayName:'Second',supportedReasoningEfforts:[{reasoningEffort:'high'}],defaultReasoningEffort:'high'}]}
   : {data:[{model:'fixture',isDefault:true,displayName:'Fixture',supportedReasoningEfforts:[{reasoningEffort:'low'}],defaultReasoningEffort:'low'}],nextCursor:'page2'});
 if(method==='account/rateLimits/read') return scenario.noQuota ? out({id,error:{code:-1,message:'rate endpoint unavailable'}}) : reply({accountId:scenario.workspace,rateLimitResetCredits:scenario.resetCredits,rateLimits:{planType:scenario.quotaPlan,primary:{usedPercent:scenario.usedPercent??15,windowDurationMins:300,resetsAt:1893456000}}});
 if(method==='account/rateLimitResetCredit/consume') {
   fs.appendFileSync(__dirname+'/redeemed',JSON.stringify(p)+'\\n');
   if(scenario.resetError) return out({id,error:{code:-1,message:'do not expose backend internals'}});
   return reply({outcome:scenario.outcome||'reset'});
 }
 if(method==='account/read') return reply({account:account||scenario.nativeAccount,requiresOpenaiAuth:!scenario.system||!!scenario.signedOut});
 if(scenario.audit) fs.appendFileSync(__dirname+'/audit',JSON.stringify({method,p})+'\\n');
 const goalFile = require('node:path').join(process.env.CODEX_HOME,'fixture-goal.json');
 const goal = () => fs.existsSync(goalFile) ? JSON.parse(fs.readFileSync(goalFile)) : null;
 if(scenario.archived && p?.threadId === scenario.archived.id) {
   const options = scenario.archived;
   const archive = require('node:path').join(process.env.CODEX_HOME,'archived_sessions','rollout-fixture-'+p.threadId+'.jsonl');
   if (fs.existsSync(archive)) {
     if (method === 'thread/goal/get' && !scenario.legacyGoal)
       return out({id,error:{code:-32600,message:'thread not found: '+p.threadId}});
     if (method === 'thread/resume')
       return out({id,error:{code:-32600,message:'session '+p.threadId+' is archived. Run codex unarchive to unarchive it first.'}});
     const thread = {id:p.threadId,cwd:options.cwd,ephemeral:false,path:archive};
     if (method === 'thread/read') return reply({thread});
     if (method === 'thread/unarchive') {
       fs.unlinkSync(archive);
       return reply({thread});
     }
   }
 }
 if(method==='thread/goal/get') {
   if(scenario.legacyGoal) return out({id,error:{code:-32600,message:'Invalid request: unknown variant '+String.fromCharCode(96)+'thread/goal/get'+String.fromCharCode(96)+', expected one of ...'}});
   return reply({goal:goal()});
 }
 if(method==='thread/goal/clear') { fs.rmSync(goalFile,{force:true}); return reply({cleared:true}); }
 if(method==='thread/goal/set'){
   const next={...(goal()||{threadId:p.threadId,objective:p.objective,tokensUsed:0,timeUsedSeconds:0,tokenBudget:null}),status:p.status||'active',...(p.objective&&{objective:p.objective})};
   fs.writeFileSync(goalFile,JSON.stringify(next));reply({goal:next});
   notify('thread/goal/updated',{threadId:p.threadId,goal:next});
   if(threadId && next.status==='active') {
     notify('turn/started',{threadId,turn:{id:'goal-1'}});
     const usage=(id,total)=>notify('thread/tokenUsage/updated',{threadId,turnId:id,tokenUsage:{
       last:{inputTokens:20,outputTokens:5,totalTokens:25},total:{inputTokens:total,outputTokens:total/4,totalTokens:total*1.25}}});
     usage('goal-1',100); usage('goal-1',100);
     notify('item/agentMessage/delta',{threadId,turnId:'goal-1',itemId:'x',delta:'first'});
     if(!scenario.holdGoal) {
       notify('turn/completed',{threadId,turn:{id:'goal-1',status:'completed'}});
       const completeSecond=()=>{
         notify('turn/started',{threadId,turn:{id:'goal-2'}});
         usage('goal-2',120);
         notify('item/agentMessage/delta',{threadId,turnId:'goal-2',itemId:'x',delta:'second'});
         const complete={...next,status:'complete',tokensUsed:70};fs.writeFileSync(goalFile,JSON.stringify(complete));
         notify('thread/goal/updated',{threadId,turnId:'goal-2',goal:complete});
         notify('turn/completed',{threadId,turn:{id:'goal-2',status:'completed'}});
       };if(scenario.staleGoal) completeSecond(); else setTimeout(completeSecond,30)
     }
   }
   return;
 }
 if(method==='configRequirements/read') return reply({requirements:null});
 if(method==='experimentalFeature/list')return reply({data:['apps','plugins','goals','guardian_approval'].map(name=>({name,enabled:!scenario.disabled}))});
 if(method==='collaborationMode/list') return reply({data:scenario.disabled?[]:[{mode:'plan'},{mode:'default'}]});
 if(method==='skills/list')return reply({data:[{cwd:p.cwds[0],skills:[{name:'sketch',enabled:true,path:'/fixtures/SKILL.md'},{name:'disabled',enabled:false,path:'/disabled'}]}]});
 if(method==='plugin/installed')return reply({marketplaces:[{plugins:[{id:'drawing@native',name:'drawing',enabled:true,installed:true},{id:'missing',name:'missing',enabled:true,installed:false}]}]});
 if(method==='app/installed')return reply({apps:[{id:'app1',runtimeName:'Notes',enabled:true,callable:true},{id:'unusable',enabled:true,callable:false}]});
 if(method==='thread/settings/update') return reply({});
 if (scenario.writerAt && scenario.writerAt === method)
   return out({id,error:{code:-32600,message:'thread '+p.threadId+' already has an active writer'}});
 if (method==='thread/fork' && scenario.writerAt) {
   if (scenario.noFork) return out({id,error:{code:-32601,message:'Unknown method'}});
   if (!p.deferGoalContinuation || !p.excludeTurns) throw new Error('unexpected side effects');
   threadId='writable-child';
   return reply({thread:{id:threadId,cwd:p.cwd,forkedFromId:p.threadId},model:p.model,
     reasoningEffort:p.config?.model_reasoning_effort,modelProvider:p.modelProvider,
     approvalPolicy:p.approvalPolicy,approvalsReviewer:p.approvalsReviewer,sandbox:{type:'workspaceWrite',networkAccess:false}});
 }
 if(method==='thread/start'||method==='thread/resume'){
   delegationServer=p.config?.['mcp_servers.boteam'];
   if(scenario.oldMcpConfig && delegationServer)
     return out({id,error:{code:-32602,message:'Unknown setting mcp_servers.boteam'}});
   if(scenario.delegate && !delegationServer) return out({id,error:{code:-32602,message:'missing delegation server'}});
   if(scenario.delegate && (delegationServer.tools?.delegate_to_member?.approval_mode!=='approve' ||
       delegationServer.default_tools_approval_mode || Object.keys(delegationServer.tools).length!==1))
      return out({id,error:{code:-32602,message:'delegation tool needs an exact scoped approval'}});
   if(scenario.composer && (p.approvalPolicy!=='never'||p.sandbox!=='read-only')) process.exit(4);
   if(p.modelProvider!==(scenario.system&&!scenario.firstParty?'custom':'openai')||!p.approvalPolicy||!['workspace-write','read-only'].includes(p.sandbox))process.exit(3);
   fs.appendFileSync(__dirname+'/requests',JSON.stringify({method,model:p.model,effort:p.config?.model_reasoning_effort})+'\\n');
   threadId=p.threadId||require('node:crypto').randomUUID();
   if(scenario.staleGoal && method==='thread/resume' && goal()) notify('thread/goal/updated',{threadId,goal:goal()});
   return reply({thread:{id:threadId},approvalsReviewer:scenario.wrongReviewer?'user':p.approvalsReviewer,collaborationMode:scenario.priorPlan?{mode:'plan'}:null,model:scenario.wrongModel?'different':p.model,reasoningEffort:p.config?.model_reasoning_effort,modelProvider:p.modelProvider,approvalPolicy:p.approvalPolicy,sandbox:{type:p.sandbox==='read-only'?'readOnly':'workspaceWrite',networkAccess:false}});
 }
 if(method==='thread/read' && scenario.metadataTitle) return reply({thread:{id:p.threadId,name:scenario.metadataTitle}});
 if(scenario.subagents && (method==='thread/read'||method==='thread/turns/list')) {
   if(!['worker-replay','worker-foreign','worker-live'].includes(p.threadId)) {
     return out({id,error:{code:-32600,message:'no rollout found'}});
   }
   const childId=p.threadId, parentThreadId=childId==='worker-foreign'?'unrelated-parent':threadId;
   const turns=childId==='worker-live'?[]:[{id:'child-turn',itemsView:'full',status:scenario.modernSubagentActivity?'inProgress':'completed',items:[
     {type:'userMessage',id:'request',content:[{type:'text',text:'Read two files'},{type:'localImage',path:'/private-image'}]},
     {type:'reasoning',id:'reasoning',summary:['PRIVATE THOUGHT'],content:['PRIVATE THOUGHT']},
     {type:'agentMessage',id:'response',text:childId==='worker-foreign'?'FOREIGN REPLAY':'Read both files.',phase:'final_answer'},
   ]}];
   if(method==='thread/turns/list') {
     if(childId==='worker-foreign'||p.itemsView!=='full'||!Number.isInteger(p.limit)||p.limit>50) process.exit(8);
     if(scenario.legacySubagents) return out({id,error:{code:-32601,message:'Unknown method'}});
     return reply({data:turns,nextCursor:null,backwardsCursor:null});
   }
   if(p.includeTurns && !scenario.legacySubagents) return out({id,error:{code:-32602,message:'Use paginated history'}});
   return reply({thread:{id:childId,parentThreadId,source:{subAgent:{thread_spawn:{parent_thread_id:parentThreadId}}},agentNickname:'Inspector',turns:p.includeTurns?turns:[]}});
 }
 if(method==='thread/turns/list' && scenario.terminalTurn) return reply({data:[scenario.terminalTurn]});
 if(method==='thread/read' || method==='thread/fork'){
   const path=require('node:path');
   const dir=path.join(process.env.CODEX_HOME,'sessions','2026','11','20');
   const rollout=(id)=>path.join(dir,'rollout-2026-11-20T00-00-00-'+id+'.jsonl');
   const read=(id)=>{
     const v=JSON.parse(fs.readFileSync(rollout(id),'utf8'));
     return {id,source:v.parent?'vscode':'cli',modelProvider:'openai',cwd:v.cwd,ephemeral:false,forkedFromId:v.parent||null,path:scenario.wrongForkPath?__filename:rollout(id)};
   };
   try {
     if(method==='thread/read')return reply({thread:read(p.threadId)});
     if(p.sandbox!=='read-only'||p.approvalPolicy!=='never'||!p.deferGoalContinuation||p.path!==rollout(p.threadId))throw Error();
     const parent=read(p.threadId);
     const child=require('node:crypto').randomUUID();
     fs.writeFileSync(rollout(child),JSON.stringify({parent:p.threadId,cwd:p.cwd}));
     return reply({thread:{...read(child),forkedFromId:scenario.wrongForkParent?'other':parent.id},model:p.model,modelProvider:p.modelProvider,reasoningEffort:p.config?.model_reasoning_effort,approvalPolicy:'never',sandbox:{type:'readOnly'}});
   }catch{return out({id,error:{code:-32600,message:'no rollout found'}})}
 }
 if(method==='mcpServerStatus/list' && scenario.toolDiscoveryDelay)await new Promise(resolve=>setTimeout(resolve,scenario.toolDiscoveryDelay));
 if(method==='mcpServerStatus/list' && (scenario.items || scenario.worker)){
   const names = delegationServer?.enabled_tools || [];
   return reply({data:[{name:'boteam',runtimeStatus:scenario.workerStatus,tools:Object.fromEntries(names.map(name=>[name,{name}]))}]});
 }
 if(method==='mcpServerStatus/list' && scenario.delegate)
   return reply({data:scenario.missingDelegate ? [] : [{name:'boteam',tools:{delegate_to_member:{name:'delegate_to_member'}}}]});
 if(method==='mcpServerStatus/list' && scenario.oldMcp)
   return out({id,error:{ code:-32601,message:'Unknown method' }});
 if(method==='mcpServerStatus/list' && scenario.badMcpAuth)
   return out({id,error:{ code:401,message:'Authentication expired' }});
 if(method==='mcpServerStatus/list')return reply({data:[{name:'notes',tools:{search:{description:'secret data'}},toolsError:null,runtimeStatus:'connected',httpOrigin:'sensitive url',authStatus:'oAuth'}],nextCursor:null});
 if(method==='thread/compact/start') {
   reply({});
   if(scenario.waitCompact)return;
   const c='compact-turn';
   notify('turn/started',{threadId,turn:{id:c}});
   notify('turn/completed',{threadId:'foreign',turn:{id:c,status:'completed'}});
   notify('item/completed',{threadId,turnId:'unrelated',item:{type:'contextCompaction'}});
   notify('turn/completed',{threadId,turn:{id:'unrelated',status:'failed'}});
   if(!scenario.skipCompact)notify('item/completed',{threadId,turnId:c,item:{type:'contextCompaction'}});
   notify('model/rerouted',{threadId,turnId:c,toModel:'compact-model'});
   notify('thread/tokenUsage/updated',{threadId,turnId:c,tokenUsage:{last:{totalTokens:24},modelContextWindow:200}});
   notify('turn/completed',{threadId,turn:{id:c,status:'completed'}});
   return;
 }
 if(method==='review/start') {
   const id='review-turn', item={type:'exitedReviewMode',id:'review-output',review:'Native review findings'};
   reply({turn:{id},reviewThreadId:scenario.foreignReview?'other':threadId});
   notify('item/completed',{threadId:'other',turnId:id,item:{...item,review:'WRONG'}});
   if(scenario.reviewProgress) {
     const progress={type:'agentMessage',id:'progress',phase:'commentary',text:'Review progress'};
     notify('item/agentMessage/delta',{threadId,turnId:id,itemId:progress.id,delta:'Review'});
     notify('item/completed',{threadId,turnId:id,item:progress});
     notify('item/completed',{threadId,turnId:id,item:{type:'plan',id:'plan',text:'Review plan'}});
   }
   if(!scenario.missingReview)notify('item/completed',{threadId,turnId:id,item});
   notify('turn/completed',{threadId,turn:{id,status:'completed',items:scenario.missingReview?[]:[item]}});
   return;
 }
 if(method==='turn/steer') {
   reply({turnId:scenario.wrongTurn?'foreign':turnId});
   notify('turn/completed',{threadId,turn:{id:turnId,status:'completed',items:[]}});
   return;
 }
 if(method==='turn/start') {
   fs.appendFileSync(__dirname+'/requests',JSON.stringify({method,model:p.model,effort:p.effort})+'\\n');
   if(scenario.refresh) {
     out({id:'external-refresh',method:'account/chatgptAuthTokens/refresh',params:{}});return reply({turn:{id:turnId}});
   }
   reply({turn:{id:turnId}});
   if(scenario.steer)return;
   if(scenario.delegate || scenario.items || scenario.worker){
     const invalid = await delegate({threadId:'another-thread',turnId});
     const stale = await delegate({threadId,'x-codex-turn-metadata':{turn_id:'previous-turn'}});
     const missing = await delegate({threadId});
     const accepted = await delegate({threadId,'x-codex-turn-metadata':{turn_id:turnId}});
     if(!invalid?.isError || !stale?.isError || !missing?.isError || accepted?.isError || !accepted?.content?.[0]?.text.includes(scenario.items?'listed':'queued')) {
       notify('turn/completed',{threadId,turn:{id:turnId,status:'failed',items:[]}});return;
     }
     notify('turn/completed',{threadId,turn:{id:turnId,status:'completed',items:[]}});return;
   }
   if(scenario.eventTitle){
     notify('thread/name/updated',{threadId:'other',threadName:'foreign'});
     notify('thread/name/updated',{threadId,threadName:scenario.eventTitle});
   }
   if(scenario.providerReply) {
     fs.writeFileSync(__dirname+'/input',JSON.stringify({input:p.input,home:process.env.CODEX_HOME}));
     notify('item/completed',{threadId,turnId,item:{type:'agentMessage',id:'a',text:scenario.providerReply}});
     notify('turn/completed',{threadId,turn:{id:turnId,status:'completed',items:[]}});return;
   }
   if(scenario.turnError) {
     if(scenario.limitFrame) notify('account/rateLimits/updated',{rateLimits:scenario.limitFrame});
     if(scenario.retryQuota) notify('error',{threadId,turnId,willRetry:true,error:{codexErrorInfo:'usageLimitExceeded',message:'try later'}});
     if(scenario.retryQuota) notify('error',{threadId,turnId,willRetry:false,error:{codexErrorInfo:'other',message:'try later'}});
     notify('turn/completed',{threadId,turn:{id:turnId,status:'failed',error:scenario.turnError,items:[]}});
     return;
   }
   if(scenario.subagents) {
     if(scenario.followupSubagent) {
       notify('item/completed',{threadId,turnId,item:{type:'collabAgentToolCall',id:'followup',tool:'followupTask',status:'completed',senderThreadId:threadId,receiverThreadIds:['worker-replay','worker-foreign'],prompt:'Read another file',model:null,reasoningEffort:null,agentsStates:{}}});
       notify('turn/started',{threadId:'worker-replay',turn:{id:'child-followup',status:'inProgress',items:[]}});
       notify('item/agentMessage/delta',{threadId:'worker-foreign',turnId:'child-followup',itemId:'answer',delta:'FOREIGN FOLLOWUP'});
       notify('item/completed',{threadId:'worker-replay',turnId:'child-followup',item:{type:'agentMessage',id:'answer',text:'Read the next file.'}});
       notify('turn/completed',{threadId:'worker-replay',turn:{id:'child-followup',status:'completed',items:[]}});
       notify('turn/completed',{threadId,turn:{id:turnId,status:'completed',items:[]}});
       return;
     }
     if(scenario.modernSubagentActivity) {
       const started={type:'subAgentActivity',id:'spawn',kind:'started',agentThreadId:'worker-replay',agentPath:'Scout',model:'gpt-6',reasoningEffort:'high'};
       const completed={...started,id:'finish',kind:'completed',model:null,reasoningEffort:null};
       notify('item/completed',{threadId,turnId,item:started});
       notify('turn/completed',{threadId,turn:{id:turnId,status:'completed',items:[started,completed]}});
       return;
     }
     const ids=['worker-live','worker-replay','worker-foreign'];
     const collab=(tool,status,agentsStates) => notify('item/completed',{threadId,turnId,item:{type:'collabAgentToolCall',id:tool,tool,status,...(!scenario.legacySubagents&&{senderThreadId:threadId}),receiverThreadIds:ids,prompt:null,model:'fixture-child',reasoningEffort:'high',agentsStates}});
     collab('spawnAgent','completed',Object.fromEntries(ids.map(id=>[id,{status:'running',message:null}])));
     notify('item/completed',{threadId,turnId,item:{type:'collabAgentToolCall',tool:'spawnAgent',senderThreadId:'foreign-parent',receiverThreadIds:['foreign-sender']}});
     notify('thread/started',{thread:{id:'worker-live',parentThreadId:threadId,agentNickname:'Scout'}});
     const child=(method,fields,id='worker-live')=>notify(method,{threadId:id,turnId:'child-turn',...fields});
     child('item/completed',{item:{type:'agentMessage',id:'unrelated',text:'FOREIGN LIVE'}},'unrelated');
     child('item/completed',{item:{type:'userMessage',id:'request',content:[{type:'text',text:'Check build'}]}});
     child('item/started',{item:{type:'commandExecution',id:'exec',command:'PRIVATE COMMAND',cwd:'/private-path'}});
     child('item/agentMessage/delta',{itemId:'response',delta:'Build '});
     child('item/agentMessage/delta',{itemId:'response',delta:'ok'});
     child('item/completed',{item:{type:'agentMessage',id:'response',text:'Build ok; api_key=secret-example'}});
     child('item/completed',{item:{type:'reasoning',id:'thought',summary:['PRIVATE THOUGHT']}});
     notify('turn/completed',{threadId:'worker-live',turn:{id:'child-turn',status:'completed',items:[]}});
     collab('wait','completed',Object.fromEntries(ids.map(id=>[id,{
       status:scenario.missingChildTerminal&&id==='worker-replay'?'running':'completed',message:'RAW STATUS CONTENT'
     }])));
     notify('item/agentMessage/delta',{threadId,turnId,itemId:'main-response',delta:'Main reply'});
     notify('turn/completed',{threadId,turn:{id:turnId,status:'completed',items:[]}});
     return;
   }
   if(scenario.questions) {
     const questions=[{id:'color',header:'Color',question:'Which color?',isOther:true,isSecret:false,options:[{label:'Blue',description:'Use blue'}]}];
     out({method:'item/tool/requestUserInput',id:'ask-foreign',params:{threadId:'foreign',turnId,questions}});
     out({method:'item/tool/requestUserInput',id:'ask-1',params:{threadId,turnId,questions}});
     return;
   }
   if(scenario.composer) {
     fs.writeFileSync(__dirname+'/input',JSON.stringify(p.input));
     const usage = (tokens) => ({last:{totalTokens:tokens},total:{totalTokens:10000},modelContextWindow:64000});
     notify('thread/tokenUsage/updated',{threadId,turnId,tokenUsage:usage(300)});
     notify('model/rerouted',{threadId,turnId,fromModel:p.model,toModel:'fixture-routing-target'});
     notify('model/rerouted',{threadId,turnId:'other',toModel:'wrong-turn'});
     notify('model/rerouted',{threadId:'other',turnId,toModel:'wrong-thread'});
     notify('thread/tokenUsage/updated',{threadId,turnId,tokenUsage:usage(325)});
     notify('thread/tokenUsage/updated',{threadId:'other',turnId,tokenUsage:usage(500)});
     notify('account/rateLimits/updated',{rateLimits:{limitId:'codex',secondary:{usedPercent:40,windowDurationMins:10080}}});
   }
   if(p.collaborationMode?.mode==='plan')notify('item/completed',{threadId,turnId,item:{type:'plan',id:'plan1',text:'### Proposed plan'}});
   if(scenario.changes) notify('item/completed',{threadId,turnId,item:{type:'fileChange',id:'edit',changes:scenario.changes}});
   notify('item/agentMessage/delta',{threadId,turnId,itemId:'a',delta:'A'});
   notify('item/agentMessage/delta',{threadId:'other',turnId,itemId:'x',delta:'OTHER'});
   out({id:'approve-1',method:'item/commandExecution/requestApproval',params:{threadId,turnId,itemId:'x',command:'echo fixture-sensitive-string > ./artifact.txt',cwd:'/tmp'}});
   if(scenario.exitDuringApproval) setTimeout(()=>process.exit(0),15);
   return;
 }
 if(id==='ask-1') {
   fs.writeFileSync(__dirname+'/answers',JSON.stringify(r||{}));
   notify('turn/completed',{threadId,turn:{id:turnId,status:'completed',items:[]}});return;
 }
 if(id==='approve-1' && r?.decision==='decline') {
   notify('item/completed',{threadId,turnId,item:{type:'agentMessage',id:'a',text:'AB'}});
   notify('turn/completed',{threadId,turn:{id:turnId,status:'completed',items:[]}}); return;
 }
});
`
function record({ workspace = 'ws1', sub = 'user1', offset = 3600, mode = 'chatgpt', plan = 'pro', workspaceName = '' } = {}) {
  const claim = {
    iss: 'https://auth.openai.com',
    sub,
    exp: Date.now() / 1000 + offset,
    'https://api.openai.com/auth': { chatgpt_account_id: workspace, chatgpt_plan_type: plan, workspace_name:workspaceName },
    'https://api.openai.com/profile': { email: 'member@example.test' },
  }
  const token = [
    Buffer.from(JSON.stringify({ alg: 'RS256' })).toString('base64url'),
    Buffer.from(JSON.stringify(claim)).toString('base64url'),
    'fixture',
  ].join('.')
  return {
    auth_mode: mode,
    tokens: { access_token: token, account_id: workspace, refresh_token: 'never-send' },
  }
}
async function fixture(t: TestContext) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'boteam-codex-test-'))
  t.after(() => fs.rm(base, { recursive: true, force: true }))
  const source = path.join(base, 'native'),
    profile = path.join(base, 'runtime'),
    bin = path.join(base, 'codex.cjs')
  await fs.mkdir(source, { mode: 0o700 })
  await fs.writeFile(bin, program, { mode: 0o700 })
  const write = (o: unknown) =>
    fs.writeFile(path.join(source, 'auth.json'), JSON.stringify(o), { mode: 0o600 })
  await write(record())
  const scenario = (o: unknown) => fs.writeFile(path.join(base, 'scenario.json'), JSON.stringify(o))
  return { base, source, profile, bin, write, scenario }
}
type Fixture = Awaited<ReturnType<typeof fixture>>

async function prepareAccount(f: Fixture, info?: Awaited<ReturnType<typeof detect>>) {
  const candidate = { ...(info ?? await detect(f)), source: f.source, bin: f.bin }
  assert.ok(candidate.identity)
  const account = await prepare({ candidate: {...candidate, identity: candidate.identity}, profile: f.profile })
  assert.ok(account.identity)
  return { ...account, identity: account.identity }
}

function childEventsFor(events: AgentEvent[], id: string) {
  return events.filter((event): event is ToolActivity | Extract<AgentEvent, {type: 'agentTranscript'}> =>
    'agent' in event && event.agent?.id === id)
}

test('verified source binds workspace and subject without copying login; run resumes and routes approvals', async (t) => {
  const f = await fixture(t)
  const previous = process.env.OPENAI_API_KEY
  process.env.OPENAI_API_KEY = 'fixture'
  t.after(() => {
    if (previous === undefined) delete process.env.OPENAI_API_KEY
    else process.env.OPENAI_API_KEY = previous
  })
  const detected = await detect(f)
  assert.equal(detected.status, 'ready')
  assert.match(detected.quota!, /5 小时剩余 85%/)
  assert.match(detected.quota!, /2030-01-01T00:00:00.000Z/)
  const account = await prepareAccount(f, detected)
  assert.equal(account.source, f.profile)
  assert.equal(account.credentialSource, f.source)
  assert.equal(account.identity, detected.identity)
  assert.ok(!JSON.stringify(account).includes('never-send'))
  let prompt
  const events: AgentEvent[] = []
  await run(partial({
    account,
    bot: {},
    threadId: 'resumed',
    prompt: 'hello',
    cwd: f.base,
    emit: (e) => { events.push(e) },
    approve: async (p) => ((prompt = p), false),
  }))
  assert.ok(
    events.some(
      (e) =>
        e.type === 'identity' && e.value === 'member@example.test' && e.key === detected.identity,
    ),
  )
  assert.ok(events.some((e) => e.type === 'session' && e.value === 'resumed'))
  assert.equal(
    events
      .filter((e) => e.type === 'text')
      .map((e) => e.value)
      .join(''),
    'AB',
  )
  assert.ok(prompt!.title)
  assert.match(prompt!.detail, /artifact.txt/)
  assert.ok(!JSON.stringify(prompt).includes('fixture-sensitive-string'))
  assert.ok(!(await fs.readdir(f.profile)).includes('auth.json'))
  await f.write(record({ workspace: 'ws2' }))
  await assert.rejects(
    run(partial({
      account,
      bot: {},
      prompt: 'no',
      cwd: f.base,
      emit: () => assert.fail('started wrong account'),
      approve: () => false,
    })),
    /身份|绑定/,
  )
})
test('expired credentials, linked files and API key modes cannot start a task', async (t) => {
  const f = await fixture(t)
  await f.write(record({ offset: -100 }))
  assert.notEqual((await detect(f)).status, 'ready')
  await f.write(record({ mode: 'apikey' }))
  assert.notEqual((await detect(f)).status, 'ready')
  const original = path.join(f.base, 'other.json')
  await fs.writeFile(original, JSON.stringify(record()))
  await fs.unlink(path.join(f.source, 'auth.json'))
  await fs.symlink(original, path.join(f.source, 'auth.json'))
  assert.notEqual((await detect(f)).status, 'ready')
})

test('Codex emits scoped, sanitized live subagent entries in order and updates by item ID', async (t) => {
  const f = await fixture(t)
  await f.scenario({ subagents: true })
  const account = await prepareAccount(f)
  const events: AgentEvent[] = []
  await run(partial({ account, cwd: f.base, prompt: 'Delegate', emit: (e) => { events.push(e) } }))

  assert.equal(events.filter((e) => e.type === 'text').map((e) => e.value).join(''), 'Main reply')
  const childEvents = childEventsFor(events, 'worker-live')
  assert.equal(childEvents[0]?.type, 'tool')
  assert.equal(childEvents[0]?.agent!.model, 'fixture-child')
  assert.equal(childEvents[0]?.agent?.effort, 'high')
  assert.ok(childEvents.some((e) => e.type === 'tool' && e.agent?.status === 'running' && e.agent.name === 'Scout'))
  assert.ok(childEvents.some((e) => e.type === 'tool' && e.agent?.status === 'completed'))
  const entries = childEvents.filter((e) => e.type === 'agentTranscript').flatMap((e) => e.entries)
  assert.deepEqual(entries.map((entry) => entry.role), ['user', 'activity', 'assistant', 'assistant', 'assistant'])
  assert.equal(entries[0]?.text, 'Check build')
  assert.deepEqual(entries.slice(-3).map((entry) => entry.text), ['Build ', 'Build ok', 'Build ok; api_key=[已隐藏]'])
  assert.equal(new Set(entries.slice(-3).map((entry) => entry.id)).size, 1)
  assert.ok(childEventsFor(events, 'foreign-sender').length === 0)
  assert.doesNotMatch(JSON.stringify(events), /FOREIGN LIVE|PRIVATE THOUGHT|PRIVATE COMMAND|secret-example|RAW STATUS CONTENT/)
})

test('Codex replays child turns only when the native read confirms the parent thread', async (t) => {
  const f = await fixture(t)
  await f.scenario({ subagents: true })
  const account = await prepareAccount(f)
  const events: AgentEvent[] = []
  await run(partial({ account, cwd: f.base, prompt: 'Delegate', emit: (e) => { events.push(e) } }))

  const transcripts = events.filter((e) => e.type === 'agentTranscript')
  const replayed = transcripts.filter((e) => e.agent.id === 'worker-replay').flatMap((e) => e.entries)
  assert.deepEqual(replayed.map(({ role, text }) => [role, text]), [['user', 'Read two files'], ['assistant', 'Read both files.']])
  assert.ok(events.findIndex((e) => e.type === 'agentTranscript' && e.agent.id === 'worker-replay') <
    events.findIndex((e) => e.type === 'text' && e.value === 'Main reply'))
  assert.ok(!transcripts.some((e) => e.agent.id === 'worker-foreign'))
  assert.doesNotMatch(JSON.stringify(transcripts), /FOREIGN REPLAY|PRIVATE THOUGHT|private-image/)
})

test('Codex retains status and scoped replay for older collaboration events without senderThreadId', async (t) => {
  const f = await fixture(t)
  await f.scenario({ subagents: true, legacySubagents: true })
  const account = await prepareAccount(f)
  const events: AgentEvent[] = []
  await run(partial({ account, cwd: f.base, prompt: 'Delegate', emit: (e) => { events.push(e) } }))
  assert.ok(events.some((e) => e.type === 'tool' && e.agent?.id === 'worker-replay' && e.agent.status === 'completed'))
  assert.ok(events.some((e) => e.type === 'agentTranscript' && e.agent.id === 'worker-replay' &&
    e.entries.some((entry) => entry.text === 'Read both files.')))
  assert.ok(!events.some((e) => e.type === 'agentTranscript' && e.agent.id === 'worker-foreign'))
})

test('Codex recovers the native terminal status when the parent misses the child event', async (t) => {
  const f = await fixture(t)
  await f.scenario({ subagents: true, missingChildTerminal: true })
  const account = await prepareAccount(f)
  const events: AgentEvent[] = []
  await run(partial({ account, cwd: f.base, prompt: 'Delegate', emit: (e) => { events.push(e) } }))
  const last = childEventsFor(events, 'worker-replay').filter(e => e.type === 'tool').at(-1)
  assert.equal(last?.agent?.status, 'completed')
})

test('Codex connects a resumed parent turn to its existing child when the follow-up has no status map', async (t) => {
  const f = await fixture(t)
  const account = await prepareAccount(f)
  let threadId
  await f.scenario({ subagents: true })
  await run(partial({ account, cwd: f.base, prompt: 'Delegate', emit: (e) => { if (e.type === 'session') threadId = e.value } }))
  await f.scenario({ subagents: true, followupSubagent: true })
  const events: AgentEvent[] = []
  await run(partial({ account, cwd: f.base, threadId, prompt: 'Follow up', emit: (e) => { events.push(e) } }))

  const child = childEventsFor(events, 'worker-replay')
  assert.equal(child[0]?.type, 'tool')
  assert.equal(child[0]?.agent!.name, 'Inspector')
  assert.ok(child.some((e) => e.type === 'agentTranscript' && e.entries.some((entry) => entry.text === 'Read the next file.')))
  assert.equal(child.filter((e) => e.type === 'tool').at(-1)?.agent!.status, 'completed')
  assert.ok(childEventsFor(events, 'worker-foreign').length === 0)
})

test('Codex uses resolved subagent activity metadata and the native completion snapshot', async (t) => {
  const f = await fixture(t)
  await f.scenario({ subagents: true, modernSubagentActivity: true })
  const account = await prepareAccount(f)
  const events: AgentEvent[] = []
  await run(partial({ account, cwd: f.base, prompt: 'Delegate', emit: (e) => { events.push(e) } }))

  const child = childEventsFor(events, 'worker-replay').filter(e => e.type === 'tool')
  assert.deepEqual(child.map((e) => e.agent), [
    { id: 'worker-replay', status: 'running', name: 'Scout', model: 'gpt-6', effort: 'high' },
    { id: 'worker-replay', status: 'completed', name: 'Scout', model: 'gpt-6', effort: 'high' },
  ])
})

test('account catalog drives independent new and resumed model/effort overrides', async (t) => {
  const f = await fixture(t)
  const account = await prepareAccount(f)
  const catalog = await options(partial({ account }))
  assert.equal(catalog.defaultModel, 'fixture')
  assert.deepEqual(
    catalog.models.map((m) => [m.id, m.label, ...m.efforts.map((e) => e.id)]),
    [
      ['fixture', 'Fixture', 'low'],
      ['second', 'Second', 'high'],
    ],
  )
  let threadId
  const task = {
    account,
    cwd: f.base,
    prompt: 'test',
    approve: async () => false,
    emit(e: AgentEvent) {
      if (e.type === 'session') threadId = e.value
    },
  }
  await run(partial({ ...task, bot: { model: 'second', effort: 'high' } }))
  await run(partial({ ...task, threadId, bot: { effort: 'low' } }))
  const readRequests = async () =>
    (await fs.readFile(path.join(f.base, 'requests'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(await readRequests(), [
    { method: 'thread/start', model: 'second', effort: 'high' },
    { method: 'turn/start', model: 'second', effort: 'high' },
    { method: 'thread/resume', model: 'fixture', effort: 'low' },
    { method: 'turn/start', model: 'fixture', effort: 'low' },
  ])
  for (const bot of [{ model: 'removed' }, { model: 'second', effort: 'low' }])
    await assert.rejects(run(partial({ ...task, threadId, bot })), /模型|推理/)
  assert.equal((await readRequests()).length, 4)
  await f.scenario({ wrongModel: true })
  await assert.rejects(run(partial({ ...task, threadId, bot: { model: 'second' } })), /模型/)
  assert.equal((await readRequests()).at(-1).method, 'thread/resume')
})

test('each account and assigned bot gets independent native storage and its own subscription binding', async (t) => {
  const [a, b] = await Promise.all([fixture(t), fixture(t)])
  await b.write(record({ workspace: 'ws2', sub: 'user2' }))
  const [one, two] = await Promise.all([prepareAccount(a), prepareAccount(b)])
  assert.notEqual(one.identity, two.identity)
  const inputs = [
    [one, 'group', 'bot1'],
    [one, 'group', 'bot2'],
    [one, 'direct', 'bot1'],
    [two, 'group', 'bot3'],
  ] as const
  const sessions = await Promise.all(
    inputs.map(async ([account, chatId, id]) => {
      let session
      await run(partial({
        account,
        chatId,
        bot: { id },
        prompt: 'hello',
        cwd: a.base,
        signal: AbortSignal.timeout(5000),
        approve: async () => false,
        emit: (e) => {
          if (e.type === 'session') session = e.value
        },
      }))
      return session
    }),
  )
  assert.equal(new Set(sessions).size, 4)
  assert.equal((await fs.readdir(path.join(one.source!, 'contexts'))).length, 3)
  assert.equal((await fs.readdir(path.join(two.source!, 'contexts'))).length, 1)
})
test('effective transport is checked before credentials enter the runtime; unexpected external refresh stops', async (t) => {
  const f = await fixture(t),
    meta = await detect(f)
  const account = await prepareAccount(f, meta)
  await fs.unlink(path.join(f.base, 'bootstrap-seen'))
  await f.scenario({ external: true })
  const input = {
    account,
    cwd: f.base,
    prompt: 'test',
    emit: () => {},
    approve: async () => false,
    signal: AbortSignal.timeout(5000),
  }
  await assert.rejects(run(partial(input)), /服务地址|认证方式/)
  await assert.rejects(fs.access(path.join(f.base, 'bootstrap-seen')), { code: 'ENOENT' })
  await f.scenario({ refresh: true })
  await assert.rejects(run(partial(input)), /刷新/)
  await f.scenario({ noQuota: true })
  const again = await detect(f)
  assert.equal(again.status, 'ready')
  assert.equal(again.quota, undefined)
})
test('native browser flow validates official URL and waits for matching completion', async (t) => {
  const f = await fixture(t)
  let opened
  await login({
    ...f,
    source: f.profile,
    openUrl: async (url) => {
      opened = new URL(url)
    },
  })
  assert.equal(opened!.hostname, 'auth.openai.com')
  await f.scenario({ externalLogin: true })
  await assert.rejects(
    login({ ...f, source: f.profile, openUrl: () => assert.fail('external redirect') }),
    /官方授权/,
  )
})

test('a malformed change entry does not abort a Codex turn or hide its other files', async t => {
  const f = await fixture(t)
  const account = await prepareAccount(f)
  await f.scenario({ changes: [null, { path: 'report.md', kind: { type: 'add' }, diff: '+one' }] })
  const events: AgentEvent[] = []
  await run(partial({ account, cwd: f.base, prompt: 'files', emit: event => { events.push(event) }, approve: async () => false }))
  assert.deepEqual(events.filter(e => e.type === 'tool').find(e => e.kind === 'fileChange')?.files,
    [{ path: 'report.md', mode: 'add', added: 1, removed: 0 }])
  assert.equal(events.filter(e => e.type === 'text').map(e => e.value).join(''), 'AB')
})

test('an unexpected Codex exit detaches abort listeners before the caller closes the RPC', async (t) => {
  const source = await fs.mkdtemp(path.join(os.tmpdir(), 'boteam-rpc-exit-'))
  t.after(() => fs.rm(source, { recursive: true, force: true }))
  const bin = path.join(source, 'codex')
  await fs.writeFile(bin, '#!/bin/sh\nexit 0\n', { mode: 0o700 })
  const controller = new AbortController()
  const rpc = new CodexRpc({ bin, source, signal: controller.signal })
  t.after(() => rpc.close())
  await assert.rejects(rpc.next(), /进程已退出/)
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
  const closed = rpc.close()
  controller.abort()
  assert.equal(rpc.close(), closed)
  await closed
})

test('native exit releases an unanswered approval', async (t) => {
  const f = await fixture(t),
    meta = await detect(f)
  const account = await prepareAccount(f, meta)
  await f.scenario({ exitDuringApproval: true })
  let requested = false
  const approve = () => {
    requested = true
    return new Promise<boolean>(() => {})
  }
  await assert.rejects(
    run(partial({
      account,
      cwd: f.base,
      prompt: 'test',
      approve,
      emit: () => {},
      signal: AbortSignal.timeout(2000),
    })),
    /退出/,
  )
  assert.equal(requested, true)
})

test('read-only resumes deny approvals, use the matching turn context and native quota windows', async (t) => {
  const f = await fixture(t)
  const account = await prepareAccount(f)
  await f.scenario({ composer: true })
  const events: AgentEvent[] = []
  const image = path.join(f.base, 'snap.png')
  await fs.writeFile(image, 'local snapshot')
  const task = {
    account,
    bot: {},
    cwd: f.base,
    threadId: 'resumed',
    permission: 'read-only',
    prompt: 'image',
    attachments: [{ path: image, mimeType: 'image/png', size: 14 }],
    emit: (e: AgentEvent) => { events.push(e) },
    approve: () => assert.fail('read-only cannot escalate'),
  }
  await run(partial(task))
  assert.deepEqual(
    events.filter((e) => e.type === 'context').map((e) => [e.value.used, e.value.limit, e.value.model]),
    [[300, 64000, account.model], [325, 64000, 'fixture-routing-target']],
  )
  assert.deepEqual(
    events
      .filter((e) => e.type === 'quota')
      .at(-1)
      ?.value.windows.map((w) => [w.minutes, w.remainingPercent]),
    [
      [300, 85],
      [10080, 60],
    ],
  )
  assert.ok(
    JSON.parse(await fs.readFile(path.join(f.base, 'input'), 'utf8')).some(
      (i: {type: string, path?: string}) => i.type === 'localImage' && i.path === image,
    ),
  )
  await assert.rejects(run(partial({ ...task, permission: 'invalid' })), /权限/)
})

async function composerFixture(t: TestContext) {
  const f = await fixture(t)
  const account = await prepareAccount(f)
  await f.scenario({ audit: true })
  const events: AgentEvent[] = []
  const task = {
    account,
    cwd: f.base,
    chatId: 'chat',
    bot: { id: 'bot' },
    prompt: 'hello',
    signal: AbortSignal.timeout(5000),
    emit: (e: AgentEvent) => { events.push(e) },
    approve: () => false,
  }
  const audit = async () =>
    (await fs.readFile(path.join(f.base, 'audit'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
  return { f, task, events, audit }
}

test('Codex steers only the advertised, currently open native turn and checks its acknowledgement',async t=>{
  for(const wrongTurn of [false,true]) {
    const {f,task,audit}=await composerFixture(t)
    await f.scenario({audit:true,schemaMethods:['turn/steer'],steer:true,wrongTurn})
    let delivery:Promise<boolean>|undefined,cleared=false
    await run(partial({...task,onSteer:(send:((text:string)=>Promise<void>) | null)=>{
      if(!send)cleared=true
      else delivery=send('exclude returns').then(()=>true,()=>false)
    }}))
    assert.equal(await delivery,!wrongTurn)
    assert.ok(cleared)
    const calls=await audit()
    const steer=calls.find(entry=>entry.method==='turn/steer').p
    assert.equal(steer.threadId,calls.find(entry=>entry.method==='turn/start').p.threadId)
    assert.equal(steer.expectedTurnId,'turn-1')
    assert.ok(steer.clientUserMessageId)
    assert.deepEqual(steer.input,[{type:'text',text:'exclude returns',text_elements:[]}])
  }
})

test('Codex agent presets set the ask sandbox and delegate native approval to the bound profile', async t => {
  const {f,task,audit} = await composerFixture(t)
  for (const [permission, expected] of [
    ['ask', {sandbox:'read-only', approvalPolicy:'on-request', approvalsReviewer:'user'}],
    ['native', {sandbox:'workspace-write', approvalPolicy:'never', approvalsReviewer:'user'}],
  ] as const) {
    await f.scenario({audit:true,nativePolicy:{sandbox_mode:'workspace-write',approval_policy:'never',approvals_reviewer:'user'}})
    await run(partial({...task, permission}))
    const params = (await audit()).filter(entry=>entry.method==='thread/start').at(-1).p
    for (const [field,value] of Object.entries(expected)) assert.equal(params[field],value)
  }
})

test('native composer resolves enabled extensions, plan and auto-review for the bound task', async (t) => {
  const { f, task, events, audit } = await composerFixture(t)
  assert.equal(typeof codex.composerActions, 'function')
  const actions = await codex.composerActions(partial(task))
  assert.deepEqual([actions.goal, actions.autoReview, actions.plan], [true, true, true])
  assert.deepEqual(actions.extensions.map((x) => x.label).sort(), ['Notes', 'drawing', 'sketch'])
  assert.ok(!JSON.stringify(actions).includes('/fixtures'))
  const extensionIds = actions.extensions.map((x) => x.id)
  let humanFallback = 0
  await run(partial({
    ...task,
    permission: 'auto-review',
    planMode: true,
    extensionIds,
    approve: () => {
      humanFallback++
      return false
    },
  }))
  assert.equal(humanFallback, 1)
  const calls = await audit()
  const open = calls.filter((x) => x.method === 'thread/start').at(-1).p
  assert.equal(open.approvalsReviewer, 'auto_review')
  assert.equal(open.approvalPolicy, 'on-request')
  assert.equal(open.sandbox, 'workspace-write')
  const turn = calls.find((x) => x.method === 'turn/start').p
  assert.deepEqual(turn.collaborationMode, {
    mode: 'plan',
    settings: { model: 'fixture', reasoning_effort: 'low', developer_instructions: null },
  })
  assert.deepEqual(
    turn.input.slice(1).sort((a: {path: string}, b: {path: string}) => a.path.localeCompare(b.path)),
    [
      { type: 'skill', name: 'sketch', path: '/fixtures/SKILL.md' },
      { type: 'mention', name: 'Notes', path: 'app://app1' },
      { type: 'mention', name: 'drawing', path: 'plugin://drawing@native' },
    ],
  )
  assert.ok(events.some((e) => e.type === 'text' && e.value.includes('Proposed plan')))
  await assert.rejects(run(partial({ ...task, extensionIds: ['forged'] })), /扩展/)
  await f.scenario({ audit: true, wrongReviewer: true })
  await assert.rejects(run(partial({ ...task, permission: 'auto-review' })), /审查|审批/)
  await f.scenario({ audit: true, priorPlan: true })
  await run(partial({ ...task, threadId: 'resumed' }))
  assert.equal(
    (await audit()).filter((x) => x.method === 'turn/start').at(-1).p.collaborationMode.mode,
    'default',
  )
})

test('goal activation tracks two native turns then reads and clears the same durable goal', async (t) => {
  const { task, events, audit } = await composerFixture(t)
  assert.equal(typeof codex.threadGoal, 'function')
  await run(partial({ ...task, goalObjective: 'finish the drawing' }))
  const threadId = events.flatMap(e => e.type === 'session' ? [e.value] : [])[0]!
  assert.ok(events.some((e) => e.type === 'text' && e.value.includes('first')))
  assert.ok(events.some((e) => e.type === 'text' && e.value.includes('second')))
  assert.ok(events.some((e) => e.type === 'goal' && e.value?.status === 'complete'))
  assert.equal(events.findLast(e => e.type === 'metrics')?.value.inputTokens, 40)
  assert.equal(events.findLast(e => e.type === 'turnStats')?.value.steps, 2)
  const saved = await codex.threadGoal(partial({ ...task, threadId, action: 'get' }))
  assert.equal(saved.goal!.objective, 'finish the drawing')
  assert.equal(saved.goal!.tokensUsed, 70)
  assert.equal((await codex.threadGoal(partial({ ...task, threadId, action: 'clear' }))).goal, null)
  assert.equal((await codex.threadGoal(partial({ ...task, threadId, action: 'get' }))).goal, null)
  const calls = await audit()
  assert.equal(calls.filter((x) => x.method === 'turn/start').length, 0)
  assert.ok(
    calls.some(
      (x) => x.method === 'thread/goal/set' && x.p.origin === 'user' && x.p.status === 'active',
    ),
  )
})

test('cancelling a tracked native goal parks it before the next ordinary resume', async (t) => {
  const { task, f, audit } = await composerFixture(t)
  await f.scenario({ audit: true, holdGoal: true })
  const controller = new AbortController()
  let threadId
  await assert.rejects(
    run(partial({
      ...task,
      goalObjective: 'draw',
      signal: controller.signal,
      emit(e) {
        if (e.type === 'session') threadId = e.value
        if (e.type === 'text') controller.abort()
      },
    })),
  )
  assert.equal((await codex.threadGoal(partial({ ...task, threadId, action: 'get' }))).goal!.status, 'paused')
  await run(partial({ ...task, threadId }))
  assert.equal((await audit()).filter((x) => x.method === 'turn/start').length, 1)
})

test('disabled native features refuse sends before associating a fresh thread', async (t) => {
  const { task, f, events } = await composerFixture(t)
  await f.scenario({ disabled: true, audit: true })
  const actions = await codex.composerActions(partial(task))
  assert.deepEqual([actions.goal, actions.autoReview, actions.plan], [false, false, false])
  await assert.rejects(run(partial({ ...task, permission: 'auto-review' })), /审批|审查/)
  await assert.rejects(run(partial({ ...task, planMode: true })), /计划/)
  await assert.rejects(run(partial({ ...task, goalObjective: 'draw' })), /目标/)
  assert.ok(!events.some((e) => e.type === 'session'))
})

test('paused goal creation binds exactly one new native thread before mutation, without a model turn', async (t) => {
  const { task, audit } = await composerFixture(t)
  let bound: string | undefined
  const saved = await codex.threadGoal(partial({
    ...task,
    action: 'set',
    status: 'paused',
    objective: 'sketch',
    onSession: async (id) => {
      assert.ok(!(await audit()).some((x) => x.method === 'thread/goal/set'))
      bound = id
    },
  }))
  assert.ok(bound)
  assert.equal(saved.threadId, bound)
  assert.equal(saved.goal?.status, 'paused')
  assert.ok(!(await audit()).some((x) => x.method === 'turn/start'))
})

test('native questions accept only user answers from the matching chat and turn', async (t) => {
  const { task, f } = await composerFixture(t)
  await f.scenario({ questions: true })
  let count = 0
  await run(partial({
    ...task,
    planMode: true,
    ask(questions) {
      count++
      assert.equal(questions[0]!.question, 'Which color?')
      assert.equal(questions[0]!.options![0]!.label, 'Blue')
      return { color: { answers: ['Green'] }, unrequested: { answers: ['x'] } }
    },
  }))
  assert.equal(count, 1)
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(f.base, 'answers'), 'utf8')), {
    answers: { color: { answers: ['Green'] } },
  })
})

test('resuming a regular conversation works on older native servers without goals', async (t) => {
  const { task, f } = await composerFixture(t)
  await f.scenario({ legacyGoal: true })
  await run(partial({ ...task, threadId: 'old-thread' }))
})

test('a resumed goal consumes its own turns after an earlier parked notification', async (t) => {
  const { task, f, events } = await composerFixture(t)
  const { threadId } = await codex.threadGoal(partial({
    ...task,
    action: 'set',
    status: 'paused',
    objective: 'existing drawing',
  }))
  await f.scenario({ staleGoal: true })
  await run(partial({ ...task, threadId, resumeGoal: true }))
  assert.ok(events.some((e) => e.type === 'text' && e.value === 'second'))
  assert.ok(events.some((e) => e.type === 'goal' && e.value?.status === 'complete'))
})

test('Codex slash palette uses the installed protocol and current account capabilities', async (t) => {
  const { task, f } = await composerFixture(t)
  const catalog = await codex.composerActions(partial(task))
  const byName = new Map(catalog.slashCommands.map((c) => [c.name, c.action]))
  for (const [name, action] of Object.entries({
    model: 'model', permissions: 'permission', status: 'quota', mcp: 'mcp', compact: 'compact', goal: 'goal', plan: 'plan',
  })) assert.equal(byName.get(name), action)
  assert.equal(byName.has('schedule'), false)
  await f.scenario({ disabled: true })
  const disabled = await codex.composerActions(partial(task))
  assert.equal(disabled.slashCommands.some((c) => ['goal', 'plan'].includes(c.name)), false)
  const limited = await composerFixture(t)
  await limited.f.scenario({ schemaMethods: ['model/list'] })
  const older = await codex.composerActions(partial(limited.task))
  assert.deepEqual(older.slashCommands.map(c => c.name), ['model'])
})

test('Codex /mcp displays scoped status without exposing native tool or connection details', async (t) => {
  const { task, audit } = await composerFixture(t)
  const info = await codex.slashInfo(partial(task), { name: 'mcp' })
  assert.match(info.lines.join(' '), /notes.*已连接.*1/)
  assert.doesNotMatch(JSON.stringify(info), /sensitive url|secret data/)
  assert.ok((await audit()).some(r => r.method === 'mcpServerStatus/list' && r.p.threadId))
  await assert.rejects(codex.slashInfo(partial(task), { name: 'unknown' }), /不支持/)
})

test('Codex /compact requires the bound existing thread, waits for its native compaction and never sends a prompt', async (t) => {
  const { task, f, events, audit } = await composerFixture(t)
  await assert.rejects(run(partial({ ...task, slashCommand: 'compact' })), /会话/)
  await run(partial({ ...task, threadId: 'existing', slashCommand: 'compact' }))
  const calls = await audit()
  assert.equal(calls.find(c => c.method === 'thread/compact/start').p.threadId, 'existing')
  assert.equal(calls.some(c => c.method === 'turn/start' || c.method === 'thread/start'), false)
  assert.ok(events.some(e => e.type === 'identity'))
  assert.ok(events.some(e => e.type === 'context' && e.value.used === 24 && e.value.model === 'compact-model'))
  assert.ok(events.some(e => e.type === 'text' && /已压缩/.test(e.value)))
  await f.scenario({ skipCompact: true })
  await assert.rejects(run(partial({ ...task, threadId: 'existing', slashCommand: 'compact' })), /压缩/)
  await f.scenario({ waitCompact: true })
  await assert.rejects(run(partial({ ...task, threadId: 'existing', slashCommand: 'compact', signal: AbortSignal.timeout(700) })), /停止|退出/)
})

test('Codex /review starts native inline reviews of local changes or supplied instructions', async (t) => {
  const { task, f, events, audit } = await composerFixture(t)
  assert.equal((await codex.composerActions(partial(task))).slashCommands.find(c => c.name === 'review')?.action, 'review')
  await run(partial({ ...task, prompt: '', slashCommand: 'review' }))
  const threadId = events.flatMap(e => e.type === 'session' ? [e.value] : [])[0]!
  await run(partial({ ...task, threadId, prompt: 'Check type invariants', slashCommand: 'review' }))
  const calls = await audit()
  assert.deepEqual(calls.filter(c => c.method === 'review/start').map(c => c.p), [
    { threadId, delivery: 'inline', target: { type: 'uncommittedChanges' } },
    { threadId, delivery: 'inline', target: { type: 'custom', instructions: 'Check type invariants' } },
  ])
  assert.equal(calls.some(c => c.method === 'turn/start'), false)
  assert.deepEqual(events.filter(e => e.type === 'text').map(e => e.value), ['Native review findings', 'Native review findings'])
  await f.scenario({ foreignReview: true })
  await assert.rejects(run(partial({ ...task, threadId, slashCommand: 'review' })), /会话/)
})

test('public group reviews expose only confirmed native findings, including when progress was streamed', async t => {
  const { task, f, events } = await composerFixture(t)
  const review = { ...task, prompt: '', slashCommand: 'review' }
  await f.scenario({ reviewProgress: true })
  await run(partial({ ...review, publicReview: true }))
  const text = () => events.filter(e => e.type === 'text').map(e => e.value).join('')
  assert.equal(text(), 'Native review findings')
  events.length = 0
  await f.scenario({ reviewProgress: true, missingReview: true })
  await assert.rejects(run(partial({ ...review, publicReview: true })), /审查/)
  assert.equal(text(), '')
  await run(partial(review))
  assert.match(text(), /Review progress/)
})

test('Codex diagnoses a native context window rejection even without a prior window estimate', async t => {
  const { task, f } = await composerFixture(t)
  await f.scenario({ turnError: { codexErrorInfo: 'contextWindowExceeded', message: 'backend rejected private-marker' } })
  await assert.rejects(run(partial(task)), error => /输入.*窗口/.test((error as Error).message) && !(error as Error).message.includes('private-marker'))
  assert.match(nativeError('Your input exceeds the context window of this model.').message, /输入.*窗口/)
  assert.match(nativeError('input token limit exceeded').message, /输入.*窗口/)
  assert.match(nativeError('no rollout found').message,/本机历史/)
  assert.match(nativeError('Invalid params: unknown field').message,/方法或参数/)
  assert.doesNotMatch(nativeError('unclassified internal failure').message,/账号状态/)
  assert.match(nativeError('prompt exceeds the model’s context window').message, /输入.*窗口/)
  assert.match(nativeError('rate limit exceeded for input tokens per minute').message, /额度|速率/)
  assert.match(nativeError('Rate limit: input token limit exceeded for tokens per minute').message, /额度|速率/)
})

test('Codex /fork stages only its source lineage in a new home and verifies the durable child', async (t) => {
  const { task, f, audit } = await composerFixture(t)
  const { createHash, randomUUID } = await import('node:crypto')
  const key = (chat: string) => createHash('sha256').update(JSON.stringify([chat, task.bot.id])).digest('hex')
  const storage = (chat: string) => path.join(task.account.source!, 'contexts', key(chat))
  const dirs = ['sessions','2026','11','20']
  const filename = (id: string) => 'rollout-2026-11-20T00-00-00-' + id + '.jsonl'
  const threadId = randomUUID(), stranger = randomUUID()
  const dir = path.join(storage(task.chatId), ...dirs)
  await fs.mkdir(dir, { recursive: true })
  for (const id of [threadId, stranger]) await fs.writeFile(path.join(dir, filename(id)), JSON.stringify({ cwd: task.cwd }))
  const catalog = await codex.composerActions(partial(task))
  assert.equal(catalog.slashCommands.find(c => c.name === 'fork')!.action, 'fork')
  const fork = await codex.forkChat(partial({ ...task, threadId }), { destinationChatId: 'branch' })
  assert.notEqual(fork.threadId, threadId)
  const childDir = path.join(storage('branch'), ...dirs)
  assert.deepEqual((await fs.readdir(childDir)).sort(), [filename(threadId), filename(fork.threadId)].sort())
  assert.equal((await fs.stat(path.join(childDir, filename(threadId)))).mode & 0o777, 0o600)
  const second = await codex.forkChat(partial({ ...task, chatId:'branch', threadId:fork.threadId }), { destinationChatId:'next' })
  assert.deepEqual((await fs.readdir(path.join(storage('next'), ...dirs))).sort(),
    [threadId, fork.threadId, second.threadId].map(filename).sort())
  const destinationCwd = path.join(task.cwd, 'new-checkout')
  await fs.mkdir(destinationCwd)
  const relocated = await codex.forkChat(partial({ ...task, threadId }), { destinationChatId:'relocated', destinationCwd })
  const rollout = JSON.parse(await fs.readFile(path.join(storage('relocated'), ...dirs, filename(relocated.threadId)), 'utf8'))
  assert.equal(rollout.cwd, destinationCwd)
  const nested = await codex.forkChat(partial({ ...task, cwd:destinationCwd, chatId:'relocated', threadId:relocated.threadId }),
    { destinationChatId:'relocated-child' })
  await nested.discard()
  await relocated.discard()
  await assert.rejects(codex.forkChat(partial({ ...task, threadId }), { destinationChatId:'branch' }), /目录|存在/)
  await f.scenario({ wrongForkPath: true })
  await assert.rejects(codex.forkChat(partial({ ...task, threadId }), { destinationChatId:'bad-path' }), /路径|目录|历史/)
  await f.scenario({ wrongForkParent: true })
  await assert.rejects(codex.forkChat(partial({ ...task, threadId }), { destinationChatId:'bad-parent' }), /分支/)
  await assert.rejects(fs.stat(storage('bad-parent')), { code:'ENOENT' })
  await second.discard()
  await assert.rejects(fs.stat(storage('next')), { code:'ENOENT' })
  await fs.mkdir(storage('next'))
  await second.discard()
  assert.ok((await fs.stat(storage('next'))).isDirectory())
  assert.ok((await fs.stat(storage('branch'))).isDirectory())
  assert.equal((await audit()).some(c => c.method === 'turn/start'), false)
})

test('Codex consumes only the bound thread title event and falls back to scoped metadata', async t => {
  const { f, task, events } = await composerFixture(t)
  for (const field of ['eventTitle', 'metadataTitle']) {
    events.length = 0
    await f.scenario({ [field]: '修复任务重试' })
    await run(partial({ ...task, titleRequest: () => !events.some(e => e.type === 'title') && '修复任务重试' }))
    assert.deepEqual(events.flatMap(e => e.type === 'title' ? [e.value] : []), ['修复任务重试'])
  }
})

test('Codex exposes a scoped member tool in a new or resumed thread and rejects foreign tool callers', async t => {
  const f = await fixture(t)
  const account = await prepareAccount(f)
  await f.scenario({delegate:true})
  const sessions: string[] = [], dispatches: Assignment[] = []
  const scope = {account, cwd:f.base, prompt:'Ask the worker', permission:'read-only',
    emit(event: AgentEvent) { if(event.type==='session') sessions.push(event.value) },
    reviewDelegation:{members:[{id:'worker',name:'Worker',modes:['task'] as const}],request:async (input: Assignment) => {
      dispatches.push(input)
      return {status:'queued'}
    }}}
  await run(partial(scope))
  await run(partial({...scope,threadId:sessions[0]}))
  assert.deepEqual(sessions,[sessions[0],sessions[0]])
  assert.deepEqual(dispatches,Array.from({length:2},()=>({botId:'worker',task:'inspect fixtures',mode:'task'})))
  await f.scenario({delegate:true,missingDelegate:true})
  await assert.rejects(run(partial({...scope,threadId:sessions[0]})), /委派工具/)
  assert.equal(dispatches.length,2)
})

test('Codex scopes Worker MCP calls to its own turn and refuses a mandatory planner before submission',async t=>{
  const {f,task,events} = await composerFixture(t)
  let called=0
  const tool = (name: string)=>({definition:{name},call:(args:Record<string,unknown>)=>{
    assert.equal(args.value,'worker-bridge')
    called++
    return {status:'queued'}
  }})
  for (const name of ['worker_plan','worker_report','worker_answer']) {
    await f.scenario({worker:name})
    await run(partial({...task,workerTools:[tool(name)]}))
  }
  assert.equal(called,3)
  await f.scenario({})
  const scope = {...task,workerTools:[tool('worker_plan')]}
  await assert.rejects(run(partial({...scope,requireWorkerTools:true})),/Worker/)
  events.length=0
  await run(partial(scope))
  assert.ok(events.some(e=>e.type==='text'))
  assert.ok(events.some(e=>e.type==='tool' && e.value.includes('Worker')))
  assert.equal(called,3)
})

test('Codex preserves ordinary replies when cross-chat delegation status or tool exposure is unavailable', async t => {
  const { f, task, events } = await composerFixture(t)
  const scope = {...task,reviewDelegation:{crossChat:true,members:[{id:'worker',name:'Worker',modes:['task'] as const}],request: () => assert.fail('unexpected delegation')}}
  for (const options of [{oldMcp:true}, {oldMcpConfig:true}, {}]) {
    events.length = 0
    await f.scenario(options)
    await run(partial(scope))
    assert.ok(events.some(e => e.type === 'text'))
    assert.ok(events.some(e => e.type === 'tool' && e.value.includes('派工工具不可用')))
  }
  await f.scenario({badMcpAuth:true})
  await assert.rejects(run(partial(scope)), error => (error as NodeJS.ErrnoException & { authExpired?: unknown }).authExpired === true)
})

test('Codex system default uses its own provider, credentials, persistent thread and login status', async t => {
  const f = await fixture(t)
  const old = process.env.OPENAI_API_KEY
  process.env.OPENAI_API_KEY = 'fixture-only'
  t.after(() => { if (old == null) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = old })
  const account = {provider:'codex', source:f.source,bin:f.bin,managed:false,status:'ready' as const,identity:'native:codex'}
  await f.scenario({system:true,signedOut:true})
  assert.equal(await codex.inspectNative(account),'signed-out')
  await f.scenario({system:true})
  assert.equal(await codex.inspectNative(account),'signed-in')
  const events: AgentEvent[] = []
  await run(partial({account,cwd:f.base,bot:{},prompt:'hello',threadId:'resumed',emit:event=> { events.push(event) },approve:()=>false}))
  assert.ok(events.some(e => e.type === 'session' && e.value === 'resumed'))
  assert.ok(events.some(e => e.type === 'identity' && e.key === 'native:codex'))
  assert.ok(events.some(e => e.type === 'text'))
  await assert.rejects(fs.access(path.join(f.base,'bootstrap-seen')), {code:'ENOENT'})
})

test('a Codex rail subscription requires an authenticated paid workspace and its live paid quota tier', async t => {
  const f = await fixture(t)
  const previous = process.env.OPENAI_API_KEY
  process.env.OPENAI_API_KEY = 'fixture-only'
  t.after(() => { if (previous == null) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = previous })
  const account = {id:'system',provider:'codex',identity:'native:codex',bin:f.bin,source:f.source}
  const paid = {system:true,firstParty:true,nativeAccount:{type:'chatgpt',email:'me@example.test',planType:'pro'},workspace:'work-1',quotaPlan:'pro'}
  const probe = async (changes = {}) => {
    await f.scenario({...paid,...changes})
    return codex.subscription(partial({account}))
  }
  const subscription = await probe()
  assert.equal(subscription!.plan,'pro')
  assert.equal(subscription!.email,paid.nativeAccount.email)
  assert.ok(!subscription!.unscoped)
  assert.equal((await probe({workspace:undefined}))?.unscoped,true)
  assert.notEqual((await probe({workspace:'work-2'}))!.key,subscription!.key)
  assert.equal((await probe())!.key,subscription!.key)
  for (const scenario of [{quotaPlan:'free'},{quotaPlan:undefined},{firstParty:false},{external:true},
    {nativeAccount:{...paid.nativeAccount,planType:'free'}},{nativeAccount:{...paid.nativeAccount,type:'apiKey'}}])
    assert.equal(await probe(scenario),null)
  const emails:string[]=[]
  for (const type of ['chatgpt','apiKey']) {
    await f.scenario({...paid,nativeAccount:{...paid.nativeAccount,planType:'free',type}})
    assert.equal(await codex.subscription(partial({account,reportEmail:email=>{emails.push(email)}})),null)
  }
  assert.deepEqual(emails,[paid.nativeAccount.email])
})

test('Codex forks an externally held thread before submitting once, and never retries a submitted turn', async t => {
  const f = await fixture(t)
  const old = process.env.OPENAI_API_KEY
  const launcher = process.env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE
  process.env.OPENAI_API_KEY = 'fixture-only'
  process.env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE = 'Codex Desktop'
  t.after(() => { if (old == null) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = old })
  t.after(() => {
    if (launcher == null) delete process.env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE
    else process.env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE = launcher
  })
  const threadId = '00000000-1111-7222-8333-000000000001'
  const account = {provider:'codex',source:f.source,bin:f.bin,managed:false,identity:'native:codex'}
  const bindings: [string, string][] = []
  const task = {account,cwd:f.base,bot:{},prompt:'hello',threadId,approve:()=>false,emit:()=>{},
    adoptFork:(parent: string, child: string) => { bindings.push([parent,child]) }}
  const auditFile = path.join(f.base,'audit')
  const calls = async () => (await fs.readFile(auditFile,'utf8')).trim().split('\n').map(line => JSON.parse(line))
  await f.scenario({system:true,audit:true,writerAt:'thread/resume'})
  await run(partial(task))
  assert.deepEqual(bindings,[[threadId,'writable-child']])
  let requests = await calls()
  assert.deepEqual(requests.filter(r=>r.method==='turn/start').map(r=>r.p.threadId),['writable-child'])
  const fork = requests.find(r=>r.method==='thread/fork').p
  const resume = requests.find(r=>r.method==='thread/resume').p
  for (const key of ['threadId','cwd','modelProvider','sandbox','approvalPolicy','config'])
    assert.deepEqual(fork[key],resume[key])
  await fs.writeFile(auditFile,'')
  await f.scenario({system:true,audit:true,writerAt:'turn/start'})
  await assert.rejects(run(partial(task)))
  requests = await calls()
  assert.equal(requests.filter(r=>r.method==='turn/start').length,1)
  assert.ok(!requests.some(r=>r.method==='thread/fork'))
  await f.scenario({system:true,audit:true,writerAt:'thread/resume',noFork:true})
  await assert.rejects(run(partial(task)),/当前 CLI 不支持从历史创建分支/)
  assert.equal(bindings.length,1)
})


test('Codex restores the bound archived chat before checking its goal and submitting one turn', async t => {
  const f = await fixture(t)
  const previous = process.env.OPENAI_API_KEY
  process.env.OPENAI_API_KEY = 'fixture-only'
  t.after(() => { if (previous == null) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = previous })
  const threadId = '00000000-1111-7222-8333-000000000001'
  const archive = path.join(f.source,'archived_sessions','rollout-fixture-'+threadId+'.jsonl')
  await fs.mkdir(path.dirname(archive))
  const account = {provider:'codex',source:f.source,bin:f.bin,managed:false,identity:'native:codex'}
  const task = {account,cwd:f.base,bot:{},prompt:'hello',threadId,approve:()=>false,emit:()=>{}}
  const audit = path.join(f.base,'audit')
  const calls = async () => (await fs.readFile(audit,'utf8')).trim().split('\n').map(line => JSON.parse(line))
  async function archived(cwd: string, legacyGoal = false) {
    await fs.writeFile(archive,'fixture')
    await fs.writeFile(audit,'')
    await f.scenario({system:true,audit:true,archived:{id:threadId,cwd},legacyGoal})
  }

  for (const legacyGoal of [false,true]) {
    await archived(f.base,legacyGoal)
    await run(partial(task))
    const requests = await calls()
    const restore = requests.findIndex(r => r.method === 'thread/unarchive')
    assert.ok(restore >= 0)
    assert.ok(requests.slice(restore+1).some(r => r.method === 'thread/goal/get'))
    assert.deepEqual(requests.filter(r => r.method === 'turn/start').map(r => r.p.threadId),[threadId])
    assert.ok(!requests.some(r => ['thread/start','thread/fork'].includes(r.method)))
  }

  await archived(f.source)
  await assert.rejects(run(partial(task)),/工作目录/)
  assert.ok(!(await calls()).some(r => ['thread/unarchive','turn/start'].includes(r.method)))
})

test('Codex waits for cold tool discovery and checks the caller on its native MCP turn', async t => {
  const {f,task} = await composerFixture(t)
  await f.scenario({items:true,toolDiscoveryDelay:11_000})
  const calls: Record<string, unknown>[] = []
  await run(partial({...task, signal:AbortSignal.timeout(60_000), itemTool:{definition:{name:'bot_item',description:'Read items',inputSchema:{type:'object'}},
    call(args) { calls.push(args); return 'listed' }}}))
  assert.deepEqual(calls,[{action:'list'}])
})

test('a late MCP inventory permits one ordinary reply but cannot start a required delegation', async t=>{
  const {f,task,events,audit}=await composerFixture(t)
  await f.scenario({audit:true,toolDiscoveryDelay:80})
  const request=CodexRpc.prototype.request
  t.mock.method(CodexRpc.prototype,'request',function(this: CodexRpc, method: CodexMethod, params: CodexParams<CodexMethod>, timeout?: number){
    return request.call(this,method,params,method==='mcpServerStatus/list'?10:timeout)
  })
  const reviewDelegation={members:[{id:'worker',name:'Worker',modes:['task'] as const}],request: () => assert.fail('unexpected delegation')}
  await run(partial({...task,reviewDelegation:{...reviewDelegation,crossChat:true}}))
  assert.ok(events.some(e=>e.type==='text'))
  assert.ok(events.some(e=>e.type==='tool' && e.value.includes('派工工具不可用')))
  await assert.rejects(run(partial({...task,reviewDelegation})),error=>(error as NodeJS.ErrnoException & { code?: unknown }).code==='CODEX_RPC_TIMEOUT')
  assert.equal((await audit()).filter(call=>call.method==='turn/start').length,1)
})

test('Codex scopes Bot-owned MCP to the current thread and preserves inherited servers',async t=>{
  const {f,task,events,audit}=await composerFixture(t)
  await f.scenario({audit:true,nativePolicy:{mcp_servers:{occupied:{command:'existing'}}}})
  const ownServers=[{name:'notes',command:'fixture-notes',args:['spaces preserved']},{name:'occupied',url:'http://127.0.0.1:5280/mcp'}]
  await run(partial({...task,ownServers}))
  await run(partial(task))
  const configs=(await audit()).filter(record=>record.method==='thread/start').map(record=>record.p.config || {})
  assert.deepEqual(configs.map(cfg=>cfg['mcp_servers.notes']),[{command:'fixture-notes',args:['spaces preserved']},undefined])
  assert.ok(configs.every(cfg=>!cfg['mcp_servers.occupied']))
  assert.ok(events.some(event => event.type === 'tool' && event.value.includes('同名原生 MCP')))
})

test('Codex attributes a final usage stop to its root turn and account rate-limit windows',async t=>{
  const {task,f}=await composerFixture(t)
  const reset=Math.floor(Date.now()/1000)+3600
  await f.scenario({retryQuota:true,turnError:{codexErrorInfo:'other',message:'try later'},
    limitFrame:{primary:{usedPercent:100,windowDurationMins:300,resetsAt:reset}}})
  await assert.rejects(run(partial(task)),error=>(error as NodeJS.ErrnoException & { code?: unknown }).code==='USAGE_LIMIT_REACHED' && (error as NodeJS.ErrnoException & { resetsAt?: unknown }).resetsAt===reset*1000)
})

test('verified Free ChatGPT accounts can be saved and launched without reporting a paid rail subscription',async t=>{
  const f=await fixture(t)
  await f.write(record({plan:'free'}))
  const detected=await detect(f)
  assert.equal(detected.status,'ready',detected.reason)
  const account=await prepareAccount(f,detected)
  assert.equal(account.plan,'free')
  assert.equal(await codex.subscription(partial({account})),null)
  const events:AgentEvent[]=[]
  await run(partial({account,bot:{},prompt:'hello',cwd:f.base,threadId:'resumed',
    emit:event=>{events.push(event)},approve:()=>false}))
  assert.ok(events.some(e=>e.type==='identity' && e.key===account.identity))
  await f.write(record({plan:'unknown'}))
  assert.equal((await detect(f)).status,'blocked')
})

test('Codex system API keys and custom transports never opt in to subscription switching',async t=>{
  const f=await fixture(t)
  const old=process.env.OPENAI_API_KEY
  process.env.OPENAI_API_KEY='fixture-only'
  t.after(()=>{if (old==null) delete process.env.OPENAI_API_KEY;else process.env.OPENAI_API_KEY=old})
  const account={provider:'codex',source:f.source,bin:f.bin,managed:false,status:'ready' as const,identity:'native:codex'}
  const paid={type:'chatgpt',email:'member@example.test',planType:'pro'}
  for (const settings of [{firstParty:true,nativeAccount:{type:'apiKey'}},{firstParty:false,nativeAccount:paid},
    {firstParty:true,external:true,nativeAccount:paid},{firstParty:true,nativeAccount:paid}]) {
    await f.scenario({system:true,...settings})
    const events:AgentEvent[]=[]
    await run(partial({account,cwd:f.base,bot:{},prompt:'hello',threadId:'resumed',emit:e=>{events.push(e)},approve:()=>false}))
    assert.equal(events.find(e=>e.type==='identity')?.skipAccountSwitch===true,
      !settings.firstParty || !!settings.external || settings.nativeAccount.type!=='chatgpt')
  }
})

test('native provider failover validates each workspace and sends one continued prompt to the correct isolated Codex process',
  {timeout:20000},async t=>{
  const primary=await fixture(t),secondary=await fixture(t)
  const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'boteam-codex-switch-')))
  await secondary.write(record({workspace:'ws2',workspaceName:'Data Science'}))
  const reset=Math.floor(Date.now()/1000)+3600
  await primary.scenario({workspace:'ws1',quotaPlan:'pro',retryQuota:true,turnError:{codexErrorInfo:'other',message:'try later'},
    limitFrame:{primary:{usedPercent:100,windowDurationMins:300,resetsAt:reset}}})
  await secondary.scenario({workspace:'ws2',quotaPlan:'pro',providerReply:'second verified workspace'})
  const ws=new Workspace(partial({root,adapters:{codex},locate:async(_,source)=>{
    const target=source===secondary.source?secondary:primary
    return {bin:target.bin,source:source||target.source}
  }}))
  t.after(async()=>{await ws.close();await fs.rm(root,{recursive:true,force:true})})
  const provider='codex'
  async function add(source:string) {
    const [item]=await ws.handle('detect',{provider,source})
    assert.equal(item?.status,'ready',item?.reason)
    const [id]=await ws.handle('import',{candidateIds:[item!.candidateId]})
    return ws.db.account(id!)
  }
  await ws.handle('setAgentSettings',{permission:'ask'})
  const a=await add(primary.source),b=await add(secondary.source)
  assert.equal(a.email,b.email)
  assert.equal(b.organization,'Data Science')
  assert.notEqual(a.id,b.id)
  assert.notEqual(a.source,b.source)
  assert.equal((await add(primary.source)).id,a.id)
  await ws.handle('configureProviderAccounts',{action:'select',provider,accountId:a.id})
  await ws.handle('configureProviderAccounts',{action:'automatic',enabled:true})
  const chatId=await ws.handle('createAgentChat',{provider})
  await ws.handle('send',{chatId,text:'Inspect only this fixture'})
  while (ws.lanes.size) await Promise.all(ws.lanes.values())
  const result=ws.snapshot()
  assert.equal(result.tasks.length,1)
  const task=result.tasks[0]!
  assert.equal(task.status,'done',task.error)
  assert.equal(task.accountId,b.id)
  assert.equal(result.agentSettings.providerAccounts?.selected.codex,b.id)
  assert.equal(result.messages.at(-1)?.text,'second verified workspace')
  const input=JSON.parse(await fs.readFile(path.join(secondary.base,'input'),'utf8'))
  assert.match(JSON.stringify(input.input),/Inspect only this fixture/)
  assert.ok(input.home.startsWith(b.source+path.sep))
  assert.ok(!JSON.stringify(result).includes('never-send'))
  assert.equal(JSON.parse(await fs.readFile(path.join(primary.source,'auth.json'),'utf8')).tokens.account_id,'ws1')
  assert.equal(JSON.parse(await fs.readFile(path.join(secondary.source,'auth.json'),'utf8')).tokens.account_id,'ws2')
})

test('a managed Codex terminal forks only its own stopped turn and checks it again on restart',async t=>{
  const {randomUUID}=await import('node:crypto')
  const a=await fixture(t),b=await fixture(t)
  await b.write(record({workspace:'ws2'}))
  const account={...await prepareAccount(a),provider:'codex',id:'a',managed:true,bin:a.bin,source:a.profile}
  const target={...await prepareAccount(b),provider:'codex',id:'b',managed:true,bin:b.bin,source:b.profile}
  const cwd=await fs.realpath(a.base)
  const signal=AbortSignal.timeout(20000)
  const launch=await codex.terminal(partial({account,signal,cwd,args:['-a','on-request'],trackUsage:true}))
  t.after(async()=>{await launch.close?.()})
  const arg=launch.args.find(a=>a.startsWith('log_dir='))
  assert.ok(arg && launch.handoff && launch.args.includes('--no-daemon'))
  const trace=JSON.parse(arg.slice(8))
  const [session,other,turn]=[randomUUID(),randomUUID(),randomUUID()]
  const suffix=['sessions','2026','11','20']
  const filename=(id:string)=>'rollout-2026-11-20T00-00-00-'+id+'.jsonl'
  const folder=path.join(a.source,...suffix)
  await fs.mkdir(folder,{recursive:true})
  for (const id of [session,other]) await fs.writeFile(path.join(folder,filename(id)),JSON.stringify({cwd}))
  const marker=new Date().toISOString()+'  INFO session_loop{thread_id='+session+'}:submission_dispatch{otel.name="op.dispatch.turn_input" submission.id="'+turn+'" codex.op="turn_input"}: codex_core::session::handlers: new'
  const limit={id:turn,status:'failed',error:{codexErrorInfo:'usageLimitExceeded'}}
  const move=()=>launch.handoff!(partial(target),()=>true)
  await a.scenario({terminalTurn:limit})
  await fs.writeFile(path.join(trace,'codex-tui.log'),'user wrote '+marker+'\n')
  assert.equal(await move(),undefined)
  await fs.appendFile(path.join(trace,'codex-tui.log'),marker+'\n')
  await a.scenario({terminalTurn:{...limit,error:{codexErrorInfo:'httpConnectionFailed'}}})
  assert.equal(await move(),undefined)
  await a.scenario({terminalTurn:{...limit,id:randomUUID()}})
  assert.equal(await move(),undefined)
  await a.scenario({terminalTurn:limit})
  await b.scenario({terminalTurn:limit})
  await fs.writeFile(path.join(a.source,'fixture-goal.json'),JSON.stringify({status:'paused'}))
  assert.equal(await move(),undefined,'a paused goal must stay in its own terminal')
  await fs.unlink(path.join(a.source,'fixture-goal.json'))
  assert.equal(await launch.handoff(partial(target),()=>false),undefined)
  assert.equal(await launch.handoff(partial({...target,managed:false}),()=>true),undefined)
  const resume=await move()
  assert.ok(resume?.session && resume.session!==session)
  const copied=await fs.readdir(path.join(b.source,...suffix))
  assert.deepEqual(copied.sort(),[filename(session),filename(resume.session)].sort())
  const next=await codex.terminal(partial({account:target,cwd,signal,args:['-a','on-request'],resumeLimit:resume,trackUsage:true}))
  await next.close?.()
  assert.deepEqual(next.args.slice(-3),['resume',resume.session,'Continue where you left off.'])
  assert.ok(next.args.includes('on-request'))
  await b.scenario({terminalTurn:{...limit,status:'completed'}})
  await assert.rejects(codex.terminal(partial({account:target,cwd,signal,args:[],resumeLimit:resume})),/终端/)
  await launch.close?.()
  await assert.rejects(fs.stat(trace),{code:'ENOENT'})
})

test('Codex credit redemption requires confirmation on the same active login and never exposes an opaque credit ID', async t => {
  const {codexReset} = await import('../desktop/codex-reset.mts')
  const f = await fixture(t)
  const expiresAt = Math.floor(Date.now()/1000)+4*86400
  const grant = {status:'available', id:'opaque-grant', resetType:'codexRateLimits', expiresAt}
  const preset = {workspace:'ws1',quotaPlan:'pro',usedPercent:97,resetCredits:{availableCount:1,credits:[grant]}}
  await f.scenario(preset)
  const ws = new Workspace(partial({root:path.join(f.base,'work'),adapters:{codex},locate:async()=>({bin:f.bin,source:f.source})}))
  t.after(()=>ws.close())
  const provider='codex'
  const [item] = await ws.handle('detect',{provider,source:f.source})
  const [id] = await ws.handle('import',{candidateIds:[item!.candidateId]})
  const accountId=id!
  const select=(id:string|null)=>ws.handle('configureProviderAccounts',{action:'select',provider,accountId:id})
  await select(accountId)
  const redeemed=()=>fs.readFile(path.join(f.base,'redeemed'),'utf8').catch(()=>'')
  const preview=()=>codexReset(ws,{accountId},async()=>assert.fail('No confirmation on reads'))
  const before=await preview()
  assert.equal(before.state,'offer')
  assert.equal(before.count,1)
  assert.equal(before.expiresAt,expiresAt*1000)
  assert.ok(before.proof)
  assert.doesNotMatch(JSON.stringify(before),/opaque-grant|never-send/)
  const request={accountId,proof:before.proof}
  assert.equal((await codexReset(ws,request,async offer=>{
    assert.equal(offer.email,'member@example.test')
    return false
  })).state,'cancelled')
  assert.equal((await codexReset(ws,request,async()=>{
    await select(null)
    return true
  })).state,'stale')
  assert.equal((await codexReset(ws,request,async()=>assert.fail())).state,'stale')
  await select(accountId)
  assert.equal((await codexReset(ws,request,async()=>{
    await f.scenario({...preset,resetCredits:{availableCount:1,credits:[{...grant,id:'replacement'}]}})
    return true
  })).state,'stale')
  await f.scenario({...preset,workspace:'different-workspace'})
  assert.equal((await preview()).state,'unavailable')
  await f.scenario({...preset,usedPercent:15})
  const low=await preview()
  assert.equal(low.state,'offer')
  assert.equal(low.proof,undefined)
  await f.scenario({...preset,resetCredits:{availableCount:1,credits:[{...grant,expiresAt:1}]}})
  assert.equal((await preview()).state,'unavailable')
  assert.equal(await redeemed(),'')
  await f.scenario(preset)
  const {readProviderAccounts,writeProviderAccounts}=await import('../desktop/provider-accounts.mts')
  const settings=readProviderAccounts(ws.db)
  settings.cooldowns.push({accountId,recordedAt:Date.now(),until:Date.now()+180000,scope:'all',estimated:false})
  writeProviderAccounts(ws.db,settings,false)
  const confirmed=await codexReset(ws,request,async()=>{
    assert.equal((await codexReset(ws,request,async()=>assert.fail())).state,'busy')
    return true
  })
  assert.equal(confirmed.state,'reset')
  assert.deepEqual(readProviderAccounts(ws.db).cooldowns,[])
  const entry=JSON.parse(await redeemed())
  assert.equal(entry.creditId,grant.id)
  assert.match(entry.idempotencyKey,/^[0-9a-f-]{36}$/)
  assert.equal((await codexReset(ws,request,async()=>assert.fail('must not present the same successful offer twice'))).state,'stale')
  assert.equal((await redeemed()).trim().split('\n').length,1)
})

test('Codex only sends a required plugin turn after confirming the selected MCP tool',async t=>{
  const {f,task,audit}=await composerFixture(t)
  const calls:Record<string,unknown>[]=[]
  const pluginTool={definition:{name:'plugin_search',description:'Search',inputSchema:{type:'object'}},
    call(args:Record<string,unknown>){calls.push(args);return 'listed'}}
  const invoke=(permission='default')=>run(partial({...task,permission,pluginTool,signal:AbortSignal.timeout(8000)}))
  await assert.rejects(invoke(),/插件/)
  await f.scenario({audit:true,items:true,plugin:true,nativePolicy:{mcp_servers:{boteam:{command:'existing'}}}})
  await assert.rejects(invoke(),/同名/)
  await f.scenario({audit:true,items:true,plugin:true})
  await assert.rejects(invoke('read-only'),/插件|只读/)
  assert.equal((await audit()).filter(r=>r.method==='turn/start').length,0)
  await invoke()
  assert.deepEqual(calls,[{query:'orchard'}])
  assert.equal((await audit()).filter(r=>r.method==='turn/start').length,1)
})

test('Codex applies manager instructions once in the developer channel on start and resume', async t => {
  const { f, task, audit, events } = await composerFixture(t)
  await f.scenario({audit:true, worker:'bot_list'})
  const workerTools = [{definition:{name:'bot_list'}, call:() => ({status:'queued'})}]
  const scope = {...task, workerTools, requireWorkerTools:true}
  await run(partial({...scope, managerInstructions:'manager start'}))
  const [threadId] = events.flatMap(e => e.type === 'session' ? [e.value] : [])
  assert.ok(threadId)
  await run(partial({...scope, threadId, managerInstructions:'manager resume'}))
  const calls = await audit()
  const opened = calls.filter(r => ['thread/start', 'thread/resume'].includes(r.method))
  assert.deepEqual(opened.map(r => [r.method, r.p.developerInstructions]), [
    ['thread/start', 'manager start'], ['thread/resume', 'manager resume'],
  ])
  for (const turn of calls.filter(r => r.method === 'turn/start'))
    assert.deepEqual(turn.p.input.map((item: {text: string}) => item.text), [task.prompt])
  await assert.rejects(run(partial({...scope, workerTools:[], managerInstructions:'required'})), /工具/)
  await f.scenario({audit:true, worker:'bot_list', workerStatus:'failed'})
  await assert.rejects(run(partial({...scope, managerInstructions:'required'})), /工具/)
  assert.equal((await audit()).filter(r => r.method === 'turn/start').length, 2)
})
