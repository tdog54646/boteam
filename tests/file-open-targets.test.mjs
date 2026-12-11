import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileOpenTargets, openFileWithTarget } from '../desktop/file-open-targets.mjs'

async function fixture(t, name) {
  const folder = await mkdtemp(join(tmpdir(),'boteam-open-file-'))
  t.after(() => rm(folder, {recursive:true,force:true}))
  const path = join(folder,name), directory = name.endsWith('.app') || name === 'folder'
  if (directory) await mkdir(path)
  else await writeFile(path,'sample')
  const launches = [], apps = []
  const options = {
    platform:'darwin', isDirectory:directory,
    hasBundle: async file => ['/Applications/Visual Studio Code.app','/Applications/Xcode.app','/Applications/IntelliJ IDEA.app'].includes(file),
    run: async (command, args) => {
      if (command === '/usr/bin/osascript') {
        assert.ok(args.includes(path))
        return {stdout:JSON.stringify(apps)}
      }
      launches.push([command,...args])
    },
    app:{getFileIcon:async path => ({resize:size => ({path,...size})})},
    shell:{openPath: async file => { launches.push(['open',file]); return '' },showItemInFolder:file => launches.push(['reveal', file])},
  }
  return {path,options,apps,launches}
}

test('source, Markdown and application bundles use installed editors and never launch the package',async t => {
  for (const name of ['中文 file.tsx','README.md','BoTeam.app','folder']) {
    const {path,options,launches} = await fixture(t,name)
    const list = await fileOpenTargets(path,options)
    assert.deepEqual(list.map(item=>item.label),['VS Code','Default app','Finder','Terminal','Xcode','IntelliJ IDEA'])
    assert.equal(list[0].icon.width,16)
    assert.deepEqual(launches,[])
    await openFileWithTarget(path,undefined,options)
    assert.deepEqual(launches[0],['/usr/bin/open','-a','/Applications/Visual Studio Code.app',path])
    if (name.endsWith('.app')) {
      await openFileWithTarget(path,'default',options)
      assert.deepEqual(launches[1],['reveal',path])
    }
  }
})

test('native targets depend on the file type and default to the first available handler',async t => {
  for (const [name, id, label] of [['movie.MP4','com.apple.QuickTimePlayerX','QuickTime Player'],['report.pdf','com.apple.Preview','Preview'],
    ['photo.png','com.apple.Preview','Preview'],['notes.docx','com.microsoft.Word','Microsoft Word'],['budget.csv','com.microsoft.Excel','Microsoft Excel'],
    ['slides.pptx','com.microsoft.Powerpoint','Microsoft PowerPoint'],['mock.sketch','com.bohemiancoding.sketch3','Sketch']]) {
    const {path,options,apps,launches} = await fixture(t,name)
    apps.push({id:'com.test.viewer',path:'/Applications/Viewer.app',label:'Other'},
      {id,path:'/Applications/'+label+'.app',label}, {id,path:'/Applications/Duplicate.app',label},
      {id:'com.test.bogus',path:'/tmp/untrusted.app',label:'Untrusted'})
    const list = await fileOpenTargets(path,options)
    assert.deepEqual(list.map(item=>item.label),[label,'Other'])
    await openFileWithTarget(path,undefined,options)
    assert.deepEqual(launches[0],['/usr/bin/open','-a','/Applications/'+label+'.app',path])
    await assert.rejects(openFileWithTarget(path,'native:com.test.bogus',options))
    apps.splice(0)
    await assert.rejects(openFileWithTarget(path,list[0].id,options))
    assert.equal(launches.length,1)
  }
})

test('Launch Services failures fall back to default viewer and Finder while executable files stay closed',async t => {
  const {path,options,launches} = await fixture(t,'space " and $.jpg')
  options.run = async () => { throw new Error('Unavailable') }
  assert.deepEqual((await fileOpenTargets(path,options)).map(x=>x.id),['default','finder'])
  await openFileWithTarget(path,undefined,options)
  assert.deepEqual(launches,[['open',path]])
  const script = await fixture(t,'evil.command')
  assert.ok(!(await fileOpenTargets(script.path,script.options)).some(x=>x.id==='default'))
  await assert.rejects(openFileWithTarget(script.path,'default',script.options))
  await assert.rejects(openFileWithTarget(script.path,'/bin/sh',script.options))
  const link = join(script.path,'..','fake.png')
  await symlink(script.path,link)
  await assert.rejects(openFileWithTarget(link,undefined,script.options))
  assert.deepEqual(script.launches,[])
})

