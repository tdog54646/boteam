// Release feeds follow Orca's agent-cli-update definitions (07aa3f8) and the vendor installers.
import { execFile } from 'node:child_process'
import { access, readFile, realpath } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { agentUpdater } from './agent-catalog.mjs'
import { localAgentEnv } from './native.mjs'

const packages = {
  grok:'@xai-official/grok', copilot:'@github/copilot', opencode2:'@opencode/cli',
  'mimo-code':'@mimo-ai/cli', omp:'@oh-my-pi/pi-coding-agent', aug:'@augmentcode/auggie',
  kilo:'@kilocode/cli', kimi:'@moonshot-ai/kimi-code', 'qwen-code':'@qwen-code/qwen-code',
  codebuddy:'@tencent-ai/codebuddy-code',
}
const registry = 'https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json'
const googleManifests = 'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests'
const number = '(?:0|[1-9]\\d*)'
const ident = '[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*'
const semver = new RegExp('^(' + number + ')\\.(' + number + ')\\.(' + number + ')(?:-(' + ident + '))?(?:\\+(' + ident + '))?$')

function version(value, cursor = false) {
  if (typeof value !== 'string' || value.length > 128) return null
  if (cursor && /^20\d{2}\.\d{1,2}\.\d{1,2}(?:-[a-f0-9]{6,40})?$/i.test(value)) return value
  const match = semver.exec(value)
  return match && !match[4]?.split('.').some(id => /^0\d/.test(id)) ? value : null
}

function compare(a, b) {
  const split = value => value.split('+')[0].match(/^(\d+)\.(\d+)\.(\d+)(?:-(.*))?$/)
  const left = split(a), right = split(b)
  const integer = (x, y) => (BigInt(x) > BigInt(y) ? 1 : BigInt(x) < BigInt(y) ? -1 : 0)
  for (let i = 1; i <= 3; i++) {
    const result = integer(left[i], right[i])
    if (result) return result
  }
  if (!left[4] || !right[4]) return Number(Boolean(right[4])) - Number(Boolean(left[4]))
  const l = left[4].split('.'), r = right[4].split('.')
  for (let i = 0; i < Math.min(l.length,r.length); i++) {
    if (l[i] === r[i]) continue
    const ln = /^\d+$/.test(l[i]), rn = /^\d+$/.test(r[i])
    if (ln && rn) return integer(l[i],r[i])
    if (ln !== rn) return ln ? -1 : 1
    return l[i] < r[i] ? -1 : 1
  }
  return l.length - r.length
}

const aliases = {
  claude:['Claude Code'], codex:['codex-cli'], grok:['Grok Build'], copilot:['GitHub Copilot CLI'],
  opencode2:['opencode'], antigravity:['Antigravity CLI','Antigravity'], goose:['goose-cli'],
  kimi:['Kimi Code','Kimi Code CLI'], cursor:['Cursor Agent','Cursor CLI'], omp:['oh-my-pi'],
  kilo:['Kilo Code'], hermes:['Hermes Agent','SupperAgent'], devin:['Devin CLI'],
  codebuddy:['CodeBuddy Code'], 'qwen-code':['Qwen Code'], aug:['Auggie CLI'],
}
function installedVersion(agent, output) {
  const names = [...new Set([agent.command,agent.label,...(aliases[agent.id] || [])])]
  const prefix = new RegExp('^(?:' + names.sort((a,b) => b.length-a.length).join('|') + ')(?:[- ]CLI)?(?: version)?[ :]+','i')
  const values = new Set()
  for (const line of output.split(/\r?\n/)) {
    const plain = line.trim()
    // Allow a decorated brand line, or plain semver, never a warning, Python/SDK version or build date.
    const branded = prefix.test(plain)
    const body = plain.replace(prefix,'').replace(/^v/i,'')
    const token = body.match(/^([\w.+-]+)(?:\s|$)/)?.[1]?.replace(/\.$/,'')
    if (!branded && body !== token && !(agent.id === 'claude' && body === token + ' (Claude Code)')) continue
    const parsed = version(token,agent.id === 'cursor')
    if (parsed) values.add(parsed)
  }
  return values.size === 1 ? [...values][0] : null
}

