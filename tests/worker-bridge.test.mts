import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Workspace } from '../desktop/workspace.mts'
import * as claude from '../desktop/adapters/claude.mts'

// The real adapter starts a stream-json fixture, and each subprocess talks
// over HTTP to the authenticated MCP bridge that belongs to just that turn.
for (const protocol of ['legacy','manager']) test('the production Claude adapter completes a nested plan, a question and a dependency via MCP · '+protocol, {timeout:60000},async t=>{
  const temp = await realpath(await mkdtemp(join(tmpdir(),'boteam-worker-bridge-')))
  const root=join(temp,'state'),source=join(temp,'fixture')
  await Promise.all([mkdir(root),mkdir(source)])
  const manager=protocol==='manager'
  const ws = new Workspace({root,adapters:{claude:manager?claude:{...claude,managerTools:false}}})
  t.after(async()=>{await ws.close(); await rm(temp,{recursive:true,force:true})})
  const bin=fileURLToPath(new URL('./fixtures/group-review-claude.mts',import.meta.url))
  ws.db.run('INSERT INTO accounts(id,provider,identity,info) VALUES(?,?,?,?)','writer','claude',
    JSON.stringify(['writer@example.test','']),JSON.stringify({managed:true,status:'ready',source,bin}))
  const id=await ws.handle('createBot',{name:'Coordinator',accountId:'writer'})
  const chatId=await ws.handle('botHome',{id})
  await ws.handle('botConfigure',{id,proactiveDelegation:true,workerConcurrency:1})
  await ws.handle('send',{chatId,recipients:[id],text:'请使用 Worker 完成离线验收 MANAGED-MCP'})
  while (ws.lanes.size) await Promise.all(ws.lanes.values())
  assert.deepEqual(ws.db.all("SELECT status,error FROM tasks WHERE status<>'done'"),[])
  const jobs=ws.db.all<{state:string;key:string}>('SELECT key,state FROM worker_jobs ORDER BY rowid')
  assert.deepEqual(jobs.map(row=>[row.key,row.state]),manager
    ? [['outer','succeeded'],['inner','succeeded'],['verify','succeeded']]
    : [['outer','succeeded'],['verify','succeeded'],['inner','succeeded']])
  const roles=ws.db.all<{role:string}>('SELECT role FROM worker_dispatches ORDER BY rowid')
  assert.deepEqual(roles.map(row=>row.role),manager
    ? ['work','work','answer','resume','resume','summary','work','summary']
    : ['work','work','answer','resume','resume','work','summary'])
  assert.equal(ws.db.required('SELECT count(*) AS n FROM orchestration_dispatches').n,manager?3:0)
  assert.equal(ws.db.required('SELECT text FROM messages ORDER BY rowid DESC LIMIT 1').text,'离线串联验收通过')
  assert.equal(ws.db.required('SELECT used FROM collaboration_roots').used,3)
})
