import { execFile } from 'node:child_process'
import { lstat, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, extname, isAbsolute, join, normalize } from 'node:path'
import { promisify } from 'node:util'
import { chatOpenTargets, openChatDirectory } from './chat-open-targets.mts'

const runCommand = promisify(execFile)
type Editor = [id: string, label: string, name?: string]
interface AppTarget { id: string; label: string; bundle?: string }
interface TargetOptions {
  platform?: NodeJS.Platform
  run?: typeof runCommand
  hasBundle?: (path: string) => Promise<boolean>
  nativeImage?: typeof Electron.nativeImage
  app?: Electron.App
  line?: number | null
  column?: number | null
}
const nativeTypes = new Map<string, string[]>()
function prefer(extensions: string,...bundleIds: string[]) {
  for (const ext of extensions.split(' ')) nativeTypes.set(ext,bundleIds)
}
prefer('pdf png jpg jpeg gif bmp tif tiff ico webp heic heif avif','com.apple.Preview')
prefer('mov mp4 m4v avi mkv webm mpg mpeg mp3 wav m4a aac aiff aif flac caf ogg opus','com.apple.QuickTimePlayerX')
prefer('zip tar gz tgz bz2 tbz xz txz 7z rar','com.apple.archiveutility')
prefer('doc docx','com.microsoft.Word','com.apple.iWork.Pages')
prefer('xls xlsm xlsx csv','com.microsoft.Excel','com.apple.iWork.Numbers')
prefer('ppt pptx','com.microsoft.Powerpoint','com.apple.iWork.Keynote')
prefer('key','com.apple.iWork.Keynote')
prefer('pages','com.apple.iWork.Pages')
prefer('numbers','com.apple.iWork.Numbers')
prefer('sketch','com.bohemiancoding.sketch3')
prefer('fig','com.figma.Desktop')
prefer('psd','com.adobe.Photoshop')
prefer('ai','com.adobe.illustrator')
prefer('indd','com.adobe.InDesign')
prefer('xd','com.adobe.xd')
prefer('html htm')

const editors: Editor[] = [
  ['vscode','VS Code','Visual Studio Code'], ['vscode-insiders','VS Code Insiders','Visual Studio Code - Insiders'],
  ['cursor','Cursor'], ['windsurf','Windsurf'], ['bbedit','BBEdit'], ['emacs','Emacs'],
  ['sublime','Sublime Text'], ['zed','Zed'],
]
const ides: Editor[] = [
  ['xcode','Xcode'], ['android-studio','Android Studio'], ['intellij','IntelliJ IDEA'],
  ['rider','Rider'], ['webstorm','WebStorm'], ['pycharm','PyCharm'], ['goland','GoLand'],
  ['clion','CLion'], ['phpstorm','PhpStorm'], ['rubymine','RubyMine'], ['rustrover','RustRover'],
]
const finder = {id:'finder',label:'Finder',bundle:'/System/Library/CoreServices/Finder.app'}
const terminal = {id:'terminal',label:'Terminal',bundle:'/System/Applications/Utilities/Terminal.app'}
const defaultApp = {id:'default',label:'Default app'}
const appDirs = ['/Applications', join(homedir(),'Applications')]

// Query Launch Services without opening the document. No path is ever interpolated
// into executable source. For HTML ask for actual browsers, not source editors.
const handlersScript = `
ObjC.import('AppKit')
function run(args) {
  const ws = $.NSWorkspace.sharedWorkspace
  const file = $.NSURL.fileURLWithPath(args[0])
  const browser = args[1] === 'browser'
  const url = browser ? $.NSURL.URLWithString('https://example.com/') : file
  const handlers = ws.URLsForApplicationsToOpenURL(file)
  const browsers = browser && ws.URLsForApplicationsToOpenURL(url)
  const primary = ObjC.unwrap(ws.URLForApplicationToOpenURL(url).path)
  const apps = []
  for (let i=0; i<handlers.count; i++) {
    const item = handlers.objectAtIndex(i)
    if (browser && !browsers.containsObject(item)) continue
    const path = ObjC.unwrap(item.path)
    const id = ObjC.unwrap($.NSBundle.bundleWithURL(item).bundleIdentifier)
    const label = ObjC.unwrap($.NSFileManager.defaultManager.displayNameAtPath(item.path))
    apps.push({id,path,label,isDefault:path===primary})
  }
  return JSON.stringify(apps)
}`
async function nativeApplications(path: string,ext: string,run: typeof runCommand) {
  const browser = ext === 'html' || ext === 'htm'
  const {stdout} = await run('/usr/bin/osascript',['-l','JavaScript','-e',handlersScript,path,browser?'browser':'file'],
    {encoding:'utf8',timeout:2500,maxBuffer:256*1024})
  const priority = nativeTypes.get(ext) || []
  const installed = new Map<string, AppTarget & {rank:number}>()
  const roots = [...appDirs,'/System/Applications','/System/Library/CoreServices',
    '/System/Volumes/Preboot/Cryptexes/App/System/Applications','/System/Cryptexes/App/System/Applications']
  const apps: {id:string; label:string; path:string; isDefault:boolean}[] = JSON.parse(stdout)
  for (const app of apps) {
    if (!app.id || app.id === 'local.boteam.desktop' || installed.has(app.id) ||
        !app.path?.endsWith('.app') || normalize(app.path)!==app.path ||
        !roots.some(root=>app.path.startsWith(root+'/'))) continue
    const index = priority.indexOf(app.id)
    const preferDefault = browser || ['pptx','xlsx'].includes(ext)
    const rank = preferDefault && app.isDefault ? -1 : index >= 0 ? index : priority.length + (app.isDefault ? 0 : 1)
    installed.set(app.id,{id:'native:'+app.id,label:(app.label || basename(app.path)).replace(/\.app$/i,''),bundle:app.path,rank})
  }
  return [...installed.values()].sort((a,b)=>a.rank-b.rank).slice(0,5)
}

