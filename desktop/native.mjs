import { access, readdir, realpath, stat } from 'node:fs/promises'
import { accessSync, closeSync, constants, openSync, readSync, statSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { homedir } from 'node:os'
import { delimiter, dirname, join, isAbsolute, sep } from 'node:path'
import { promisify } from 'node:util'
import { agentsById } from './agent-catalog.mjs'

const base = homedir()
const execFileAsync = promisify(execFile)
const applicationDirs = ['/Applications', join(base, 'Applications')]
const defaultUserData = join(base, 'Library/Application Support/BoTeam')
const userBin = [
  join(base, '.local/bin'),
  join(base, '.cargo/bin'),
  join(base, '.antigravity/antigravity/bin'),
  ...['.volta/bin', '.asdf/shims', '.local/share/mise/shims', '.fnm/aliases/default/bin',
    '.local/share/pnpm', 'Library/pnpm', '.yarn/bin', '.bun/bin', '.opencode/bin',
    '.vite-plus/bin', '.grok/bin', '.nix-profile/bin'].map(dir => join(base, dir)),
  '/opt/homebrew/bin',
  '/usr/local/bin',
  '/usr/bin',
  '/bin',
  '/usr/sbin',
  '/sbin',
  ...(process.platform === 'linux' ? ['/snap/bin', '/home/linuxbrew/.linuxbrew/bin'] : []),
  ...(process.platform === 'win32' ? ['AppData/Roaming/npm', 'AppData/Local/pnpm',
    'AppData/Local/qwen-code/bin', 'AppData/Local/agy/bin'].map(dir => join(base, dir)) : []),
]

export function nativeEnv(extra = {}) {
  const env = {}
  for (const key of [
    'HOME',
    'USER',
    'LOGNAME',
    'SHELL',
    'LANG',
    'LC_ALL',
    'TMPDIR',
    'TMP',
    'TEMP',
    'SystemRoot',
    'USERPROFILE',
    'LOCALAPPDATA',
    'APPDATA',
    'DISPLAY',
    'WAYLAND_DISPLAY',
    'XDG_RUNTIME_DIR',
    'XDG_CONFIG_HOME',
    'XDG_DATA_HOME',
    'XDG_CACHE_HOME',
    'XDG_STATE_HOME',
    'DBUS_SESSION_BUS_ADDRESS',
    'SSH_AUTH_SOCK',
  ]) {
    if (process.env[key]) env[key] = process.env[key]
  }
  env.PATH = [
    ...new Set([...(process.env.PATH || '').split(delimiter).filter(isAbsolute), ...userBin]),
  ].join(delimiter)
  return { ...env, ...extra }
}

// GUI discovery can find a global CLI in an NVM bin directory while env(1)
// would resolve its Node shebang to a different version (or no Node at all).
export function localAgentEnv(bin, extra = {}) {
  const env = { ...process.env, ...nativeEnv(extra) }
  const windows = process.platform === 'win32'
  if (windows) {
    for (const key of Object.keys(env))
      if (key !== 'PATH' && key.toUpperCase() === 'PATH') delete env[key]
  }
  delete env.ELECTRON_RUN_AS_NODE
  if (!isAbsolute(bin || '')) return env
  const dir = dirname(bin)
  const node = join(dir, windows ? 'node.exe' : 'node')
  let fd
  try {
    accessSync(node, constants.X_OK)
    if (!statSync(node).isFile()) return env
    if (windows) {
      if (!/\.(?:cmd|bat)$/i.test(bin)) return env
    } else {
      fd = openSync(bin, constants.O_RDONLY | constants.O_NONBLOCK)
      const header = Buffer.alloc(2)
      if (readSync(fd, header) !== 2 || header.toString() !== '#!') return env
    }
    env.PATH = [dir, ...env.PATH.split(delimiter).filter(segment => segment !== dir)].join(delimiter)
  } catch {
    // Compiled, removed and unreadable launchers keep the ordinary native environment.
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
  return env
}

// Human-readable fields only cross IPC. Never pass through raw native protocol frames.
export function redact(input) {
  return String(input ?? '')
    .replace(
      /-----BEGIN [\w ]*PRIVATE KEY-----[\s\S]*?(?:-----END [\w ]*PRIVATE KEY-----|$)/gi,
      '[已隐藏私钥]',
    )
    .replace(
      /(["']?(?:access[_-]?token|refresh[_-]?token|id[_-]?token|api[_-]?key|authorization|client[_-]?secret|claude_code_oauth_token)["']?\s*[:=]\s*["']?)(?:bearer\s+)?[^"\s,'}]+/gi,
      '$1[已隐藏]',
    )
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [已隐藏]')
    .replace(/\b4\/0[A-Za-z0-9_-]{16,}/g, '[已隐藏授权码]')
    .replace(
      /\b(?:sk-[a-z\d_-]{9,}|rt[_-][a-z\d_-]{18,}|gh[pousr]_[a-z\d]{20,}|AIza[a-z\d_-]{30,}|ya29\.[a-z\d._-]+|eyJ[a-z\d_-]+\.[a-z\d_-]+(?:\.[a-z\d_-]*)?)/gi,
      '[已隐藏]',
    )
}

// The model catalog depends on the app-server release. Use the desktop app's
// signed CLI for both enumeration and execution when the user has it installed.
export async function desktopCodexExecutable() {
  if (process.platform !== 'darwin') return null
  for (const dir of applicationDirs) {
    for (const relative of [
      'ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex',
      'Codex.app/Contents/Resources/codex',
    ]) {
      const bin = join(dir, relative)
      try {
        await access(bin, constants.X_OK)
        if (!(await stat(bin)).isFile()) continue
        await execFileAsync('/usr/bin/codesign', [
          '--verify', '--strict',
          '-R=anchor apple generic and certificate leaf[subject.OU] = "2DC432GLL2"',
          bin,
        ])
        return bin
      } catch {}
    }
  }
  return null
}

const providers = {
  codex: {
    config: () => process.env.CODEX_HOME || join(base, '.codex'),
    apps: ['Codex.app'],
    extras: [],
  },
  claude: {
    config: () => process.env.CLAUDE_CONFIG_DIR || join(base, '.claude'),
    apps: [],
    extras: [],
  },
  antigravity: {
    config: () => join(base, '.gemini', 'antigravity'),
    apps: ['Antigravity.app', 'Antigravity IDE.app'],
    extras: [
      join(base, '.local/bin/agy'),
      join(base, '.antigravity/bin/agy'),
      ...applicationDirs.map(dir => join(dir, 'Antigravity.app/Contents/Resources/bin/agy')),
    ],
  },
}

export async function discoverySources(provider, home = base) {
  if (!agentsById[provider]) throw new Error('无法识别此原生工具。')
  if (!agentsById[provider].managedLogin) return [home]
  if (provider === 'antigravity') {
    const desktop = join(home, 'Library/Application Support/Antigravity')
    const ide = join(home, 'Library/Application Support/Antigravity IDE')
    const data = join(home, '.gemini', 'antigravity'), cli = join(home, '.gemini', 'antigravity-cli')
    const [hasDesktop, hasIde, hasData, hasCli] = await Promise.all([desktop, ide, data, cli]
      .map(dir => stat(dir).then(info => info.isDirectory(), () => false)))
    const sources = [hasDesktop ? desktop : null, hasIde ? ide : null,
      !hasDesktop && !hasIde && hasData ? data : null, hasCli ? cli : null].filter(Boolean)
    if (sources.length) return sources
    return [(await locate(provider)).appInstalled ? desktop : cli]
  }
  const builtin = {
    codex: join(base, '.codex'),
    claude: join(base, '.claude'),
  }[provider]
  return [...new Set([providers[provider]?.config(), builtin].filter(Boolean))]
}

async function versionManagerBins() {
  const root = isAbsolute(process.env.NVM_DIR || '') ? process.env.NVM_DIR : join(base, '.nvm')
  const nvm = join(root, 'versions', 'node')
  const entries = await readdir(nvm, { withFileTypes: true }).catch(() => [])
  return entries.filter(entry => /^v\d+\.\d+\.\d+$/.test(entry.name) && entry.isDirectory())
    .map(entry => entry.name).sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))
    .map(name => join(nvm, name, 'bin'))
}

function executablePaths(dirs, commands) {
  const extensions = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : ['']
  return commands.flatMap(cmd => dirs.flatMap(dir => extensions.map(ext => join(dir, cmd + ext))))
}

async function executable(path) {
  try {
    await access(path, constants.X_OK)
    return (await stat(path)).isFile()
  } catch { return false }
}

export async function locate(provider, source, { userData = defaultUserData, systemDefault = false } = {}) {
  const agent = agentsById[provider]
  if (!agent) throw new Error('无法识别此原生工具。')
  const config = providers[provider] || { config: () => base, extras: [], apps: [] }
  if (!agent.managedLogin && source && source !== base)
    throw new Error('此智能体使用本机 CLI 的原生配置，请检测当前用户的安装。')
  if (provider === 'codex' && !systemDefault) {
    const bin = await desktopCodexExecutable()
    if (bin) return { bin, source: source || config.config(), appInstalled: true }
  }
  const dirs = [...new Set([...nativeEnv().PATH.split(delimiter), ...await versionManagerBins()])]
  const paths = [...executablePaths(dirs, [agent.command, ...agent.aliases]), ...config.extras]
  const appRoots = provider === 'antigravity' ? [...new Set([defaultUserData, userData])] : []
  const privateDirs = await Promise.all(appRoots.map(dir => realpath(dir).catch(() => dir)))
  let bin = null
  for (const file of paths) {
    try {
      if (!await executable(file)) continue
      if (privateDirs.length) {
        const actual = await realpath(file)
        if (privateDirs.some(root => actual.startsWith(root + sep)) || appRoots.some(root => file.startsWith(root + sep))) continue
      }
      bin = file
      break
    } catch {}
  }
  if (!bin && systemDefault && provider === 'codex') {
    const embedded = await desktopCodexExecutable()
    if (embedded) return {bin:embedded,source:source || config.config(),appInstalled:true}
  }
  if (bin && agent.requiredCommands.length) {
    for (const cmd of agent.requiredCommands) {
      const found = await Promise.all(executablePaths(dirs, [cmd]).map(executable))
      if (!found.some(Boolean)) bin = null
    }
  }
  let appInstalled = false
  for (const name of config.apps) {
    for (const dir of applicationDirs) {
      try {
        if ((await stat(join(dir, name))).isDirectory()) appInstalled = true
      } catch {}
    }
  }
  if (provider === 'antigravity') {
    const cliInstalled = Boolean(bin)
    if (!bin) {
      const helper = join(userData, 'tools', 'agy')
      try {
        await access(helper, constants.X_OK)
        if ((await stat(helper)).isFile()) bin = helper
      } catch {}
    }
    return { bin, cliInstalled, source: source || config.config(), appInstalled }
  }
  if (provider === 'claude-agent-teams' && bin && process.platform !== 'win32') {
    const candidates = executablePaths(dirs, ['tmux'])
    const available = await Promise.all(candidates.map(executable))
    return { bin, source: base, appInstalled, tmuxBin: candidates.find((_, index) => available[index]) || null }
  }
  return { bin, source: source || config.config(), appInstalled }
}
