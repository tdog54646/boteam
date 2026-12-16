// Run after npm run build. Uses the application's real renderer, IPC, version probe and updater.
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { expect, type ElectronApplication, type Page } from '@playwright/test'
import { launchCredentialFixture } from './isolated-credential-storage.mts'

const root = await realpath(await mkdtemp(join(tmpdir(), 'boteam-update-availability-')))
const home = join(root, 'home')
const profile = join(root, 'profile')
const cli = join(home, '.local', 'bin', 'claude')
const release = join(root, 'published')
const installed = join(root, 'installed')
const updaterGate = join(root, 'continue')
const launchScript = join(root, 'main.mjs')
const source = (name: string) => new URL('../dist/desktop/' + name, import.meta.url).href
let app!: ElectronApplication | null, page!: Page
const errors: string[] = []

async function setup() {
  await mkdir(join(home,'.local','bin'),{recursive:true})
  await mkdir(profile)
  await writeFile(installed,'2.1.0')
  await writeFile(release,'2.1.0')
  // No model command or installer can run in this executable.
  const script = `#!${process.execPath}
const {existsSync,readFileSync,writeFileSync,appendFileSync} = require('node:fs')
const {setTimeout:sleep} = require('node:timers/promises')
const arg = process.argv[2]
if (arg === '--version') {
  console.log(readFileSync(${JSON.stringify(installed)},'utf8').trim() + ' (Claude Code)')
} else if (arg === 'update') {
  ;(async () => {
    appendFileSync(${JSON.stringify(join(root,'attempts'))},'update\\n')
    console.log('fixture updater started')
    for (let i=0; !existsSync(${JSON.stringify(updaterGate)}); i++) {
      if (i >= 600) throw new Error('timed out waiting for fixture')
      await sleep(50)
    }
    const mode = readFileSync(${JSON.stringify(updaterGate)},'utf8').trim()
    if (mode === 'fail') process.exitCode = 7
    else if (mode === 'install') writeFileSync(${JSON.stringify(installed)},readFileSync(${JSON.stringify(release)}))
    else if (mode !== 'no-change') throw new Error('unknown fixture outcome')
  })().catch(error => { console.error(error.message); process.exitCode = 1 })
} else { console.error('Unexpected fixture command'); process.exitCode = 9 }
`
  await writeFile(cli,script,{mode:0o700})
  // Install the two test boundaries before importing the actual desktop entry point.
  // System CLI discovery cannot return an executable outside this temporary home.
  await writeFile(launchScript, `
import {readFile,appendFile} from 'node:fs/promises'
import {setTimeout as delay} from 'node:timers/promises'
import {Accounts} from ${JSON.stringify(source('accounts.mjs'))}
Accounts.prototype.locateSystem = async provider => ({
  bin:['claude','claude-agent-teams'].includes(provider) ? ${JSON.stringify(cli)} : null,
  source:${JSON.stringify(home)}
})
globalThis.fetch = async (input) => {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url)
  if (url.hostname !== 'downloads.claude.ai' || !/^\\/claude-code-releases\\/(stable|latest)$/.test(url.pathname))
    throw new Error('Unexpected release request')
  await appendFile(${JSON.stringify(join(root,'requests'))}, url.pathname + '\\n')
  let version
  for (let attempt=0; attempt<200; attempt++) {
    version = (await readFile(${JSON.stringify(release)},'utf8')).trim()
    if (version !== 'hold') break
    await delay(40)
  }
  return version === 'offline' ? new Response('',{status:503}) : new Response(version + '\\n')
}
await import(${JSON.stringify(source('main.mjs'))})
`)
}

async function launch() {
  const env: Record<string, string> = {HOME:home, USERPROFILE:home, PATH:[join(home,'.local','bin'),'/usr/bin','/bin'].join(delimiter)}
  for (const name of ['LANG','LC_ALL','DISPLAY','WAYLAND_DISPLAY','XDG_RUNTIME_DIR','TMPDIR','SystemRoot'])
    if (process.env[name]) env[name] = process.env[name]
  app = await launchCredentialFixture(profile, { args: [launchScript], env })
  page = await app.firstWindow()
  page.on('pageerror', error => errors.push(error.message))
  const window = await app.browserWindow(page)
  try { await window.evaluate(window => {window.webContents.setBackgroundThrottling(false); window.hide()}) }
  finally { await window.dispose() }
  await page.getByRole('button',{name:'设置',exact:true}).click()
  await openAgents()
}

