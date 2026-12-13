import type { AgentVersion } from '../shared/renderer-models.mts'
import { isRecord } from '../shared/guards.mts'
import { antigravityArch, antigravityManifests } from './antigravity-install.mts'
import { errorCode } from './errors.mts'
// Release feeds follow vendor installers and upstream update definitions (07aa3f8).
import { execFile } from 'node:child_process'
import { access, readFile, realpath } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { agentUpdater, type AgentDescriptor } from '../shared/agent-catalog.mts'
import { localAgentEnv } from './native.mts'

type FeedRequest = (url: string, options?: RequestInit) => Promise<Response>
export type Version = Omit<AgentVersion, 'checking'>

const packages: Record<string, string> = {
  grok:'@xai-official/grok', copilot:'@github/copilot', opencode2:'@opencode/cli',
  'mimo-code':'@mimo-ai/cli', omp:'@oh-my-pi/pi-coding-agent', aug:'@augmentcode/auggie',
  kilo:'@kilocode/cli', kimi:'@moonshot-ai/kimi-code', 'qwen-code':'@qwen-code/qwen-code',
  codebuddy:'@tencent-ai/codebuddy-code',
}
const registry = 'https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json'
const number = '(?:0|[1-9]\\d*)'
const ident = '[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*'
const semver = new RegExp('^(' + number + ')\\.(' + number + ')\\.(' + number + ')(?:-(' + ident + '))?(?:\\+(' + ident + '))?$')

function version(value: unknown, cursor = false) {
  if (typeof value !== 'string' || value.length > 128) return null
  if (cursor && /^20\d{2}\.\d{1,2}\.\d{1,2}(?:-[a-f0-9]{6,40})?$/i.test(value)) return value
  const match = semver.exec(value)
  return match && !match[4]?.split('.').some(id => /^0\d/.test(id)) ? value : null
}

function compare(a: string, b: string) {
  const split = (value: string) => value.replace(/\+.*/, '').match(/^(\d+)\.(\d+)\.(\d+)(?:-(.*))?$/)
  const left = split(a), right = split(b)
  if (!left || !right) throw new Error('Invalid version')
  function integer(x?: string, y?: string) {
    if (x === undefined || y === undefined) throw new Error('Invalid version')
    const a = BigInt(x), b = BigInt(y)
    return a > b ? 1 : a < b ? -1 : 0
  }
  for (let i = 1; i <= 3; i++) {
    const result = integer(left[i], right[i])
    if (result) return result
  }
  if (!left[4] || !right[4]) return Number(Boolean(right[4])) - Number(Boolean(left[4]))
  const l = left[4].split('.'), r = right[4].split('.')
  for (const [i, part] of l.entries()) {
    const other = r[i]
    if (other === undefined) break
    if (part === other) continue
    const ln = /^\d+$/.test(part), rn = /^\d+$/.test(other)
    if (ln && rn) return integer(part,other)
    if (ln !== rn) return ln ? -1 : 1
    return part < other ? -1 : 1
  }
  return l.length - r.length
}

