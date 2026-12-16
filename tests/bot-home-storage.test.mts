import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { botHomesRoot, ensureBotHomeDirectory, legacyBotFolder, registeredBotHome, safeBotFolderName } from '../desktop/bot-home-storage.mts'

function profile(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(),'boteam-home-storage-'))
  t.after(() => rmSync(root,{force:true,recursive:true}))
  return root
}

test('uses the production Bot root and isolates each alternate profile', t => {
  const root = profile(t)
  assert.equal(botHomesRoot(root),join(root,'bots'))
  if (process.platform==='darwin')
    assert.equal(botHomesRoot(join(homedir(),'Library/Application Support/BoTeam')),join(homedir(),'.boteam/bots'))
})

test('migrates the entire legacy directory and keeps the original directory identity and path live', t => {
  const root=profile(t), bot={id:'one',name:'研发 cc'}
  const old=legacyBotFolder(root,bot.id)
  mkdirSync(join(old,'work'),{recursive:true})
  writeFileSync(join(old,'work','notes.txt'),'existing work')
  const inode=lstatSync(old).ino
  const {homePath,folder}=ensureBotHomeDirectory(root,bot)
  assert.equal(folder,'研发 cc')
  assert.equal(homePath,join(root,'bots',folder))
  assert.equal(lstatSync(homePath).ino,inode)
  assert.equal(readlinkSync(old),join(realpathSync.native(dirname(homePath)), folder))
  assert.equal(readFileSync(join(homePath,'work','notes.txt'),'utf8'),'existing work')
  writeFileSync(join(old,'work','notes.txt'),'edited through old thread')
  assert.equal(readFileSync(join(homePath,'work','notes.txt'),'utf8'),'edited through old thread')
  unlinkSync(old) // interrupted after rename, before the compatibility link
  assert.equal(ensureBotHomeDirectory(root,{...bot,name:'renamed'},folder).homePath,homePath)
  assert.equal(readlinkSync(old),join(realpathSync.native(dirname(homePath)), folder))
  assert.equal(registeredBotHome(root,bot.id,folder),homePath)
})

test('keeps separate owners for colliding names and leaves operator-created directories alone', t => {
  const root=profile(t), base=botHomesRoot(root)
  mkdirSync(join(base,'Existing'),{recursive:true})
  writeFileSync(join(base,'Existing','operator.txt'),'keep')
  const first=ensureBotHomeDirectory(root,{id:'one',name:'ÉQUIPE'})
  const second=ensureBotHomeDirectory(root,{id:'two',name:'e\u0301quipe'})
  assert.notEqual(first.folder.toLowerCase().normalize(),second.folder.toLowerCase().normalize())
  const third=ensureBotHomeDirectory(root,{id:'three',name:'Existing'},'Existing')
  assert.notEqual(third.folder,'Existing')
  assert.equal(readFileSync(join(base,'Existing','operator.txt'),'utf8'),'keep')
  assert.notEqual(ensureBotHomeDirectory(root,{id:'other',name:'Held'},null,['held']).folder,'Held')
  assert.equal(registeredBotHome(root,'unknown','Existing'),null)
  assert.equal(dirname(ensureBotHomeDirectory(root,{id:'five',name:'../../escape:?' }).homePath),base)
  assert.ok(!['','..','.','CON'].includes(safeBotFolderName('CON')))
  assert.ok(Buffer.byteLength(safeBotFolderName('🐳'.repeat(250)))<230)
})

test('refuses forged aliases, symlinked directory roots, and replaced owned directories', t => {
  const root=profile(t), bot={id:'one',name:'cc'}
  const {homePath,folder,legacyPath}=ensureBotHomeDirectory(root,bot)
  const outside=join(root,'outside')
  mkdirSync(outside);writeFileSync(join(outside,'precious'),'intact')
  unlinkSync(legacyPath);symlinkSync(outside,legacyPath)
  assert.throws(()=>ensureBotHomeDirectory(root,bot,folder))
  assert.equal(readFileSync(join(outside,'precious'),'utf8'),'intact')
  unlinkSync(legacyPath)
  renameSync(homePath,join(root,'original'))
  mkdirSync(homePath)
  assert.throws(()=>ensureBotHomeDirectory(root,bot,folder))
  assert.throws(()=>registeredBotHome(root,bot.id,folder))
  const newRoot=profile(t)
  symlinkSync(outside,join(newRoot,'bots'))
  assert.throws(()=>ensureBotHomeDirectory(newRoot,{id:'two',name:'x'}))
})

test('restores a logical legacy backup into a free folder despite a colliding unmanaged directory', t => {
  const root=profile(t), bot={id:'restore-id',name:'Rook'}
  mkdirSync(join(root,'bots','Rook'),{recursive:true})
  const old=legacyBotFolder(root,bot.id)
  mkdirSync(old,{recursive:true});writeFileSync(join(old,'custom.md'),'from archive')
  const next=ensureBotHomeDirectory(root,bot,'Rook')
  assert.notEqual(next.folder,'Rook')
  assert.equal(readFileSync(join(next.homePath,'custom.md'),'utf8'),'from archive')
  assert.equal(ensureBotHomeDirectory(root,bot).folder,next.folder)
})

test('recognizes the same managed directories through an equivalent profile path', t => {
  const root = profile(t)
  const alias = join(profile(t), 'alias-profile')
  symlinkSync(root, alias, 'dir')
  const bot = { id: 'alpha', name: 'Café' }
  const saved = ensureBotHomeDirectory(alias, bot)
  const legacy = legacyBotFolder(root, bot.id)
  // Existing installations may point through the operating system's alternate
  // spelling of the same profile path (e.g. /var and /private/var).
  unlinkSync(legacy)
  symlinkSync(saved.homePath, legacy, 'dir')
  const registered = registeredBotHome(root, bot.id, saved.folder)
  assert.equal(lstatSync(registered!).ino, lstatSync(saved.homePath).ino)
  assert.equal(ensureBotHomeDirectory(root, bot).folder, saved.folder)
})

test('concurrent first opens bind a single home even while a display name is changing', async t => {
  const { execFile } = await import('node:child_process')
  const { promisify } = await import('node:util')
  const exec = promisify(execFile)
  const root = profile(t)
  const url = new URL('../desktop/bot-home-storage.mts', import.meta.url).href
  const script = 'const { ensureBotHomeDirectory } = await import(process.argv[1]);' +
    'console.log(ensureBotHomeDirectory(process.argv[2], {id:"concurrent", name:process.argv[3]}).folder)'
  const runs = Array.from({length: 6}, (_, i) =>
    exec(process.execPath, ['--input-type=module', '-e', script, url, root, i % 2 ? 'Worker' : 'New Worker']))
  const opened = await Promise.all(runs)
  assert.equal(new Set(opened.map(result => result.stdout.trim())).size, 1)
})