test('HTML prefers the system browser and preserves names containing flags and shell metacharacters', async t => {
  const {path, options, apps, launches} = await fixture(t, '--args "$(x)"; 中文.html')
  const safari = '/System/Volumes/Preboot/Cryptexes/App/System/Applications/Safari.app'
  apps.push({id:'com.apple.Safari', path:safari, label:'Safari'},
    {id:'com.microsoft.edgemac', path:'/Applications/Microsoft Edge.app', label:'Microsoft Edge', isDefault:true})
  const targets = await fileOpenTargets(path, options)
  assert.deepEqual(targets.map(t => t.label), ['Microsoft Edge','Safari'])
  await openFileWithTarget(path, targets[0].id, options)
  assert.deepEqual(launches, [['/usr/bin/open','-a','/Applications/Microsoft Edge.app',path]])
  await assert.rejects(openFileWithTarget(path, 'native:com.apple.Terminal', options))
  await assert.rejects(openFileWithTarget('relative.html', undefined, options))
})

test('scripts never launch through the OS, and terminal opens only the containing directory', async t => {
  const {path, options, launches} = await fixture(t, 'untrusted.py')
  await assert.rejects(openFileWithTarget(path, 'default', options))
  await openFileWithTarget(path, 'terminal', options)
  assert.deepEqual(launches, [['/usr/bin/open','-a','/System/Applications/Utilities/Terminal.app',join(path,'..')]])
})

test('macOS app icons are looked up together, stay in color and are shared across repeated menu requests', async t => {
  const {path, options} = await fixture(t, 'icon test.md')
  const requests = []
  options.run = async (command, args) => {
    assert.equal(command, '/usr/bin/osascript')
    const [source, ...bundles] = args.slice(4)
    assert.equal(source, path)
    requests.push(bundles)
    return {stdout:JSON.stringify(bundles.map(bundle => Buffer.from(bundle || 'macOS default').toString('base64')))}
  }
  options.nativeImage = {createFromBuffer: (bytes, {scaleFactor}) => ({
    name:bytes.toString(), scaleFactor, isEmpty:() => false,
    setTemplateImage(value) { this.template = value },
  })}
  const [first, second] = await Promise.all([fileOpenTargets(path,options), fileOpenTargets(path,options)])
  assert.deepEqual(requests,[['/Applications/Visual Studio Code.app','','/System/Library/CoreServices/Finder.app',
    '/System/Applications/Utilities/Terminal.app','/Applications/Xcode.app','/Applications/IntelliJ IDEA.app']])
  assert.equal(first[1].icon.name,'macOS default')
  assert.deepEqual(first.map(t=>t.icon.name), second.map(t=>t.icon.name))
  assert.equal(new Set(first.map(t=>t.icon.name)).size,first.length)
  assert.ok(first.every(t=>t.icon.scaleFactor===2 && t.icon.template===false))
  await fileOpenTargets(path,options)
  assert.equal(requests.length,1)
})

test('macOS returns distinct 32-pixel Finder and Terminal artwork', {skip:process.platform !== 'darwin'}, async t => {
  const {path} = await fixture(t, 'NSWorkspace.md')
  const targets = await fileOpenTargets(path, {
    hasBundle:async () => false,
    nativeImage:{createFromBuffer:buffer => ({buffer})},
  })
  const [finder, terminal] = ['finder','terminal'].map(id => targets.find(t => t.id === id).icon.buffer)
  for (const png of [finder,terminal]) {
    assert.equal(png.toString('ascii',1,4), 'PNG')
    assert.equal(png.readUInt32BE(16),32)
    assert.equal(png.readUInt32BE(20),32)
    assert.ok(png.length > 500, 'a blank 32×32 PNG is smaller than 500 bytes')
  }
  assert.notDeepEqual(finder, terminal)
})
