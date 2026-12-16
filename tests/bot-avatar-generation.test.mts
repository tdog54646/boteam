import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, symlink, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generatedAvatarFile } from '../desktop/bot-avatar-generation.mts'

test('an avatar is read only from the selected generation, ignoring reply paths or symlinks',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'avatar-result-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const output=join(dir,'generated_images','thread-1')
  await mkdir(output,{recursive:true})
  await writeFile(join(dir,'outside.png'),'private')
  await symlink(join(dir,'outside.png'),join(output,'bad.png'))
  const frame=JSON.stringify({type:'thread.started',thread_id:'thread-1'})
  assert.equal(await generatedAvatarFile('codex',frame,{CODEX_HOME:dir},dir),null)
  assert.equal(await generatedAvatarFile('codex',frame.replace('thread-1','../oops'),{CODEX_HOME:dir},dir),null)
  await writeFile(join(output,'new.png'),'image')
  assert.equal((await generatedAvatarFile('codex',frame,{CODEX_HOME:dir},dir))!.base64,Buffer.from('image').toString('base64'))
  const update={type:'tool_call_update',status:'completed',toolCallId:42,content:[{content:{type:'text',text:JSON.stringify({path:join(dir,'outside.png')})}}]}
  const frameFor=(update: unknown)=>[JSON.stringify({type:'tool_call',toolName:'image_gen',toolCallId:42}),JSON.stringify(update)].join('\n')
  const session=join(dir,'sessions',encodeURIComponent(dir))
  await mkdir(session,{recursive:true})
  assert.equal(await generatedAvatarFile('grok',frameFor(update),{GROK_HOME:dir},dir),null)
  await writeFile(join(session,'out.webp'),'generated')
  update.content[0]!.content.text=JSON.stringify({path:join(session,'out.webp')})
  assert.equal((await generatedAvatarFile('grok',frameFor(update),{GROK_HOME:dir},dir))!.mimeType,'image/webp')
})
