import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, writeFile, stat, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { launchAgyTerminal } from '../desktop/adapters/antigravity-terminal.mts'
import { partial } from './fixtures/partial.mts'

async function setup(t:TestContext) {
  const root=await realpath(await mkdtemp(join(tmpdir(),'boteam-terminal-')))
  const cwd=join(root,'project')
  const home=join(root,'a')
  const target=join(root,'b')
  const folder='.gemini/antigravity-cli'
  const local=join(home,folder), other=join(target,folder)
  for(const dir of [join(local,'conversations'),join(other,'conversations'),cwd]) await mkdir(dir,{recursive:true,mode:0o700})
  const id=randomUUID()
  const name=join('conversations',id+'.db')
  const summary=new DatabaseSync(join(local,'conversation_summaries.db'))
  summary.exec('CREATE TABLE conversation_summaries(conversation_id TEXT, status TEXT, not_fully_idle INTEGER, killed INTEGER, parent_conversation_id TEXT, step_count INTEGER)')
  summary.prepare('INSERT INTO conversation_summaries VALUES (?, ?,0,0,?,2)').run(id,'CASCADE_RUN_STATUS_IDLE','')
  const db=new DatabaseSync(join(local,name))
  db.exec('PRAGMA journal_mode=WAL; CREATE TABLE trajectory_meta(cascade_id TEXT); CREATE TABLE steps (idx INTEGER PRIMARY KEY,error_details BLOB)')
  db.prepare('INSERT INTO trajectory_meta VALUES (?)').run(id)
  db.exec('INSERT INTO steps(idx) VALUES (0),(1)')
  await writeFile(join(local,'conversations',randomUUID()+'.db'),'unrelated')
  await writeFile(join(local,'auth.json'),'must stay in a')
  const account={id:'a',identity:'first',provider:'antigravity',source:home,managed:true}
  const next={...account,id:'b',identity:'other',source:target}
  const request={cwd,account,signal:AbortSignal.timeout(10000),trackUsage:true,args:['--mode','plan']}
  const profile={home,env:{},bin:'/bin/agy',shield:'(version 1)'}
  const launch=await launchAgyTerminal(partial(request),partial(profile),async()=>{})
  t.after(async()=>{db.close();summary.close();await launch.close?.();await rm(root,{recursive:true,force:true})})
  const prefix='I1224 03:07:43.337871     363 '
  const marker=prefix+'manager.go:610] Initializing CLI store manager for workspace '+cwd+'\n'+
    prefix+'conversation_manager.go:1282] Streaming conversation '+id+'\n'+
    prefix+'server.go:1883] Sending user message to conversation '+id+' (items=1, media=0)\n'
  const file=launch.args[launch.args.indexOf('--log-file')+1]!
  await writeFile(file,marker)
  const move=(automatic:boolean)=>launch.handoff!(partial(next),()=>true,automatic)
  const start=(session:NonNullable<Awaited<ReturnType<typeof move>>>)=>launchAgyTerminal(
    partial({...request,account:next,resumeLimit:session}),partial({...profile,home:target}),async()=>{})
  return {move,launch,start,file,marker,db,summary,next,id,other,name,local}
}

test('Antigravity restarts a verified idle conversation without submitting a new prompt or copying any other login',async t=>{
  const {move,start,summary,id,other,name}=await setup(t)
  summary.exec('UPDATE conversation_summaries SET not_fully_idle=1')
  assert.equal(await move(false),undefined)
  summary.exec('UPDATE conversation_summaries SET not_fully_idle=0')
  assert.equal(await move(true),undefined)
  const binding=await move(false)
  assert.ok(binding?.session===id)
  const program=await start(binding)
  assert.ok(program.args.includes('--mode') && program.args.includes('plan'))
  assert.equal(program.args[program.args.indexOf('--conversation')+1],id)
  assert.ok(!program.args.includes('--prompt-interactive'))
  await program.close?.()
  assert.ok((await stat(join(other,name))).isFile())
  await assert.rejects(stat(join(other,'auth.json')),{code:'ENOENT'})
  assert.equal(await move(false),undefined,'an existing conversation in the target must never be overwritten')
})

test('automatic Antigravity recovery needs native quota evidence, the active session and the same unmodified database',async t=>{
  const {move,db,file,marker,other,name,start}=await setup(t)
  db.prepare('UPDATE steps SET error_details=? WHERE idx=1').run(Buffer.from('Individual quota reached'))
  await writeFile(file,marker+'I1224 03:07:53.337871     363 conversation_manager.go:1282] Streaming conversation '+randomUUID()+'\n')
  assert.equal(await move(true),undefined)
  await writeFile(file,marker)
  const binding=await move(true)
  assert.ok(binding)
  const program=await start(binding)
  assert.ok(program.args.includes('--prompt-interactive'))
  await program.close?.()
  const altered=new DatabaseSync(join(other,name))
  altered.exec('INSERT INTO steps(idx) VALUES (2)')
  altered.close()
  await assert.rejects(start(binding),/终端/)
})

test('an Antigravity profile cannot redirect a transcript backup through a symlink',async t=>{
  const {move,other,local}=await setup(t)
  await rm(join(other,'conversations'),{recursive:true})
  await symlink(join(local,'conversations'),join(other,'conversations'))
  assert.equal(await move(false).catch(()=>undefined),undefined)
})
