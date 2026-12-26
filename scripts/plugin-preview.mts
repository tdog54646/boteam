// Interactive preview of one exact package in a disposable, offline profile.
// Enabling the package still uses the ordinary desktop permission flow.
import { randomUUID } from 'node:crypto'
import { watch } from 'node:fs'
import { lstat, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { expect, type ElectronApplication } from '@playwright/test'
import { launchCredentialFixture } from './isolated-credential-storage.mts'
import { pluginEnvironment, seedPluginProfile } from './plugin-fixture.mts'
import { packPanel } from './plugin-sources.mts'
import { parsePlugin, readPluginFile } from '../desktop/plugins/manifest.mts'

const {positionals,values}=parseArgs({allowPositionals:true,options:{
  dark:{type:'boolean'},large:{type:'boolean'},en:{type:'boolean'},check:{type:'boolean'},
}})
const [input]=positionals
if (!input || positionals.length!==1)
  throw Error('用法  node scripts/plugin-preview.mts <源码目录或插件文件> [--en] [--dark] [--large] [--check]')
const root=await realpath(await mkdtemp(join(tmpdir(),'boteam-preview-')))
const profile=join(root,'profile'),home=join(root,'home')
const done=Promise.withResolvers<void>()
let app:ElectronApplication | undefined
const stop=()=>done.resolve()
try {
  const pkg=(await lstat(input)).isDirectory()
    ? await packPanel(input,join(root,'preview.json')) : parsePlugin(readPluginFile(input))
  await seedPluginProfile(profile,home,async ws=>{
    const botId=await ws.handle('createBot',{name:'Preview',accountId:'fixture'})
    await ws.handle('botHome',{id:botId})
    const view={documentRevision:1}
    const {previewId,digest}=await ws.plugins.pick(view,{},pkg.bytes)
    ws.plugins.install(view,{previewId,digest,operationId:randomUUID()})
  })
  process.once('SIGINT',stop)
  process.once('SIGTERM',stop)
  app=await launchCredentialFixture(profile,{env:pluginEnvironment(home)})
  app.once('close',stop)
  const page=await app.firstWindow()
  page.once('close',stop)
  await page.evaluate(values=>{
    const key='boteam.user-preferences.v1'
    localStorage.setItem(key,JSON.stringify({theme:values.dark?'dark':'light',fontSize:values.large?'large':'standard',language:values.en?'en':'zh-CN'}))
    window.dispatchEvent(new StorageEvent('storage',{key}))
  },values)
  await page.reload()
  await page.getByRole('button',{name:values.en?'Plugins':'插件',exact:true}).click()
  await page.locator('.plugin-listing').getByRole('button',{name:values.en?'Manage':'管理',exact:true}).click()
  const review=page.locator('.plugin-dialog')
  await expect(review).toContainText(pkg.manifest.version)
  await expect(review).toContainText(pkg.digest)
  console.log('预览已打开，插件尚未启用。',pkg.manifest.id,pkg.manifest.version,pkg.digest)
  if(!values.check) {
    console.log('请在窗口中审核授权，按 Ctrl+C 结束。临时数据将在退出时删除。本机代码仍具有当前用户权限。')
    const watcher=watch(input,{persistent:false})
    watcher.once('change',()=>console.warn('源文件有变化。重新运行预览命令以检查新内容。'))
    watcher.on('error',()=>console.warn('无法继续监视源文件。当前版本仍可预览。'))
    try {await done.promise} finally {watcher.close()}
  }
} finally {
  await app?.close().catch(()=>{})
  process.off('SIGINT',stop)
  process.off('SIGTERM',stop)
  await rm(root,{recursive:true,force:true})
}
