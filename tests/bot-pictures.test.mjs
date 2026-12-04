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
