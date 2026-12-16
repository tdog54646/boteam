import type { Payload } from '../shared/ipc.mts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { deflateSync, crc32 } from 'node:zlib'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Workspace } from '../desktop/workspace.mts'
import { avatarOf, botMascot } from '../shared/bot-avatar.mts'

function squarePng() {
  function chunk(type: string,data: Buffer) {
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
  assert.deepEqual(await readFile(join(snap()!.homePath!,'avatar.png')),png)
  await w.handle('botHome',{id})
  await w.handle('editBot',{id,name:'New'})
  assert.equal(snap()!.name,'New')
  assert.equal(JSON.parse(await readFile(join(snap()!.homePath!,'bot.json'),'utf8')).avatar,avatar)
  await w.close(); w=new Workspace({root,adapters:{}})
  assert.equal(snap()!.avatar,avatar)
  assert.equal(await w.handle('botReadPicture',{id,avatar}),'data:image/png;base64,'+png.toString('base64'))
  const path=join(snap()!.homePath!,'avatar.png'), target=join(root,'elsewhere')
  await writeFile(target,'do not overwrite');await rm(path);await symlink(target,path)
  await assert.rejects(w.handle('botFiles',{id}),/头像文件路径/)
  assert.equal(await readFile(target,'utf8'),'do not overwrite')
})

test('backup round-trips mascots, verified picture blobs and earlier picture manifests without restoring local tool trust',async t=>{
  const {DatabaseSync}=await import('node:sqlite')
  const {exportWorkspaceBackup,stageWorkspaceRestore,applyWorkspaceRestore}=await import('../desktop/settings-data.mts')
  const dir=await mkdtemp(join(tmpdir(),'boteam-backup-pictures-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const w=new Workspace({root:join(dir,'source'),adapters:{}})
  const archive=join(dir,'backup.boteam'), png=squarePng(), encoded=png.toString('base64')
  let mascot,upload,original,avatar
  try {
    w.db.run("INSERT INTO accounts(id,provider,identity,info) VALUES('a','codex','fixture',?)",JSON.stringify({status:'ready'}))
    const create=(name: string)=>w.handle('createBot',{name,accountId:'a'})
    mascot=await create('Mascot');upload=await create('Upload');original=await create('Default')
    await w.handle('botSetPicture',{id:mascot,expected:'mascot:'+botMascot(mascot),avatar:'mascot:J1'})
    avatar=await w.handle('botSetPicture',{id:upload,expected:'mascot:'+botMascot(upload),png:encoded})
    w.db.run('INSERT OR REPLACE INTO bot_tool_revisions(botId,revision) VALUES(?,?)',mascot,'local-only')
    await exportWorkspaceBackup(join(dir,'source'),archive)
  } finally {await w.close()}
  const records=new DatabaseSync(archive)
  try {
    assert.equal(records.prepare("SELECT COUNT(*) n FROM records WHERE name='bot_tool_revisions'").get()!.n,0)
    const saved=JSON.parse(records.prepare("SELECT cells FROM records WHERE name='bot_pictures' AND json_extract(cells,'$.botId')=?").get(upload)!.cells as string)
    assert.equal(saved.png,encoded)
    assert.equal(typeof saved.png,'string')
  } finally {records.close()}
  for (const legacy of [false,true]) {
    if (legacy) {
      const old=new DatabaseSync(archive)
      old.prepare("DELETE FROM records WHERE name='bot_pictures'").run()
      old.close()
    }
    const target=join(dir,legacy?'legacy':'current')
    const empty=new Workspace({root:target,adapters:{}}); await empty.close()
    await stageWorkspaceRestore(target,archive)
    await applyWorkspaceRestore(target)
    const restored=new Workspace({root:target,adapters:{}})
    try {
      const byId=new Map(restored.snapshot().bots.map(bot=>[bot.id,bot]))
      assert.equal(avatarOf(byId.get(mascot)),'mascot:J1')
      assert.equal(avatarOf(byId.get(original)),'mascot:'+botMascot(original))
      assert.equal(avatarOf(byId.get(upload)),avatar)
      assert.equal(byId.get(upload)!.avatarRevision,1)
      assert.equal(await restored.handle('botReadPicture',{id:upload,avatar}),'data:image/png;base64,'+encoded)
      await restored.handle('botFiles',{id:upload})
      assert.deepEqual(await readFile(join(byId.get(upload)!.homePath!,'avatar.png')),png)
      assert.equal(restored.db.get("SELECT COUNT(*) n FROM bot_tool_revisions WHERE revision='local-only'")!.n,0)
    } finally {await restored.close()}
    if (!legacy) {
      const bad=new DatabaseSync(archive)
      try {
        const save=bad.prepare("UPDATE records SET cells=json_set(cells,'$.png',?) WHERE name='bot_pictures' AND json_extract(cells,'$.botId')=?")
        save.run(encoded+'=',upload)
        await assert.rejects(stageWorkspaceRestore(target,archive),/PNG|头像/)
        save.run(encoded,upload)
        bad.prepare("UPDATE records SET cells=json_set(cells,'$.avatar',?) WHERE name='bot_pictures' AND json_extract(cells,'$.botId')=?")
          .run('upload:'+'0'.repeat(64),upload)
        await assert.rejects(stageWorkspaceRestore(target,archive),/校验/)
      } finally {bad.close()}
    }
  }
})

test('a generated draft picture is committed with its bot and cannot overwrite a later choice', async t => {
  const root=await mkdtemp(join(tmpdir(),'boteam-picture-draft-'))
  const w=new Workspace({root,adapters:{}})
  t.after(async()=>{await w.close();await rm(root,{recursive:true,force:true})})
  w.db.run("INSERT INTO accounts(id,provider,identity,info) VALUES('a','codex','fixture','{}')")
  const png=squarePng().toString('base64')
  const id=await w.handle('createBot',{name:'Generated',accountId:'a',picture:png})
  const picture=w.db.get('SELECT avatar,revision FROM bot_pictures WHERE botId=?',id)!
  assert.equal(picture.revision,1)
  assert.equal(await w.handle('botReadPicture',{id,avatar:picture.avatar} as Payload<'botReadPicture'>),'data:image/png;base64,'+png)
  await assert.rejects(w.handle('botSetPicture',{id,png,expected:avatarOf({id}),revision:0}),/其他窗口/)
})
