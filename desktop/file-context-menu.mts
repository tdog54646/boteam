import type { WorkspacePanel, ResolvedFile } from './workspace-panel.mts'
import type { PluginFileOpen } from '../shared/contracts/plugins.mts'
import type { CommandArgs, CommandResult } from '../shared/ipc.mts'
import type { BrowserWindow } from 'electron'
import { randomUUID } from 'node:crypto'
import { constants, type Stats } from 'node:fs'
import { lstat, open, rename, unlink, type FileHandle } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { fileOpenTargets, openFileWithTarget } from './file-open-targets.mts'
import { classifyPreviewFile, CODEX_TEXT_SAMPLE_LIMIT, CODEX_PREVIEW_FILE_LIMIT } from '../shared/file-preview-rules.mts'

type MenuHost = Pick<typeof import('electron'), 'Menu' | 'dialog' | 'clipboard' | 'shell' | 'app' | 'nativeImage' | 'ClipboardItem'> & {
  fileOpenTargets?: typeof fileOpenTargets
  openFileWithTarget?: typeof openFileWithTarget
}
function copyKind({absolute, size, isDirectory}: ResolvedFile) {
  if (isDirectory) return null
  const spec = classifyPreviewFile(absolute)
  if (spec.previewKind === 'image') return size <= CODEX_PREVIEW_FILE_LIMIT ? 'image' : null
  if (['audio','video','binary','docx','pptx','pdf'].includes(spec.previewKind) ||
      (spec.previewKind === 'spreadsheet' && !spec.language)) return null
  return size <= CODEX_TEXT_SAMPLE_LIMIT ? 'text' : null
}

async function readSource(path: string, action: (source: FileHandle, info: Stats) => Promise<void>) {
  const source = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await source.stat()
    if (!info.isFile()) throw new Error('请选择普通文件。')
    await action(source, info)
  } finally { await source.close() }
}

async function saveCopy(path: string, destination: string) {
  await readSource(path, async (source, info) => {
    const previous = await lstat(destination).catch(error => {
      if (error.code !== 'ENOENT') throw error
    })
    if (previous && (!previous.isFile() || (previous.dev === info.dev && previous.ino === info.ino)))
      throw new Error('请选择与原文件不同的普通文件。')
    // Do not truncate an existing destination or follow its symlink during a long copy.
    const temp = join(dirname(destination), '.boteam-' + randomUUID())
    const output = await open(temp, 'wx', 0o600)
    try {
      await pipeline(source.createReadStream(), output.createWriteStream())
      await rename(temp, destination)
    } finally {
      await output.close()
      await unlink(temp).catch(() => {})
    }
  })
}

async function copyContents(path: string, {clipboard, nativeImage, ClipboardItem}: MenuHost) {
  await readSource(path, async (source, {size}) => {
    const kind = copyKind({absolute:path, size, isDirectory:false})
    if (!kind) throw new Error('此文件无法复制内容。')
    const bytes = Buffer.alloc(size)
    let offset = 0
    while (offset < size) {
      const {bytesRead} = await source.read(bytes, offset, size - offset)
      if (!bytesRead) throw new Error('文件已更改，请重试。')
      offset += bytesRead
    }
    if (kind === 'image') {
      const image = nativeImage.createFromBuffer(bytes)
      if (image.isEmpty()) throw new Error('无法复制此图片。')
      const png = new Blob([new Uint8Array(image.toPNG())], {type:'image/png'})
      return clipboard.write([new ClipboardItem({'image/png': png})])
    }
    if (bytes.includes(0)) throw new Error('无法将此文件复制为文本。')
    await clipboard.writeText(new TextDecoder('utf-8', {fatal:true}).decode(bytes))
  })
}

export async function showFileMenu(panel: WorkspacePanel, window: BrowserWindow, payload: CommandArgs<'panelFileMenu'>,
  services: MenuHost, pluginTargets?: (file:ResolvedFile)=>{label:string;document?:boolean;open:()=>PluginFileOpen}[]) {
  const {Menu, dialog, clipboard, shell, app} = services
  const tr = (zh: string, en: string) => payload.language === 'en' ? en : zh
  const file = await panel.resolveFileTarget(payload)
  const {absolute, isDirectory} = file
  const options = {app, shell, nativeImage:services.nativeImage, isDirectory, line:payload.line, column:payload.column}
  const targets = await (services.fileOpenTargets ?? fileOpenTargets)(absolute, options)
  const reveal = () => shell.showItemInFolder(absolute)
  const validate = async () => {
    const current = await panel.resolveFileTarget(payload)
    if (current.absolute !== absolute || current.isDirectory !== isDirectory)
      throw new Error(tr('文件位置已更改，请重试。', 'The file location changed. Try again.'))
  }
  async function saveAs() {
    const result = await dialog.showSaveDialog(window, {defaultPath:basename(absolute)})
    if (result.canceled || !result.filePath) return
    await validate()
    await saveCopy(absolute, result.filePath)
  }
  if (window.isDestroyed?.()) return null
  const plugins = pluginTargets?.(file) ?? []
  return new Promise<CommandResult<'panelFileMenu'>>((resolve, reject) => {
    let selected = false
    const click = (action: () => void | 'preview' | PluginFileOpen | Promise<void>) => () => {
      selected = true
      validate().then(action).then(resolve, reject)
    }
    const submenu = targets.map(({id,label,icon}) => ({
      label, ...(icon && {icon}), click:click(() =>
        (services.openFileWithTarget ?? openFileWithTarget)(absolute, id, options)),
    }))
    const first = submenu[0]
    const menu = Menu.buildFromTemplate([
      {label:tr('打开文件','Open File'), click:click(isDirectory ? reveal : () => 'preview')},
      ...(first ? [
        {...first, label:tr('在 ' + first.label + ' 中打开', 'Open in ' + first.label)},
        {label:tr('打开方式','Open With'), submenu},
      ] : []),
      ...[true,false].flatMap(document=>{
        const targets=plugins.filter(target=>!!target.document===document)
        return targets.length?[{
          label:document?tr('用插件打开','Open with Plugin'):tr('用插件打开副本','Open a Copy in Plugin'),
          submenu:targets.map(({label,open})=>({label,click:click(open)})),
        }]:[]
      }),
      {type:'separator'},
      {label:tr('另存为…','Save As…'), enabled:!isDirectory, click:click(saveAs)},
      {label:tr('复制路径','Copy Path'), click:click(() => clipboard.writeText(absolute))},
      {label:tr('复制文件内容','Copy File Contents'), enabled:Boolean(copyKind(file)), click:click(() => copyContents(absolute, services))},
      {label:process.platform === 'darwin' ? tr('在 Finder 中显示','Show in Finder') : tr('在文件夹中显示','Show in Folder'), click:click(reveal)},
    ])
    // Native dismissal may run just before the menu item's click handler.
    const {x, y} = payload
    const position = x != null && y != null && Number.isSafeInteger(x) && Number.isSafeInteger(y) && x >= 0 && y >= 0 && x < 65536 && y < 65536 ? {x,y} : {}
    menu.popup({window, ...position, callback:() => setImmediate(() => { if (!selected) resolve(null) })})
  })
}
