import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { partial } from './fixtures/partial.mts'
import { showFileMenu } from '../desktop/file-context-menu.mts'

interface MenuItem {
  label?: string
  type?: string
  enabled?: boolean
  icon?: object
  submenu: MenuItem[]
  click?: () => void
}
type SelectItem = (items: MenuItem[]) => MenuItem | undefined
interface ClipboardEntry { data: Record<string, Blob> }

async function fixture(t: TestContext, name = 'notes.md', bytes: string | Buffer = '你好\n') {
  const root = await mkdtemp(join(tmpdir(), 'boteam-filemenu-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const absolute = join(root, name), dest = join(root, 'copy')
  await writeFile(absolute, bytes)
  const payload = { chatId:'chat', botId:'guest', path:name, line:9 }
  const calls: (string | [string, string, number])[] = [], targets = [{ id:'first', label:'Editor', icon:{} }, { id:'second', label:'Other' }]
  const panel = { async resolveFileTarget(p: Parameters<import('../desktop/workspace-panel.mts').WorkspacePanel['resolveFileTarget']>[0]) {
    assert.equal(p, payload)
    return { absolute, isDirectory:false, size:Buffer.byteLength(bytes) }
  } }
  const services = {
    items: [] as MenuItem[],
    select: undefined as SelectItem | undefined,
    nativeImage: {} as object,
    ClipboardItem: class {
      data: Record<string, Blob>
      constructor(data: Record<string, Blob>) { this.data = data }
    },
    Menu:{ buildFromTemplate(items: MenuItem[]) {
      return { popup({callback}: {callback: () => void}) {
        services.items = items
        callback() // macOS can dismiss the menu before dispatching the click
        const item = services.select?.(items)
        if (item) { assert.ok(item.click); item.click() }
      } }
    } },
    fileOpenTargets: async (_path: string, _options: {nativeImage: object}) => targets,
    openFileWithTarget: async (path: string, id: string, options: {line: number}) => { calls.push([path,id,options.line]) },
    clipboard:{write: undefined as undefined | ((items: ClipboardEntry[]) => Promise<void>), writeText:(text: string) => calls.push(text)},
    shell:{showItemInFolder:(path: string) => calls.push(path)},
    dialog:{showSaveDialog:async () => ({filePath:dest})},
  }
  const show = (select?: SelectItem) => {
    services.select = select
    // The test implements only the Electron services used by this menu.
    return showFileMenu(partial(panel), partial({}), payload, services as unknown as Parameters<typeof showFileMenu>[3])
  }
  return {show, calls, services, panel, absolute, dest, payload, targets}
}

test('native menu keeps preview separate and uses the first per-file target as its shortcut', async t => {
  const {show, calls, services, absolute, targets} = await fixture(t)
  services.nativeImage = {}
  services.fileOpenTargets = async (_path: string, options) => {
    assert.equal(options.nativeImage, services.nativeImage)
    return targets
  }
  assert.equal(await show(), null)
  assert.deepEqual(services.items.map(i => i.label || i.type),
    ['打开文件','在 Editor 中打开','打开方式','separator','另存为…','复制路径','复制文件内容','在 Finder 中显示'])
  assert.deepEqual(services.items[2]!.submenu.map(i=>i.label), ['Editor','Other'])
  assert.equal(services.items[1]!.icon, targets[0]!.icon)
  assert.equal(await show(items=>items[0]), 'preview')
  assert.deepEqual(calls, [])
  await show(items=>items[1])
  await show(items=>items[2]!.submenu[1])
  await show(items=>items[5])
  await show(items=>items[6])
  await show(items=>items[7])
  assert.deepEqual(calls, [[absolute,'first',9],[absolute,'second',9],absolute,'你好\n',absolute])
})

test('Save As preserves binary bytes, respects cancellation and cannot overwrite through a symlink', async t => {
  const data = Buffer.from([0, 255, 1, 4])
  const {show, services, absolute, dest} = await fixture(t, 'clip.mp4', data)
  await show(items=>items[4])
  assert.equal(services.items[6]!.enabled, false)
  assert.deepEqual(await readFile(dest),data)
  services.dialog.showSaveDialog = async () => ({canceled:true,filePath:dest})
  await writeFile(dest, 'keep')
  await show(items=>items[4])
  assert.equal(await readFile(dest,'utf8'),'keep')
  const alias = dest + '.link'
  await symlink(absolute, alias)
  services.dialog.showSaveDialog = async () => ({filePath:alias})
  await assert.rejects(show(items=>items[4]))
  assert.deepEqual(await readFile(absolute),data)
})

test('actions recheck the authorized file after menu and save dialog, including when the scope changes',async t => {
  const {show, panel, services, calls, dest} = await fixture(t)
  const resolve = panel.resolveFileTarget
  const deny = async () => { throw new Error('scope changed') }
  await assert.rejects(show(items => { panel.resolveFileTarget = deny; return items[1] }), /scope changed/)
  panel.resolveFileTarget = resolve
  services.dialog.showSaveDialog = async () => { panel.resolveFileTarget = deny; return {filePath:dest} }
  await assert.rejects(show(items=>items[4]), /scope changed/)
  await assert.rejects(readFile(dest), {code:'ENOENT'})
  assert.deepEqual(calls, [])
})

test('copying an image writes a PNG ClipboardItem and reports asynchronous failures', async t => {
  const {show, services} = await fixture(t, 'photo.jpg', 'original')
  const png = Buffer.from('decoded png')
  services.nativeImage = {createFromBuffer(bytes: Uint8Array) {
    assert.equal(bytes.toString(), 'original')
    return { isEmpty: () => false, toPNG: () => png }
  }}
  services.clipboard.write = async ([item]) => {
    assert.ok(item instanceof services.ClipboardItem)
    const blob = item.data['image/png']
    assert.ok(blob)
    assert.equal(blob.type, 'image/png')
    assert.deepEqual(Buffer.from(await blob.arrayBuffer()), png)
    throw new Error('clipboard unavailable')
  }
  await assert.rejects(show(items => items[6]), /clipboard unavailable/)
})
