// Run after npm run build. Only the native identity provider and browser are
// fixtures. Test reauthorization of an existing managed Bot from its failed turn.
import type { ElectronApplication } from '@playwright/test'
import { loadDesktop } from './desktop-runtime.mts'
import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import { appendFile, mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'

declare global {
  var testOAuth: {states(): string[]; closeTab(index: number): void; finish(index: number, email: string): boolean}
}

async function launchFixture() {
  const { app, BrowserWindow } = await import('electron')
  const { Workspace } = await loadDesktop('workspace')
  const root = app.getPath('userData')
  assert.match(basename(root), /^boteam-login-retry-/)
  type LoginAttempt = {browser: Electron.BrowserWindow; state: string; finish?: (email: string) => boolean}
  const attempts: LoginAttempt[] = []
  const verified = new Map()
  let callbackPort = 0
  const missing = { status: 'missing', loginState: 'unknown' }
  const adapter = {
    async detect({ source, managed }: import('../desktop/adapters/types.mts').DetectRequest) { return managed ? verified.get(source) || missing : missing },
    async prepare({ candidate }: import('../desktop/adapters/types.mts').PrepareRequest) { return { ...candidate } },
    async login({ signal, source, openUrl }: import('../desktop/adapters/types.mts').LoginRequest) {
      assert.ok(signal)
      signal.throwIfAborted()
      const browser = new BrowserWindow({ show: false })
      const listener = createServer(socket => socket.end())
      const attempt: LoginAttempt = { browser, state: 'waiting' }
      try {
        // Reuse one loopback port for this test, as a native OAuth client does.
        // An overlapping attempt will get a real EADDRINUSE here.
        await new Promise<void>((resolve, reject) => {
          listener.once('error', reject).listen(callbackPort, '127.0.0.1', resolve)
        })
        callbackPort = (listener.address() as import('node:net').AddressInfo).port
        signal.throwIfAborted()
        attempts.push(attempt)
        await openUrl('https://auth.openai.com/oauth/authorize?response_type=code&client_id=cli&redirect_uri='+
          encodeURIComponent('http://127.0.0.1:'+callbackPort+'/auth/callback')+
          '&state=fixture-'+attempts.length+'&code_challenge=safe-test&code_challenge_method=S256')
        await new Promise<void>((resolve, reject) => {
          const abort = () => {
            attempt.state = 'cancelled'
            // Native OAuth listeners can take a moment to release their port.
            setTimeout(() => reject(new Error('fixture login cancelled')), 160)
          }
          signal.addEventListener('abort', abort, { once: true })
          attempt.finish = email => {
            if (signal.aborted || attempt.state !== 'waiting') return false
            signal.removeEventListener('abort', abort)
            verified.set(source, { status: 'ready', loginState: 'signed-in', email,
              identity: 'codex:' + email, plan: 'pro', source })
            attempt.state = 'completed'
            resolve()
            return true
          }
        })
      } finally {
        if (listener.listening) await new Promise(resolve => { listener.close(resolve) })
        if (!browser.isDestroyed()) browser.destroy()
      }
    },
  }
  globalThis.testOAuth = {
    states: () => attempts.map(a => a.state),
    closeTab: (index: number) => attempts[index]!.browser.close(),
    finish: (index: number, email: string) => attempts[index]!.finish!(email),
  }
  const original = Workspace.prototype.handle
  Object.assign(Workspace.prototype, {handle(this: InstanceType<typeof Workspace>, ...args: Parameters<typeof original>) {
    if (this.adapters.codex !== adapter) {
      for (const key of Object.keys(this.adapters)) Object.assign(this.adapters, {[key]: adapter})
      Object.assign(this.accounts, {
        openUrl: async (url:string)=>{
          assert.equal(new URL(url).origin,'https://auth.openai.com')
          await appendFile(join(root,'opened-login'),new URL(url).searchParams.get('state')!+'\n')
        },
        discoverySources: async (provider: string) => [join(root, '..', 'external-' + provider)],
        locate: async (provider: string, source?: string) => ({ source, bin: '/fixture/' + provider }),
      })
    }
    return original.apply(this, args)
  }})
  await loadDesktop('main')
}

const email = 'work@example.test'
const accountId = 'legacy-account'
const chatTitle = '旧 Bot 授权验收'

async function seedExpiredTurn(root: string) {
  const { Workspace } = await loadDesktop('workspace')
  const workspace = new Workspace({root,adapters:{}})
  try {
    const info = {email,managed:true,source:join(root,'profiles','profile-legacy'),status:'login',loginState:'signed-out'}
    workspace.db.run('INSERT INTO accounts(id,provider,identity,info) VALUES(?,?,?,?)',
      accountId,'codex','codex:' + email,JSON.stringify(info))
    workspace.db.run('INSERT INTO bots(id,accountId,name,cwd) VALUES(?,?,?,?)','legacy-bot',accountId,'旧 Bot','')
    const chatId = workspace.createChat({kind:'direct',members:['legacy-bot']})
    workspace.db.run('UPDATE chats SET name=? WHERE id=?',chatTitle,chatId)
    const now = new Date().toISOString()
    workspace.db.run("INSERT INTO messages(id,chatId,author,name,text,createdAt,recipients) VALUES('request',?,'user','','旧会话',?,'[]')",chatId,now)
    workspace.db.run('INSERT INTO tasks(id,chatId,botId,accountId,messageId,status,tool,error,authExpired,createdAt) VALUES(?,?,?,?,?,?,?,?,?,?)',
      'failed-task',chatId,'legacy-bot',accountId,'request','failed','codex','订阅授权已过期。',1,now)
    workspace.db.run('INSERT INTO messages(id,chatId,botId,author,name,text,createdAt,recipients,taskId) VALUES(?,?,?,?,?,?,?,?,?)',
      'reply',chatId,'legacy-bot','bot','旧 Bot','',now,'[]','failed-task')
  } finally { await workspace.close() }
}

async function verify() {
  const { expect } = await import('@playwright/test')
  const { launchCredentialFixture } = await import('./isolated-credential-storage.mts')
  const root = await realpath(await mkdtemp(join(tmpdir(), 'boteam-login-retry-')))
  let app!: ElectronApplication
  try {
    await seedExpiredTurn(root)
    app = await launchCredentialFixture(root, { args: [fileURLToPath(import.meta.url)] })
    const page = await app.firstWindow()
    const errors: string[] = []
    page.on('pageerror', err => errors.push(err.message))
    page.setDefaultTimeout(8000)
    const states = () => app.evaluate(() => globalThis.testOAuth.states())
    const snapshot = () => page.evaluate(async () => (await window.boteam.invoke('snapshot')).accounts)
    const complete = (index: number, email: string) => app.evaluate((_electron, args) => globalThis.testOAuth.finish(...args), [index,email] as [number, string])
    const dialog = page.getByRole('dialog')
    const reauthorize = () => page.locator('#message-reply').getByRole('button', { name: '重新授权', exact:true }).click()
    const start = () => dialog.getByRole('button', { name: '开始授权', exact: true }).click()
    const waitForAttempt = (index: number) => expect.poll(async () => (await states())[index]).toBe('waiting')

    await page.getByTitle(chatTitle,{exact:true}).click()
    await reauthorize()
    await start()
    await waitForAttempt(0)
    const openAgain=dialog.getByRole('button',{name:'重新打开登录页'})
    const copy=dialog.getByRole('button',{name:'复制登录链接'})
    await expect(copy).toBeVisible()
    await expect(dialog).not.toContainText('code_challenge')
    assert.ok(!JSON.stringify(await snapshot()).includes('fixture-1'))
    await openAgain.click()
    await expect.poll(async()=>await readFile(join(root,'opened-login'),'utf8')).toBe('fixture-1\nfixture-1\n')
    await dialog.getByRole('button', { name: '关闭', exact: true }).click()
    await reauthorize()
    await start()
    // This is the user's failing path: a second native grant must actually open.
    await waitForAttempt(1)
    await expect.poll(async () => (await states())[0]).toBe('cancelled')
    assert.equal(await complete(0, 'stale@example.test'), false)
    assert.deepEqual((await snapshot()).map(a=>a.id),[accountId])

    // Closing a third-party browser tab produces no OAuth callback in BoTeam.
    await app.evaluate(() => globalThis.testOAuth.closeTab(1))
    await dialog.getByRole('button', { name: '重新开始授权', exact: true }).click()
    await waitForAttempt(2)
    await expect.poll(async () => (await states())[1]).toBe('cancelled')
    await dialog.press('Escape')
    await reauthorize()
    await start()
    await waitForAttempt(3)
    await dialog.getByRole('button', { name: '取消授权', exact: true }).click()
    await expect(dialog).toHaveCount(0)
    await reauthorize()
    await start()
    await waitForAttempt(4)
    assert.equal(await complete(4, email), true)
    await expect(dialog).toHaveCount(0)
    const accounts = await snapshot()
    assert.equal(accounts.length, 1)
    assert.equal(accounts[0]!.email, email)

    await reauthorize()
    await start()
    await waitForAttempt(5)
    await dialog.getByRole('button', { name: '重新开始授权', exact: true }).click()
    await waitForAttempt(6)
    assert.equal(await complete(5, 'stale@example.test'), false)
    assert.equal(await complete(6, email), true)
    await expect(dialog).toHaveCount(0)
    assert.deepEqual((await snapshot()).map(a => [a.id, a.email]), [[accounts[0]!.id, email]])

    // Navigation destroys the old renderer without running React's cleanup.
    await reauthorize()
    await start()
    await waitForAttempt(7)
    await page.reload()
    await reauthorize()
    await start()
    await waitForAttempt(8)
    assert.equal(await complete(7, 'stale@example.test'), false)
    await dialog.getByRole('button', { name: '取消授权', exact: true }).click()
    await expect.poll(async () => (await states())[8]).toBe('cancelled')
    assert.deepEqual((await snapshot()).map(a => [a.id, a.email]), [[accounts[0]!.id, email]])
    assert.deepEqual(await states(), ['cancelled', 'cancelled', 'cancelled', 'cancelled', 'completed', 'cancelled', 'completed', 'cancelled', 'cancelled'])
    assert.deepEqual(errors, [])
    console.log('Electron passed: closing with X, Escape or Cancel, restarting after a closed browser tab or renderer reload, rejecting old grants, preserving the original managed Bot and its binding during reauthorization.')
  } finally {
    await app?.close()
    await rm(root, { recursive: true, force: true })
  }
}
if (process.versions.electron) await launchFixture()
else await verify()
