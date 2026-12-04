// Use the installed Orca CLI's documented environment commands and its authenticated,
// encrypted runtime transport. This profile contains only invitations accepted here.
import { execFile } from 'node:child_process'
import { mkdir, access } from 'node:fs/promises'
import { constants } from 'node:fs'
import { join, isAbsolute } from 'node:path'
import { promisify } from 'node:util'

const execute = promisify(execFile)
const selector = value => typeof value === 'string' && value.length <= 180 && /^[a-z\d][\w:.@-]*$/i.test(value) && value.toLowerCase() !== 'local'
const validLabel = value => typeof value === 'string' && value.trim().length > 0 && value.length <= 120 && !/[\u0000-\u001f]/u.test(value)

export class BotComputers {
  constructor(root,{run = execute, executable = process.env.BOTEAM_ORCA_CLI} = {}) {
    this.profile = join(root,'paired-orca-computers')
    this.run = run
    this.executable = executable || (process.platform === 'darwin' ? '/Applications/Orca.app/Contents/Resources/bin/orca' : null)
  }
  async available() {
    if (!this.executable || !isAbsolute(this.executable)) return false
    try { await access(this.executable,constants.X_OK); return true } catch { return false }
  }
  async call(args) {
    if (!await this.available()) throw new Error('未找到 Orca CLI。安装 Orca 后重新打开此处。')
    await mkdir(this.profile,{mode:0o700,recursive:true})
    const env = Object.fromEntries(['HOME','PATH','TMPDIR','SystemRoot','APPDATA','LOCALAPPDATA','LANG','USER'].flatMap(key =>
      process.env[key] ? [[key,process.env[key]]] : []))
    env.ORCA_USER_DATA_PATH = this.profile
    try {
      const {stdout} = await this.run(this.executable,[...args,'--json'],{env,timeout:35_000,maxBuffer:2_000_000,windowsHide:true})
      const message = JSON.parse(stdout)
      if (!message.ok || !message.result) throw new Error()
      return message.result
    } catch (error) {
      // The CLI's command and stderr can include the private pairing link. Return
      // only recognized error categories to the renderer.
      const output = String(error.stderr || '') + String(error.stdout || '')
      if (/unauthorized|expired|mobile.only|refused this pairing/i.test(output))
        throw new Error('配对邀请已失效或不适用于电脑，请在服务器重新创建访问链接。')
      if (/incompatible_runtime|no such method|unknown.method/i.test(output))
        throw new Error('此服务器版本不支持 Bot，请先更新 Orca。')
      throw new Error('无法连接 Orca 服务器。请检查访问链接、网络和远端运行状态。')
    }
  }
  async list() {
    if (!await this.available()) return {available:false,hosts:[]}
    const {environments} = await this.call(['environment','list'])
    return {available:true,hosts:environments.filter(host => selector(host.id)).map(({id,name}) => ({id,name}))}
  }
  async add({name,link}) {
    if (!validLabel(name) || typeof link !== 'string' || link.length > 16000 || !/^orca:\/\/pair\?/i.test(link.trim()))
      throw new Error('请输入电脑名称及 Orca 服务器签发的访问链接。')
    await this.call(['environment','add','--name',name.trim(),'--pairing-code',link.trim()])
    return this.list()
  }
  async requireHost(id) {
    const {hosts} = await this.list()
    if (!selector(id) || !hosts.some(host => host.id === id)) throw new Error('未找到此工作台配对的电脑。')
  }
  async remove(id) {
    await this.requireHost(id)
    await this.call(['environment','rm','--environment',id])
    return this.list()
  }
  async bots(id) {
    await this.requireHost(id)
    const {bots} = await this.call(['bot','list','--environment',id])
    return bots.filter(bot => !bot.server && selector(bot.id)).map(({id,name,agent,paused,specialty}) =>
      ({id,name,agent,paused:Boolean(paused),specialty}))
  }
}
