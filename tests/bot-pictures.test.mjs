import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { deflateSync, crc32 } from 'node:zlib'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Workspace } from '../desktop/workspace.mjs'
import { avatarOf, botMascot } from '../shared/bot-avatar.mjs'

function squarePng() {
  function chunk(type,data) {
    const header=Buffer.alloc(8), crc=Buffer.alloc(4)
    header.writeUInt32BE(data.length); header.write(type,4)
    crc.writeUInt32BE(crc32(Buffer.concat([header.subarray(4),data])))
    return Buffer.concat([header,data,crc])
  }
  const image=Buffer.alloc(13)
  image.writeUInt32BE(512); image.writeUInt32BE(512,4); image[8]=8
  return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',image),
    chunk('IDAT',deflateSync(Buffer.alloc(513*512))),chunk('IEND',Buffer.alloc(0))])
}

test('legacy picture stays stable; choosing, uploading and renaming retain the versioned picture after restart', async t => {
  const root=await mkdtemp(join(tmpdir(),'boteam-picture-'))
  let w=new Workspace({root,adapters:{}})
  t.after(async()=>{await w.close();await rm(root,{recursive:true,force:true})})
  w.db.run("INSERT INTO accounts(id,provider,identity,info) VALUES('a','codex','fixture',?)",JSON.stringify({status:'ready'}))
  const id=await w.handle('createBot',{name:'Old',accountId:'a'})
  const snap=() => w.snapshot().bots.find(b=>b.id===id)
  const expected='mascot:'+botMascot(id)
  assert.equal(avatarOf(snap()),expected)
  await w.handle('botSetPicture',{id,expected,avatar:'mascot:J1'})
  await assert.rejects(w.handle('botSetPicture',{id,expected,avatar:'mascot:D1'}),/其他窗口/)
  await assert.rejects(w.handle('botSetPicture',{id,expected:'mascot:J1',png:'aGVsbG8='}),/PNG/)
  await w.handle('botSetPicture',{id,expected:'mascot:J1',revision:1,avatar:'mascot:D1'})
  await w.handle('botSetPicture',{id,expected:'mascot:D1',revision:2,avatar:'mascot:J1'})
  await assert.rejects(w.handle('botSetPicture',{id,expected:'mascot:J1',revision:1,avatar:'mascot:B1'}),/其他窗口/)
  const png=squarePng()
  const avatar=await w.handle('botSetPicture',{id,expected:'mascot:J1',png:png.toString('base64')})
  assert.match(avatar,/^upload:[0-9a-f]{64}$/)
  assert.deepEqual(await readFile(join(snap().homePath,'avatar.png')),png)
  await w.handle('botHome',{id})
  await w.handle('editBot',{id,name:'New'})
  assert.equal(snap().name,'New')
  assert.equal(JSON.parse(await readFile(join(snap().homePath,'bot.json'))).avatar,avatar)
  await w.close(); w=new Workspace({root,adapters:{}})
  assert.equal(snap().avatar,avatar)
  assert.equal(await w.handle('botReadPicture',{id,avatar}),'data:image/png;base64,'+png.toString('base64'))
  const path=join(snap().homePath,'avatar.png'), target=join(root,'elsewhere')
  await writeFile(target,'do not overwrite');await rm(path);await symlink(target,path)
  await assert.rejects(w.handle('botFiles',{id}),/头像文件路径/)
  assert.equal(await readFile(target,'utf8'),'do not overwrite')
})

test('a generated draft picture is committed with its bot and cannot overwrite a later choice', async t => {
  const root=await mkdtemp(join(tmpdir(),'boteam-picture-draft-'))
  const w=new Workspace({root,adapters:{}})
  t.after(async()=>{await w.close();await rm(root,{recursive:true,force:true})})
  w.db.run("INSERT INTO accounts(id,provider,identity,info) VALUES('a','codex','fixture','{}')")
  const png=squarePng().toString('base64')
  const id=await w.handle('createBot',{name:'Generated',accountId:'a',picture:png})
  const picture=w.db.get('SELECT avatar,revision FROM bot_pictures WHERE botId=?',id)
  assert.equal(picture.revision,1)
  assert.equal(await w.handle('botReadPicture',{id,avatar:picture.avatar}),'data:image/png;base64,'+png)
  await assert.rejects(w.handle('botSetPicture',{id,png,expected:avatarOf({id}),revision:0}),/其他窗口/)
})
