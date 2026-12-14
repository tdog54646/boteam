// Production Electron main, command handlers, preload and renderer. Use a
// disposable profile per data set. No timer or benchmark IPC in the product.
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { seed, scenarios, rounded, quantile } from './view-fixtures.mjs'

function stats(values) {
  return { median: rounded(quantile(values, 0.5)), p95: rounded(quantile(values, 0.95)) }
}

async function main() {
  const { app, ipcMain } = await import('electron')
  const { Accounts } = await import('../dist/desktop/accounts.mjs')
  const { Workspace } = await import('../dist/desktop/workspace.mjs')
  Accounts.prototype.locateSystem = async () => null
  const activation = Promise.withResolvers()
  let nativeReadyAt
  app.waitForActiveRead = () => activation.promise
  Workspace.prototype.warmModelCatalogs = function () {
    this.adapters.codex = { options: async () => ({ models: [], defaultModel: '' }) }
    // Keep the real launch-time discovery and application startup. Capture
    // the instant service activation completes, before any test-only probe.
    return Promise.resolve(this.startup).then(() => {
      nativeReadyAt = performance.timeOrigin + performance.now()
    })
  }
  // Instrument the actual handler, including dispatch and validation. Only the
  // synthetic cost probes have large request IDs. Never retain returned data.
  const handle = ipcMain.handle.bind(ipcMain)
  const measurements = [],
    counters = {}
  app.readProbe = () => ({ measurements, counters })
  ipcMain.handle = (channel, listener) => {
    if (channel !== 'workspace:invoke') return handle(channel, listener)
    handle(channel, async (event, method, request, ...rest) => {
      const active = nativeReadyAt
      const start = performance.now()
      const result = await listener(event, method, request, ...rest)
      const time = rounded(performance.now() - start)
      if (method === 'snapshot' || method === 'readViews') {
        if (request?.requestId >= 1000000) measurements.push(time)
        else {
          const name = method === 'snapshot' ? 'v1' : result.kind === 'reset' ? result.reason : result.kind
          counters[name] = (counters[name] ?? 0) + 1
          if (active) activation.resolve(active)
        }
      }
      return result
    })
  }
  await import('../dist/desktop/main.mjs')
}

async function activeRead(driver) {
  return driver.evaluate(async ({ app }) => {
    const timeout = AbortSignal.timeout(30000)
    return Promise.race([
      app.waitForActiveRead(),
      new Promise((_, reject) =>
        timeout.addEventListener('abort', () => reject(new Error('No workspace read after startup')), { once: true })
      ),
    ])
  })
}

async function reads(page, driver, rounds, chats, turns, rich) {
  await activeRead(driver)
  const modes = ['snapshot', 'directory', 'current']
  const samples = await page.evaluate(
    async ({ rounds, modes }) => {
      const samples = []
      for (let i = -3; i < rounds; i++) {
        for (let j = 0; j < modes.length; j++) {
          const mode = modes[(i + j + modes.length) % modes.length]
          const request = { requestId: 1000000 + samples.length }
          const start = performance.now()
          const result =
            mode === 'snapshot'
              ? await window.boteam.invoke('snapshot', request)
              : await window.boteam.invoke('readViews', { ...request, chatId: mode === 'current' ? 'c0' : null })
          const ms = performance.now() - start
          const messages = (result.messages ?? result.page?.messages)?.length ?? 0
          const jsonBytes = i === -1 ? new TextEncoder().encode(JSON.stringify(result)).length : undefined
          samples.push({ mode, ms, messages, chats: (result.directory ?? result).chats.length, jsonBytes })
        }
      }
      return samples
    },
    { rounds, modes }
  )
  const { measurements } = await driver.evaluate(({ app }) => app.readProbe())
  assert.equal(measurements.length, samples.length)
  for (const [i, s] of samples.entries()) {
    assert.equal(s.chats, chats)
    if (s.mode === 'snapshot') assert.equal(s.messages, 2 * turns * chats)
    else if (s.mode === 'directory') assert.equal(s.messages, 0)
    else assert.ok(s.messages > 0 && s.messages <= 256)
    s.main = measurements[i]
  }
  const report = {}
  for (const mode of modes) {
    const rows = samples.filter(row => row.mode === mode)
    const main = rows.slice(3).map(r => r.main),
      ipc = rows.slice(3).map(r => rounded(r.ms))
    const { messages, jsonBytes } = rows[2]
    report[mode] = { messages, jsonBytes, mainMs: stats(main), ipcMs: stats(ipc), samples: { main, ipc } }
  }
  assert.ok(report.current.jsonBytes <= 512 * 1024)
  console.log(JSON.stringify({ kind: 'read', chats, turns, rich, rounds, ...report }))
}