const aliases: Record<string, string[]> = {
  claude:['Claude Code'], codex:['codex-cli'], grok:['Grok Build'], copilot:['GitHub Copilot CLI'],
  opencode2:['opencode'], antigravity:['Antigravity CLI','Antigravity'], goose:['goose-cli'],
  kimi:['Kimi Code','Kimi Code CLI'], cursor:['Cursor Agent','Cursor CLI'], omp:['oh-my-pi'],
  kilo:['Kilo Code'], hermes:['Hermes Agent','SupperAgent'], devin:['Devin CLI'],
  codebuddy:['CodeBuddy Code'], 'qwen-code':['Qwen Code'], aug:['Auggie CLI'],
}
function installedVersion(agent: AgentDescriptor, output: string) {
  const names = [...new Set([agent.command,agent.label,...(aliases[agent.id] || [])])]
  const prefix = new RegExp('^(?:' + names.sort((a,b) => b.length-a.length).join('|') + ')(?:[- ]CLI)?(?: version)?[ :]+','i')
  const values = new Set<string>()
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

function command(bin: string, args: string[], env: NodeJS.ProcessEnv, signal: AbortSignal | undefined, cwd = tmpdir()) {
  return new Promise<string>((resolve,reject) => {
    const child = execFile(bin,args,{cwd,env,signal,timeout:5000,killSignal:'SIGKILL',maxBuffer:32*1024,windowsHide:true},
      (error,stdout,stderr) => error ? reject(error) : resolve(stripVTControlCharacters(stdout + '\n' + stderr).trim()))
    child.stdin?.end()
  })
}

async function checkedText(response: Response) {
  if (!response.ok || !response.body) throw new Error('Release feed unavailable')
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

async function githubVersion(repo: string, prefix: string, request: FeedRequest) {
  const release: unknown = await request('https://api.github.com/repos/' + repo + '/releases/latest')
    .then(checkedText).then(JSON.parse).catch(() => null)
  let tag = isRecord(release) ? release.tag_name : undefined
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
  if (typeof tag !== 'string' || !tag.startsWith(prefix) || (isRecord(release) && (release.prerelease || release.draft))) return null
  const stable = tag.slice(prefix.length)
  return /^\d+\.\d+\.\d+$/.test(stable) ? version(stable) : null
}

async function optionalText(path: string) {
  try { return await readFile(path,'utf8') }
  catch (error) { if (errorCode(error) === 'ENOENT') return null; throw error }
}

async function claudeChannel(bin: string, env: NodeJS.ProcessEnv) {
  const cask = /\/Caskroom\/claude-code(@latest)?\//.exec(bin)
  if (cask) return cask[1] ? 'latest' : 'stable'
  const machine = process.platform === 'darwin' ? '/Library/Application Support/ClaudeCode'
    : process.platform === 'win32' ? join(env.PROGRAMFILES || 'C:\\Program Files','ClaudeCode') : '/etc/claude-code'
  for (const file of [join(machine,'managed-settings.json'), join(env.CLAUDE_CONFIG_DIR || join(homedir(),'.claude'),'settings.json')]) {
    const data = await optionalText(file)
    if (data !== null) {
      const config: unknown = JSON.parse(data)
      if (isRecord(config) && config.autoUpdatesChannel !== undefined) {
        const channel = config.autoUpdatesChannel
        return channel === 'stable' || channel === 'latest' ? channel : null
      }
    }
  }
  return 'latest'
}

function agyPlatform() {
  const arch = antigravityArch
  if (!arch || !['linux','darwin','win32'].includes(process.platform)) return null
  const report = process.platform === 'linux' ? process.report.getReport() : null
  const musl = isRecord(report) && isRecord(report.header) && !report.header.glibcVersionRuntime
  return (process.platform === 'win32' ? 'windows' : process.platform) + '_' + arch + (musl ? '_musl' : '')
}

function hermesStatus(output: string, installed: string) {
  // A commit-based channel can report an authoritative verdict without a new SemVer.
  if (/^Up to date[.!]?\s*$/im.test(output)) return {installed,latest:null,available:false}
  if (/^Update available[ :—].*(?:commits? behind|run ['’"]?hermes update)/im.test(output))
    return {installed,latest:null,available:true}
  const rollback = output.match(/^Newer than stable release v([\w.+-]+)\s/m)
  const latest = version(rollback?.[1])
  if (latest) return {installed,latest,available:false}
  return null
}

async function hermesRelease(bin: string, output: string, installed: string, request: FeedRequest, env: NodeJS.ProcessEnv, signal: AbortSignal) {
  const dir = output.match(/^Install directory: (.+)$/m)?.[1]?.trim()
  const unknown = {installed,latest:null,available:null}
  if (!dir || !isAbsolute(dir) || !/^Hermes Agent\b/im.test(output)) return unknown
  const git = (args: string[]) => command('git',args,env,signal,dir)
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
    if (errorCode(error) === 'ENOENT') return false
    throw error
  })
  const latest = stable ? await githubVersion(official,'v',request) : null
  if (stable && !latest) return unknown
  if (latest && !(installed.includes('-') || installed.includes('+'))) {
    const tags = await git(['tag','--points-at','HEAD'])
    if (tags.split('\n').includes('v'+installed)) return {installed,latest,available:compare(latest,installed) > 0}
  }
  const head = await git(['rev-parse','HEAD'])
  if (!/^[a-f0-9]{40}$/.test(head)) return unknown
  const target = stable ? 'v'+latest : 'main'
  const url = 'https://api.github.com/repos/'+official+'/compare/'+head+'...'+target
  const diff: unknown = JSON.parse(await checkedText(await request(url)))
  if (!isRecord(diff) || typeof diff.status !== 'string' || !['ahead','behind','identical'].includes(diff.status)) return unknown
  return {installed,latest,available:diff.status === 'ahead'}
}

export async function probeAgentVersion(agent: AgentDescriptor | string, bin: string, {signal, fetch = globalThis.fetch}: {signal?: AbortSignal; fetch?: typeof globalThis.fetch} = {}) {
  const updater = agentUpdater(typeof agent === 'string' ? agent : agent?.id)
  const result: Version = {installed:null,latest:null,available:null}
  if (!updater || !isAbsolute(bin || '')) return result
  const deadline = AbortSignal.timeout(12000)
  const abort = signal ? AbortSignal.any([deadline,signal]) : deadline
  const request: FeedRequest = (url, options) => fetch(url,{signal:abort,...options})
  const json = async (url: string) => {
    const data: unknown = JSON.parse(await checkedText(await request(url)))
    if (!isRecord(data)) throw new Error('Invalid release metadata')
    return data
  }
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
      const { agents } = await json(registry)
      if (Array.isArray(agents)) latest = agents.filter(isRecord).find(entry => entry.id === id)?.version
    } else if (id === 'antigravity') {
      const platform = agyPlatform()
      if (platform) latest = (await json(antigravityManifests + '/' + platform + '.json')).version
    } else {
      const pkg = id === 'opencode' ? (compare(installed,'2.0.0') >= 0 ? '@opencode/cli' : 'opencode-ai') : packages[id]
      if (pkg) latest = (await json('https://registry.npmjs.org/' + pkg.replace('/','%2f') + '/latest')).version
    }
    result.latest = version(latest,id === 'cursor')
    if (result.latest) {
      // Cursor's prerelease-looking suffix is a build hash. The registry publishes dates.
      const release = (value: string) => id === 'cursor' ? value.replace(/-.*/, '') : value
      result.available = compare(release(result.latest),release(installed)) > 0
    }
  } catch {
    // Offline, unparseable, cancelled or incompatible checks cannot establish an update.
  }
  return result
}