function command(bin, args, env, signal, cwd = tmpdir()) {
  return new Promise((resolve,reject) => {
    const child = execFile(bin,args,{cwd,env,signal,timeout:5000,killSignal:'SIGKILL',maxBuffer:32*1024,windowsHide:true},
      (error,stdout,stderr) => error ? reject(error) : resolve(stripVTControlCharacters(stdout + '\n' + stderr).trim()))
    child.stdin?.end()
  })
}

async function checkedText(response) {
  if (!response.ok) throw new Error('Release feed unavailable')
  // Applies to streamed/chunked responses as well as advertised content lengths.
  const chunks = []
  let bytes = 0
  for await (const chunk of response.body) {
    bytes += chunk.length
    if (bytes > 2 * 1024 * 1024) throw new Error('Release feed too large')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString().trim()
}

async function githubVersion(repo, prefix, request) {
  const release = await request('https://api.github.com/repos/' + repo + '/releases/latest')
    .then(checkedText).then(JSON.parse).catch(() => null)
  let tag = release?.tag_name
  if (!tag) {
    // GitHub's unauthenticated API quota is shared by an entire network. The official
    // latest-release page also publishes the selected tag via a same-repository redirect.
    const url = 'https://github.com/' + repo + '/releases/latest'
    const response = await request(url,{redirect:'manual'})
    const location = response.headers.get('Location')
    await response.body?.cancel()
    if (![301,302,303,307,308].includes(response.status) || !location) return null
    const target = new URL(location,url), path = '/' + repo + '/releases/tag/'
    if (target.origin !== 'https://github.com' || !target.pathname.startsWith(path)) return null
    tag = target.pathname.slice(path.length)
  }
  if (typeof tag !== 'string' || !tag.startsWith(prefix) || release?.prerelease || release?.draft) return null
  const stable = tag.slice(prefix.length)
  return /^\d+\.\d+\.\d+$/.test(stable) ? version(stable) : null
}

async function optionalText(path) {
  try { return await readFile(path,'utf8') }
  catch (error) { if (error.code === 'ENOENT') return null; throw error }
}

async function claudeChannel(bin, env) {
  const cask = /\/Caskroom\/claude-code(@latest)?\//.exec(bin)
  if (cask) return cask[1] ? 'latest' : 'stable'
  const machine = process.platform === 'darwin' ? '/Library/Application Support/ClaudeCode'
    : process.platform === 'win32' ? join(env.PROGRAMFILES || 'C:\\Program Files','ClaudeCode') : '/etc/claude-code'
  for (const file of [join(machine,'managed-settings.json'), join(env.CLAUDE_CONFIG_DIR || join(homedir(),'.claude'),'settings.json')]) {
    const data = await optionalText(file)
    if (data !== null) {
      const channel = JSON.parse(data)?.autoUpdatesChannel
      if (channel !== undefined) return ['stable','latest'].includes(channel) ? channel : null
    }
  }
  return 'latest'
}

function agyPlatform() {
  const arch = {x64:'amd64',arm64:'arm64'}[process.arch]
  if (!arch || !['linux','darwin','win32'].includes(process.platform)) return null
  const musl = process.platform === 'linux' && !process.report.getReport().header.glibcVersionRuntime
  return (process.platform === 'win32' ? 'windows' : process.platform) + '_' + arch + (musl ? '_musl' : '')
}

function hermesStatus(output, installed) {
  // A commit-based channel can report an authoritative verdict without a new SemVer.
  if (/^Up to date[.!]?\s*$/im.test(output)) return {installed,latest:null,available:false}
  if (/^Update available[ :—].*(?:commits? behind|run ['’"]?hermes update)/im.test(output))
    return {installed,latest:null,available:true}
  const rollback = output.match(/^Newer than stable release v([\w.+-]+)\s/m)
  if (rollback && version(rollback[1])) return {installed,latest:rollback[1],available:false}
  return null
}

async function hermesRelease(bin, output, installed, request, env, signal) {
  const dir = output.match(/^Install directory: (.+)$/m)?.[1]?.trim()
  const unknown = {installed,latest:null,available:null}
  if (!dir || !isAbsolute(dir) || !/^Hermes Agent\b/im.test(output)) return unknown
  const git = args => command('git',args,env,signal,dir)
  const origin = await git(['config','--get','remote.origin.url'])
  const official = 'NousResearch/hermes-agent'
  if (!/^(?:https:\/\/github\.com\/|git@github\.com:)NousResearch\/hermes-agent(?:\.git)?\/?$/i.test(origin)) return unknown
  // Older official CLIs explicitly direct the user to the read-only version command;
  // newer ones include the same channel-aware status in --version itself.
  let verdict = hermesStatus(output,installed)
  if (!verdict && /run ['"]hermes version['"] for update status/i.test(output))
    verdict = hermesStatus(await command(bin,['version'],env,signal),installed)
  if (verdict) return verdict

  // Don't infer a channel for custom installations. Unconfigured official source builds
  // follow stable releases, or main on builds predating per-install update channels.
  const config = await optionalText(join(env.HERMES_HOME || join(homedir(),'.hermes'),'config.yaml'))
  if (config && /(?:^|[\s,{])["']?(?:update|channel)["']?\s*:/m.test(config)) return unknown
  const stable = await access(join(dir,'hermes_cli','update_channel.py')).then(() => true, error => {
    if (error.code === 'ENOENT') return false
    throw error
  })
  const latest = stable ? await githubVersion(official,'v',request) : null
  if (stable && !latest) return unknown
  if (stable && !(installed.includes('-') || installed.includes('+'))) {
    const tags = await git(['tag','--points-at','HEAD'])
    if (tags.split('\n').includes('v'+installed)) return {installed,latest,available:compare(latest,installed) > 0}
  }
  const head = await git(['rev-parse','HEAD'])
  if (!/^[a-f0-9]{40}$/.test(head)) return unknown
  const target = stable ? 'v'+latest : 'main'
  const url = 'https://api.github.com/repos/'+official+'/compare/'+head+'...'+target
  const diff = JSON.parse(await checkedText(await request(url)))
  if (!['ahead','behind','identical'].includes(diff.status)) return unknown
  return {installed,latest,available:diff.status === 'ahead'}
}

export async function probeAgentVersion(agent, bin, {signal, fetch = globalThis.fetch} = {}) {
  const updater = agentUpdater(typeof agent === 'string' ? agent : agent?.id)
  const result = {installed:null,latest:null,available:null}
  if (!updater || !isAbsolute(bin || '')) return result
  const deadline = AbortSignal.timeout(12000)
  const abort = signal ? AbortSignal.any([deadline,signal]) : deadline
  const request = (url, options) => fetch(url,{signal:abort,...options})
  const json = url => request(url).then(checkedText).then(JSON.parse)
  try {
    const env = localAgentEnv(bin,{NO_COLOR:'1',DISABLE_AUTOUPDATER:'1',AGY_CLI_DISABLE_AUTO_UPDATE:'true'})
    const output = await command(bin,['--version'],env,abort)
    const id = updater.id, installed = installedVersion(updater,output)
    if (!installed) return result
    result.installed = installed
    const path = (await realpath(bin)).replaceAll('\\','/')
    if (id === 'hermes') return await hermesRelease(bin,output,installed,request,env,abort)
    let latest
    if (id === 'claude') {
      const channel = await claudeChannel(path,env)
      if (channel) latest = await request('https://downloads.claude.ai/claude-code-releases/' + channel).then(checkedText)
    } else if (id === 'codex') {
      if (/\.app\/Contents\//i.test(path) || /[/\\]WindowsApps[/\\]/i.test(path)) return result
      latest = await githubVersion('openai/codex','rust-v',request)
    } else if (id === 'goose') {
      latest = await githubVersion('aaif-goose/goose','v',request)
    } else if (id === 'cursor' || id === 'devin') {
      latest = (await json(registry)).agents.find(entry => entry.id === id)?.version
    } else if (id === 'antigravity') {
      const platform = agyPlatform()
      if (platform) latest = (await json(googleManifests + '/' + platform + '.json')).version
    } else {
      const pkg = id === 'opencode' ? (compare(installed,'2.0.0') >= 0 ? '@opencode/cli' : 'opencode-ai') : packages[id]
      if (pkg) latest = (await json('https://registry.npmjs.org/' + pkg.replace('/','%2f') + '/latest')).version
    }
    result.latest = version(latest,id === 'cursor')
    if (result.latest) {
      // Cursor's prerelease-looking suffix is a build hash. The registry publishes dates.
      const release = value => id === 'cursor' ? value.split('-')[0] : value
      result.available = compare(release(result.latest),release(installed)) > 0
    }
  } catch {
    // Offline, unparseable, cancelled or incompatible checks cannot establish an update.
  }
  return result
}