async function installedEditors(candidates: Editor[],hasBundle: NonNullable<TargetOptions['hasBundle']>) {
  const entries = await Promise.all(candidates.map(async ([id,label,name=label])=>{
    for (const root of appDirs) {
      const bundle = join(root,name+'.app')
      if (await hasBundle(bundle)) return {id,label,bundle}
    }
    return undefined
  }))
  return entries.filter(entry => entry !== undefined)
}

async function resolveTargets(path: string,{platform=process.platform,run=runCommand,
  hasBundle=file=>stat(file).then(info=>info.isDirectory(),()=>false)}: TargetOptions={}): Promise<AppTarget[]> {
  if (typeof path!=='string' || !isAbsolute(path) || path.includes('\0')) throw new Error('文件路径无效。')
  const info = await lstat(path)
  if (!info.isDirectory() && !info.isFile()) throw new Error('请选择普通文件或目录。')
  const directory = info.isDirectory()
  const ext = extname(path).slice(1).toLowerCase()
  const native = !directory && nativeTypes.has(ext)
  // Never hand an arbitrary script, application bundle or executable to a shell.
  const allowDefault = directory || (native || /^(?:txt|md|mdx|markdown|rtf|json|yaml|yml|toml|xml|css|tsx?|jsx|svg|log|tex|rst|sql|vue|ini|conf|swift|rs|go|java|c|h|cpp|hpp|cs|kt)$/.test(ext)) && !(info.mode & 0o111)
  const system = allowDefault ? [defaultApp] : []
  if (platform!=='darwin') {
    const choices = await chatOpenTargets()
    return [...system,...choices.filter(t=>t.id==='finder' || t.id==='terminal' || directory)]
  }
  if (native) {
    const apps = await nativeApplications(path,ext,run).catch(()=>[])
    return apps.length ? apps : [...system,finder]
  }
  const [primary,extra] = await Promise.all([installedEditors(editors,hasBundle),installedEditors(ides,hasBundle)])
  return [...primary,...system,finder,terminal,...extra]
}

// Electron's getFileIcon can return the same generic application icon for
// every .app. Ask AppKit for each bundle's actual artwork, including icons
// supplied by asset catalogs, and draw at 2x without decoding large TIFFs.
const iconsScript = `
ObjC.import('AppKit')
function run(args) {
  const ws = $.NSWorkspace.sharedWorkspace
  const file = args.shift()
  return JSON.stringify(args.map(bundle => {
    try {
      if (!bundle) {
        const handler = ws.URLForApplicationToOpenURL($.NSURL.fileURLWithPath(file))
        bundle = ObjC.unwrap(handler.path)
      }
      if (!bundle) return null
      const icon = ws.iconForFile(bundle)
      const bitmap = $.NSBitmapImageRep.alloc
        .initWithBitmapDataPlanesPixelsWidePixelsHighBitsPerSampleSamplesPerPixelHasAlphaIsPlanarColorSpaceNameBytesPerRowBitsPerPixel(
          null, 32, 32, 8, 4, true, false, $.NSDeviceRGBColorSpace, 0, 0)
      $.NSGraphicsContext.saveGraphicsState
      try {
        $.NSGraphicsContext.setCurrentContext($.NSGraphicsContext.graphicsContextWithBitmapImageRep(bitmap))
        icon.drawInRectFromRectOperationFraction($.NSMakeRect(0, 0, 32, 32),
          $.NSMakeRect(0, 0, icon.size.width, icon.size.height), $.NSCompositeSourceOver, 1)
      } finally {
        $.NSGraphicsContext.restoreGraphicsState
      }
      const png = bitmap.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $.NSDictionary.dictionary)
      return ObjC.unwrap(png.base64EncodedStringWithOptions(0))
    } catch { return null }
  }))
}`

