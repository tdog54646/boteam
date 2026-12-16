import { partial } from './fixtures/partial.mts'
import type { Payload } from '../shared/ipc.mts'
import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,mkdir,readFile,rm,symlink,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {previewShareSkills,reviewedSkills,installShareSkills} from '../desktop/bot-share-skills.mts'
import {buildShareArchive,readShareArchive,sha256} from '../desktop/bot-share-archive.mts'
import {Workspace} from '../desktop/workspace.mts'
import {botOwnSkills} from '../desktop/bot-own-skills.mts'

test('selected skill documents and mascot survive publishing/import; executable/config files stay local',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'bot-share-skills-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const folder=join(dir,'skills','summarize'), body='---\nname: summarize\ndescription: Write a short summary\nmodel: another-model\n---\nRead notes.'
  await mkdir(join(folder,'docs'),{recursive:true});await writeFile(join(folder,'SKILL.md'),body)
  await writeFile(join(folder,'docs','example.md'),'An example.');await writeFile(join(folder,'AGENTS.md'),'unrelated')
  await writeFile(join(folder,'script.sh'),'exit 0');await symlink(join(folder,'AGENTS.md'),join(folder,'linked.txt'))
  const [skill]=await previewShareSkills(dir)
  assert.ok(skill)
  assert.deepEqual(skill.files!.map(f=>f.path).sort(),['SKILL.md','docs/example.md'])
  assert.ok(!JSON.stringify(skill).includes('another-model'))
  const payload={format:'boteam.bot' as const,version:1 as const,name:'Reviewer',provider:'codex',files:{soul:'Help with notes.'},appearance:{mascot:'J1',color:'#c9b8e8',outfit:'reviewer'},skills:[skill]}
  const {archive,manifest}=buildShareArchive(partial(payload),'reviewer')
  const imported=readShareArchive(archive,{compressedBytes:archive.length,archiveSha256:sha256(archive),packageId:manifest.packageId,versionId:manifest.versionId,packageDigest:manifest.botDigest})
  assert.deepEqual(imported.appearance,payload.appearance)
  assert.equal(imported.skills!.length,1)
  assert.deepEqual(imported.omitted,[])
  const ws=new Workspace({root:join(dir,'profile'),adapters:{}})
  try{
    ws.db.run("INSERT INTO accounts(id,provider,identity,info) VALUES('a','codex','fixture','{}')")
    const id=await ws.handle('createBot',{name:'imported',accountId:'a',template:imported})
    const home=ws.botProfiles.home(id)
    const look=ws.snapshot().bots.find(b=>b.id===id)!
    assert.equal(look.avatarColor,'#c9b8e8')
    assert.equal(look.avatarOutfit,'reviewer')
    await assert.rejects(ws.handle('botSetPicture',{id,expected:look.avatar,avatar:look.avatar,color:'transparent'} as Payload<'botSetPicture'>),/颜色/)
    assert.equal(await readFile(join(home,'skills','summarize','docs','example.md'),'utf8'),'An example.')
    assert.deepEqual((await botOwnSkills(home)).skills[0]!.loadedBy,['agents','claude'])
    assert.throws(()=>installShareSkills(home,imported.skills),/占用/)
  }finally{await ws.close()}
  assert.throws(()=>reviewedSkills([{name:'summarize',files:[{path:'../outside.txt',text:'bad'}]}]))
})
