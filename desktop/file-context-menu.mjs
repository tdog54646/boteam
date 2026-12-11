import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, rename, unlink } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { fileOpenTargets, openFileWithTarget } from './file-open-targets.mjs'
import { classifyPreviewFile, CODEX_TEXT_SAMPLE_LIMIT, CODEX_PREVIEW_FILE_LIMIT } from './file-preview-rules.mjs'

function copyKind({absolute, size, isDirectory}) {
  if (isDirectory) return null
  const spec = classifyPreviewFile(absolute)
  if (spec.previewKind === 'image') return size <= CODEX_PREVIEW_FILE_LIMIT ? 'image' : null
  if (['audio','video','binary','docx','pptx','pdf'].includes(spec.previewKind) ||
      (spec.previewKind === 'spreadsheet' && !spec.language)) return null
  return size <= CODEX_TEXT_SAMPLE_LIMIT ? 'text' : null
}

async function readSource(path, action) {
  const source = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await source.stat()
    if (!info.isFile()) throw new Error('请选择普通文件。')
    await action(source, info)
  } finally { await source.close() }
}

async function saveCopy(path, destination) {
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

async function copyContents(path, {clipboard, nativeImage}) {
  await readSource(path, async (source, {size}) => {
    const kind = copyKind({absolute:path, size})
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
      return clipboard.writeImage(image)
    }
    if (bytes.includes(0)) throw new Error('无法将此文件复制为文本。')
    clipboard.writeText(new TextDecoder('utf-8', {fatal:true}).decode(bytes))
  })
}

export async function showFileMenu(panel, window, payload, services) {
  const {Menu, dialog, clipboard, shell, app} = services
  const tr = (zh, en) => payload.language === 'en' ? en : zh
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
  return new Promise((resolve, reject) => {
    let selected = false
    const click = action => () => {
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
      {type:'separator'},
      {label:tr('另存为…','Save As…'), enabled:!isDirectory, click:click(saveAs)},
      {label:tr('复制路径','Copy Path'), click:click(() => clipboard.writeText(absolute))},
      {label:tr('复制文件内容','Copy File Contents'), enabled:Boolean(copyKind(file)), click:click(() => copyContents(absolute, services))},
      {label:process.platform === 'darwin' ? tr('在 Finder 中显示','Show in Finder') : tr('在文件夹中显示','Show in Folder'), click:click(reveal)},
    ])
    // Native dismissal may run just before the menu item's click handler.
    const {x, y} = payload
    const position = Number.isSafeInteger(x) && Number.isSafeInteger(y) && x >= 0 && y >= 0 && x < 65536 && y < 65536 ? {x,y} : {}
    menu.popup({window, ...position, callback:() => setImmediate(() => { if (!selected) resolve(null) })})
  })
}