type Icon = Electron.NativeImage | undefined
const iconCaches = new WeakMap<typeof Electron.nativeImage, Map<string, {icon: Promise<Icon>; expires:number}>>()
async function macMenuIcons(path: string, targets: AppTarget[], nativeImage: typeof Electron.nativeImage, run = runCommand) {
  let cache = iconCaches.get(nativeImage)
  if (!cache) iconCaches.set(nativeImage, cache = new Map())
  // A file can have its own default application irrespective of its extension.
  const requests = targets.map(({bundle}) => ({ key: bundle ?? 'default:' + path, bundle: bundle ?? '' }))
  const now = Date.now()
  const missing = requests.filter(({key}) => (cache.get(key)?.expires ?? 0) <= now)
  if (missing.length) {
    const batch: Promise<(string | null)[]> = run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', iconsScript, path, ...missing.map(t => t.bundle)],
      {encoding:'utf8', timeout:2500, maxBuffer:256*1024}).then(({stdout}) => JSON.parse(stdout))
    for (const [i, {key}] of missing.entries()) {
      const icon = batch.then(pngs => {
        if (!pngs[i]) return
        const image = nativeImage.createFromBuffer(Buffer.from(pngs[i], 'base64'), {scaleFactor:2})
        if (image.isEmpty?.()) return
        image.setTemplateImage?.(false)
        return image
      }).catch(() => undefined)
      cache.set(key, {icon, expires:now + 5 * 60_000})
      icon.then(value => {
        if (!value && cache.get(key)?.icon === icon) cache.delete(key)
      })
    }
  }
  const icons = requests.map(({key}) => cache.get(key)?.icon)
  while (cache.size > 128) cache.delete(cache.keys().next().value!)
  return Promise.all(icons)
}

// The renderer receives neither application paths nor launch commands.
export async function fileOpenTargets(path: string,options: TargetOptions={}): Promise<{id:string; label:string; icon?:Electron.NativeImage}[]> {
  const targets = await resolveTargets(path,options)
  const macIcons = (options.platform ?? process.platform) === 'darwin' && options.nativeImage
    ? await macMenuIcons(path,targets,options.nativeImage,options.run) : []
  return Promise.all(targets.map(async ({id,label,bundle},i)=>{
    let icon = macIcons[i]
    if (icon) return {id,label,icon}
    try {
      const image = await options.app?.getFileIcon(bundle ?? path,{size:'normal'})
      if (image && !image.isEmpty?.()) icon = image.resize({width:16,height:16})
    } catch { /* An unavailable icon must not disable a valid opening method. */ }
    return {id,label,...(icon && {icon})}
  }))
}

export async function openFileWithTarget(path: string,targetId: string | null,options: TargetOptions & {shell: Electron.Shell}) {
  // Recompute the allowlist on selection, including when a stale menu is clicked.
  const targets = await resolveTargets(path,options)
  const target = targetId == null ? targets[0] : targets.find(t=>t.id===targetId)
  if (!target) throw new Error('本机未找到所选打开方式。')
  const {shell,run=runCommand,line,column} = options
  const info = await lstat(path)
  if (!info.isDirectory() && !info.isFile()) throw new Error('请选择普通文件或目录。')
  const directory = info.isDirectory()
  if (target.id==='finder' || target.id==='default' && directory && extname(path))
    return shell.showItemInFolder(path)
  if (target.id==='terminal') {
    const folder = directory ? path : dirname(path)
    if (target.bundle) { await run('/usr/bin/open',['-a',target.bundle,folder]); return }
    return openChatDirectory(target.id,folder,shell)
  }
  if (target.id==='default') {
    const error = await shell.openPath(path)
    if (error) throw new Error(error)
    return
  }
  if (target.bundle) {
    if (!directory && line != null && Number.isSafeInteger(line) && line>0 && ['vscode','cursor'].includes(target.id)) {
      const cli = join(target.bundle,'Contents/Resources/app/bin',target.id==='vscode'?'code':'cursor')
      if (await stat(cli).then(s=>s.isFile(),()=>false)) {
        await run(cli,['--goto',path+':'+line+':'+(column != null && Number.isSafeInteger(column) && column>0 ? column : 1)])
        return
      }
    }
    await run('/usr/bin/open',['-a',target.bundle,path])
    return
  }
  return openChatDirectory(target.id,path,shell)
}