async function openAgents() {
  await page.getByRole('navigation',{name:'设置分类'}).getByRole('button',{name:'代理',exact:true}).click()
  await expect(page.getByRole('heading',{name:'代理',exact:true,level:1})).toBeVisible()
}
const row = (provider: string) => page.locator('[data-provider="' + provider + '"].agent-config-row')
const providers = ['claude','claude-agent-teams']
const button = (provider: string) => row(provider).getByRole('button',{name:/^(更新|重试更新)$/})
const snapshot = () => page.evaluate(() => window.boteam.invoke('snapshot'))
const version = async () => (await snapshot()).agentVersions?.claude
async function settled(available: boolean | null) {
  await expect.poll(async () => {
    const entry = await version()
    return entry?.checking === false ? entry.available : 'pending'
  },{timeout:15_000}).toEqual(available)
  for (const id of providers) {
    await expect(row(id)).toBeVisible()
    if (available) await expect(button(id)).toBeEnabled()
    else await expect(button(id)).toHaveCount(0)
  }
}
async function requests() {
  return (await readFile(join(root,'requests'),'utf8').catch(()=> '')).trim().split('\n').filter(Boolean).length
}
async function refresh(published: string,available: boolean) {
  const before = await requests()
  await writeFile(release,published)
  await page.getByRole('button',{name:'刷新',exact:true}).click()
  await expect.poll(requests,{timeout:15_000}).toBeGreaterThan(before)
  await settled(available)
  if (available !== null) await expect.poll(async () => (await version())?.latest).toBe(published)
}
const attempts = async () => (await readFile(join(root,'attempts'),'utf8').catch(()=> '')).split('\n').filter(Boolean)
async function runUpdate(provider: string, outcome: string) {
  const count = (await attempts()).length
  await rm(updaterGate,{force:true})
  await button(provider).click()
  for (const id of providers) {
    await expect(row(id).getByRole('status')).toHaveText('更新中')
    await expect(button(id)).toHaveCount(0)
  }
  await expect.poll(async () => (await attempts()).length).toBe(count + 1)
  const before = await requests()
  await writeFile(updaterGate,outcome)
  await expect.poll(async () => (await snapshot()).agentUpdates?.claude?.status,{timeout:15_000})
    .toBe(outcome === 'fail' ? 'failed' : 'success')
  await expect.poll(requests,{timeout:15_000}).toBeGreaterThan(before)
  for (const id of providers) await expect(row(id).getByRole('status')).toHaveCount(0)
}

try {
  await setup()
  await launch()
  await settled(false)
  await expect.poll(async () => (await version())!.installed).toBe('2.1.0')
  await assert.rejects(page.evaluate(() => window.boteam.invoke('manageAgentInstallation',
    {provider:'claude', action:'update'})),/未检测到|版本/)
  assert.deepEqual(await attempts(),[])
  await refresh('2.2.0',true)
  const beforeHold = await requests()
  await writeFile(release,'hold')
  await page.getByRole('button',{name:'刷新',exact:true}).click()
  await expect.poll(requests).toBeGreaterThan(beforeHold)
  await expect.poll(async () => (await version())!.checking).toBe(true)
  for (const provider of providers) await expect(button(provider)).toHaveCount(0)
  await writeFile(release,'offline')
  await settled(null)
  await refresh('2.2.0',true)
  await runUpdate('claude-agent-teams','no-change')
  await settled(true)
  await runUpdate('claude','fail')
  await settled(true)
  for (const id of providers) await expect(button(id)).toHaveText('重试更新')
  await writeFile(installed,'2.2.0') // Mimic an update completed by another terminal.
  await refresh('2.2.0',false)
  await row('claude').getByRole('button',{name:/更新日志/}).click()
  await expect(page.getByRole('dialog')).toContainText('fixture updater started')
  await page.keyboard.press('Escape')
  await refresh('2.3.0',true)
  await runUpdate('claude-agent-teams','install')
  await settled(false)
  assert.equal((await readFile(installed,'utf8')).trim(),'2.3.0')
  await page.getByRole('navigation',{name:'设置分类'}).getByRole('button',{name:'常规',exact:true}).click()
  await openAgents()
  await settled(false)
  await app!.close()
  app = null
  await launch()
  await settled(false)
  assert.equal((await snapshot()).agentUpdates?.claude,undefined)
  await refresh('2.4.0',true)
  assert.deepEqual(await attempts(),['update','update','update'])
  assert.deepEqual(errors,[])
  console.log('通过 Electron 验收：两个 Claude 条目的更新可用性、版本未知、共享进度、失败重试、更新未生效、外部更新和新版本发布，以及设置页重进和应用重启。')
} finally {
  await app?.close().catch(()=>{})
  await rm(root,{recursive:true,force:true})
}
