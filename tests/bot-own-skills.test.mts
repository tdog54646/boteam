import type { WorkspaceTask } from './fixtures/task.mts'
import { fixtureAdapter } from './fixtures/agent-adapter.mts'
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdir, mkdtemp, readlink, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Workspace } from '../desktop/workspace.mts'

async function writeSkill(dir: string,name: string,description: string) {
  await mkdir(dir,{recursive:true})
  await writeFile(join(dir,'SKILL.md'),'---\nname: '+name+'\ndescription: '+description+'\n---\nUse this skill.')
}

test('bot skill settings and native turns use its own directory, retaining occupied agent entries',async t=>{
  const root = await realpath(await mkdtemp(join(tmpdir(),'boteam-own-skills-')))
  const prompts = new Map()
  let shown
  const ws = new Workspace({root,revealProjectDirectory:path=>{shown=path},adapters:{codex:fixtureAdapter({async run({account,bot,emit,prompt}: WorkspaceTask) {
    prompts.set(bot.id,prompt)
    emit({type:'identity',key:account.identity,value:bot.name})
    emit({type:'session',value:bot.id})
    emit({type:'text',value:'done'})
  }})}})
  t.after(async()=>{await ws.close();await rm(root,{recursive:true,force:true})})
  ws.db.run("INSERT INTO accounts(id,provider,identity,info) VALUES('a','codex','owner','{\"status\":\"ready\"}')")
  const a = await ws.handle('createBot',{name:'A',accountId:'a'})
  const b = await ws.handle('createBot',{name:'B',accountId:'a'})
  const home = ws.botProfiles.home(a)
  const skills = await ws.handle('botRevealSkills',{id:a})
  assert.equal(skills,shown)
  const report = join(skills,'report')
  await writeSkill(report,'report','>-\n  Build an\n  inventory report')
  await writeSkill(join(home,'.claude/skills/report'),'classic','Keep the original Claude skill.')
  await mkdir(join(skills,'broken'))
  await symlink(join(report,'SKILL.md'),join(skills,'broken','SKILL.md'))
  for (const id of [a,b]) await ws.handle('send',{chatId:await ws.handle('botHome',{id}),recipients:[id],text:'Inventory count'})
  while (ws.lanes.size) await Promise.all(ws.lanes.values())
  assert.equal(await readlink(join(home,'.agents/skills/report')),report)
  assert.match(prompts.get(a),/Build an inventory report/)
  assert.doesNotMatch(prompts.get(a),/Keep the original Claude skill/)
  assert.doesNotMatch(prompts.get(b),/inventory report/i)
  const output = await ws.handle('botOwnSkills',{id:a})
  assert.deepEqual(output.skills.map(skill=>[skill.name,skill.loadedBy]),[['classic',['claude']],['report',['agents']]])
  await rm(report,{recursive:true})
  assert.equal((await ws.handle('botOwnSkills',{id:a})).skills.length,1)
  assert.equal(await readlink(join(home,'.agents/skills/report')),report)
})