async function windows(page, driver, rounds, turns, started) {
  const { expect } = await import('@playwright/test')
  const navigationReadyMs = rounded(performance.now() - started)
  const entry = page.getByTitle('会话 0', { exact: true })
  const home = page.getByRole('button', { name: '首页', exact: true })
  const last = 'message-r0-' + (turns - 1)
  const selector = '#' + last
  const cdp = await page.context().newCDPSession(page)
  const frames = () =>
    page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
  async function click() {
    await entry.evaluate((button, id) => {
      window.clickMs = undefined
      button.addEventListener(
        'click',
        () => {
          const start = performance.now()
          const observer = new MutationObserver(() => {
            if (!document.getElementById(id)) return
            observer.disconnect()
            window.clickMs = performance.now() - start
          })
          observer.observe(document.body, { subtree: true, childList: true })
        },
        { capture: true, once: true }
      )
    }, last)
    await entry.click()
    await page.waitForFunction(() => Number.isFinite(window.clickMs), null, { timeout: 15000 })
    return page.evaluate(() => window.clickMs)
  }
  async function footprint() {
    await frames()
    await cdp.send('HeapProfiler.collectGarbage')
    const { usedSize } = await cdp.send('Runtime.getHeapUsage')
    const { nodes } = await cdp.send('Memory.getDOMCounters')
    const main = await driver.evaluate(() => process.memoryUsage())
    return { heapBytes: usedSize, nodes, mainRss: main.rss, mainHeap: main.heapUsed }
  }
  async function back() {
    await home.click()
    await page.locator(selector).waitFor({ state: 'detached' })
    await frames()
  }
  const first = await click()
  const input = page.getByRole('textbox', { name: '消息内容', exact: true })
  await expect(input).toBeEditable()
  const launchToInputMs = rounded(performance.now() - started)
  if (process.argv.includes('--startup')) {
    const uptimeMs = await driver.evaluate(() => process.uptime() * 1000)
    // A user can start typing before native discovery has finished. A
    // subsequent activation refresh must not reset this draft.
    await input.fill('启动期间的草稿')
    const nativeReadyMs = rounded((await activeRead(driver)) - performance.timeOrigin - started)
    await frames()
    await expect(input).toHaveValue('启动期间的草稿')
    await expect(page.locator(selector)).toBeInViewport()
    const { counters } = await driver.evaluate(({ app }) => app.readProbe())
    assert.ok(counters.initial && counters.selection && !counters.v1 && !counters.merge, JSON.stringify(counters))
    console.log(
      JSON.stringify({
        kind: 'startup',
        turns,
        navigationReadyMs,
        launchToInputMs,
        nativeReadyMs,
        uptimeMs: rounded(uptimeMs),
        clickMs: rounded(first),
        counters,
      })
    )
    await cdp.detach()
    return
  }
  await activeRead(driver)
  const rail = page.locator('.message-nav-marker').last()
  async function ready() {
    await expect(rail).toHaveAttribute('data-turn', String(turns - 1), { timeout: 15000 })
    await expect(page.locator(selector)).toBeInViewport()
    await frames()
  }
  await ready()
  const initial = await footprint()
  const values = { scoped: [], v1: [] }
  const variants = turns === 120 ? ['scoped', 'v1'] : ['scoped']
  let active = 'scoped'
  for (let i = 0; i < rounds; i++) {
    for (const mode of i % 2 ? [...variants].reverse() : variants) {
      await back()
      if (variants.length > 1) {
        await page.evaluate(mode => localStorage.setItem('boteam:workspace-mode', mode), mode)
        await page.reload()
        await entry.waitFor()
        active = mode
      }
      const ms = await click()
      await ready()
      values[mode].push(rounded(ms))
    }
  }
  const end = await footprint()
  const { counters } = await driver.evaluate(({ app }) => app.readProbe())
  assert.ok(counters.selection >= rounds && !counters.merge, JSON.stringify(counters))
  if (!variants.includes('v1')) assert.ok(!counters.v1, JSON.stringify(counters))
  console.log(
    JSON.stringify({
      kind: 'window',
      turns,
      navigationReadyMs,
      launchToInputMs,
      initialClickMs: rounded(first),
      clickMs: Object.fromEntries(variants.map(mode => [mode, stats(values[mode])])),
      counters,
      initial,
      end,
      endMode: active,
      samples: values,
    })
  )
  await cdp.detach()
}

async function run(chats, turns, rich = false) {
  const { launchCredentialFixture } = await import('./isolated-credential-storage.mjs')
  const { Database } = await import('../dist/desktop/database.mjs')
  const rounds = Number(process.argv[2] ?? 30)
  assert.ok(Number.isSafeInteger(rounds) && rounds > 0 && rounds <= 100)
  const root = await mkdtemp(join(tmpdir(), 'boteam-ipc-'))
  let driver
  try {
    const db = new Database(root)
    try {
      seed(db, root, chats, turns, rich)
    } finally {
      db.db.close()
    }
    const started = performance.now()
    driver = await launchCredentialFixture(root, { args: [fileURLToPath(import.meta.url)] })
    const page = await driver.firstWindow()
    const errors = []
    page.on('pageerror', e => errors.push(e.message))
    page.on('console', e => {
      if (e.text().startsWith('workspace sync')) errors.push(e.text())
    })
    await page.locator('.workspace-navigation').waitFor({ timeout: 10000 })
    if (process.argv.includes('--windows') || process.argv.includes('--startup'))
      await windows(page, driver, rounds, turns, started)
    else await reads(page, driver, rounds, chats, turns, rich)
    assert.deepEqual(errors, [])
  } finally {
    try {
      await driver?.close()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }
}

const windowScenarios = [
  [1, 120],
  [1, 5000],
  [1, 20000],
]
if (process.versions.electron) await main()
else if (process.argv.includes('--startup')) {
  const rounds = Number(process.argv[2] ?? 30)
  assert.ok(Number.isSafeInteger(rounds) && rounds > 0 && rounds <= 100)
  // A fresh profile and a new Electron process for each sample. Rotate
  // sizes so a single burst of system load does not affect one group only.
  for (let round = 0; round < rounds; round++)
    for (let i = 0; i < windowScenarios.length; i++) await run(...windowScenarios[(i + round) % windowScenarios.length])
} else for (const args of process.argv.includes('--windows') ? windowScenarios : scenarios) await run(...args)
