import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { TestContext } from 'node:test'
import { Workspace } from '../../desktop/workspace.mts'
import type { ServiceRequest } from '../../desktop/bot-service-types.mts'
import { isRecord } from '../../shared/guards.mts'
import { fixtureAdapter } from './agent-adapter.mts'
import { partial } from './partial.mts'
import type { WorkspaceTask } from './task.mts'

export type Turn = WorkspaceTask
export const names = (turn: Turn) => turn.workerTools?.map(t=>t.definition.name) ?? []
export const worker = (turn: Turn) => turn.bot.id.startsWith('worker:')
export async function invoke(turn: Turn, name: string, args: Record<string,unknown>={}) {
  const tool = turn.workerTools?.find(t=>t.definition.name===name)
  assert.ok(tool,'Missing '+name+' in '+names(turn).join(', '))
  const value = await tool.call(args)
  assert.ok(isRecord(value),'Expected object from '+name)
  return value
}
export const action = (turn: Turn, name: string, args: Record<string,unknown>={}) =>
  invoke(turn,'orchestration_'+name,args)
export function rows(value: unknown) {
  assert.ok(Array.isArray(value) && value.every(isRecord))
  return value
}
export function id(value: unknown) {
  assert.ok(typeof value==='string' && value.length>0)
  return value
}
export const done = (turn: Turn, body='完成', outcome='succeeded') =>
  action(turn,'send',{to:'coordinator',type:'worker_done',body,outcome,evidence:['line 27'],
    verification:outcome==='succeeded'?'passed':'failed'})

export async function decide<T>(ws: Workspace, turn: Turn, operation: Promise<T>, allow: boolean) {
  const until=Date.now()+5000
  for (;;) {
    const task=ws.snapshot().tasks.find(t=>t.status==='approval' && t.botId===turn.bot.id)
    if (task?.approval) {
      await ws.handle('approve',{taskId:task.id,approvalId:task.approval.id,allow})
      return operation
    }
    if (Date.now()>=until) throw new Error('Missing user approval')
    await Promise.race([delay(5),operation.then(()=>{throw new Error('operation bypassed user approval')})])
  }
}

export async function managerFixture(t: TestContext, respond: (turn: Turn)=>string|Promise<string>,
    options: {cwd?:string; concurrency?:number; disabled?:boolean; serviceRequest?:ServiceRequest}={}) {
  const root=await mkdtemp(join(tmpdir(),'boteam-orchestration-'))
  const turns: Turn[]=[]
  const failures: unknown[]=[]
  const adapter=fixtureAdapter({
    managerTools:true, permissionModes:['ask','default','read-only','full'],
    async run(turn: Turn) {
      turns.push(turn)
      if (turns.length>60) throw new Error('unexpected wake loop')
      turn.emit({type:'identity',key:turn.account.identity,value:'fixture'})
      turn.emit({type:'session',value:turn.threadId || randomUUID()})
      try {
        const result=await respond(turn)
        if (result) turn.emit({type:'text',value:result})
      } catch (error) {
        failures.push(error)
        throw error
      }
    },
  })
  const config={root,adapters:{codex:adapter},locate:async()=>({bin:process.execPath,source:root,appInstalled:true}),
    ...(options.serviceRequest && {serviceRequest:options.serviceRequest,safeStorage:partial<Electron.SafeStorage>({
      isEncryptionAvailable:()=>true,encryptString:(v:string)=>Buffer.from(v).reverse(),
      decryptString:(v:Uint8Array)=>Buffer.from(v).reverse().toString(),
    })})}
  let ws=new Workspace(config)
  t.after(async()=>{await ws.close(); await rm(root,{recursive:true,force:true})})
  ws.db.run('INSERT INTO accounts(id,provider,identity,info) VALUES(?,?,?,?)','local','codex','owner-private-id','{"status":"ready"}')
  const create=(name: string)=>ws.handle('createBot',{name,accountId:'local',cwd:options.cwd || ''})
  const lead=await create('Lead'),qa=await create('QA'),dev=await create('Dev')
  const home=await ws.handle('botHome',{id:lead})
  const policy={proactiveDelegation:!options.disabled,workerConcurrency:options.concurrency ?? 4}
  const group=await ws.handle('botCreateGroup',{name:'Project',members:[lead,qa,dev],
    replyMode:{kind:'bot',botId:lead,autoRelay:true,...policy}})
  await ws.handle('botConfigure',{id:lead,...policy})
  await ws.handle('botConfigure',{id:qa,publicRole:'导出质量与回归'})
  return {
    get ws(){return ws},root,turns,home,group,lead,qa,dev,create,
    send:(text='导出又卡住了',chatId=home)=>ws.handle('send',{chatId,text,recipients:chatId===home?[lead]:[]}),
    async drain(check=true) {
      while (ws.lanes.size) await Promise.all([...ws.lanes.values()])
      if (failures.length) throw failures[0]
      if (check) assert.deepEqual(ws.db.all("SELECT error FROM tasks WHERE status<>'done'"),[])
    },
    async restart(){await ws.close(); ws=new Workspace(config)},
    jobs:()=>ws.db.all<{id:string;state:string;key:string;sessionId:string;depth:number}>(
      'SELECT * FROM worker_jobs ORDER BY rowid'),
    used:()=>ws.db.required<{used:number}>('SELECT used FROM collaboration_roots ORDER BY rowid DESC LIMIT 1').used,
  }
}
