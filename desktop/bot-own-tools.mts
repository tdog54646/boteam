import type { OwnServer } from './adapters/types.mts'
import type { Database } from './database.mts'
import { errorCode } from './errors.mts'
import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { replacePrivateFile } from './private-files.mts'

export interface OwnToolEdit { revision: string, previous?: string, tool?: OwnServer, activate?: boolean }

const text = (value: unknown, max: number): value is string => typeof value === 'string' && value.length<=max && !value.includes('\0')
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const empty = Buffer.from('{"servers":[]}')
const maxFile = 256 * 1024

export function normalizeOwnTool(input: unknown): OwnServer {
  const value = input as Partial<OwnServer> | null
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      !text(value.name,64) || !/^[a-zA-Z0-9_-]+$/.test(value.name) ||
      ['boteam','__proto__','prototype','constructor'].includes(value.name.toLowerCase()))
    throw new Error('MCP 服务器名称需要 1–64 个英文字母、数字、下划线或连字符，请避开保留名称。')
  const {name} = value
  const stdio = Object.hasOwn(value,'command')
  const keys = stdio ? ['name','command','args'] : ['name','url']
  if (Object.keys(value).some(key=>!keys.includes(key)))
    throw new Error('此编辑器支持 stdio 与无认证 HTTP。配置含其他字段或凭据，无法使用。')
  if (stdio) {
    if (!text(value.command,1024) || !value.command.trim() || !Array.isArray(value.args) ||
        value.args.length>128 || value.args.some(arg=>!text(arg,4096)))
      throw new Error('请填写本地 MCP 命令，参数应为字符串数组。')
    return {name,command:value.command.trim(),args:value.args}
  }
  if (!text(value.url,2048)) throw new Error('请填写 HTTP 或 HTTPS 地址。')
  let url
  try { url = new URL(value.url) } catch { throw new Error('MCP 地址无效。') }
  if (!['http:','https:'].includes(url.protocol) || url.username || url.password)
    throw new Error('请使用 HTTP 或 HTTPS 地址。带登录凭据的地址需要认证支持。')
  return {name,url:url.href}
}

function snapshot(home: string) {
  const folder = join(home,'.boteam'), file = join(folder,'bot-tools.json')
  const dir = lstatSync(folder,{throwIfNoEntry:false})
  if (dir && !dir.isDirectory()) throw new Error('Bot 工具目录不是独立文件夹。')
  const stat = dir && lstatSync(file,{throwIfNoEntry:false})
  let bytes: Buffer = empty
  if (stat) {
    const fd = openSync(file,constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const opened = fstatSync(fd)
      if (!stat.isFile() || !opened.isFile() || opened.nlink!==1 || opened.size>maxFile)
        throw new Error('Bot 工具文件格式无效或过大。')
      bytes=readFileSync(fd)
    } finally { closeSync(fd) }
  }
  if (bytes.length>maxFile) throw new Error('Bot 工具配置超过 256 KB。')
  let parsed: { servers?: unknown[] }
  try { parsed = JSON.parse(bytes.toString()) }
  catch { throw new Error('Bot 工具文件不是有效的 JSON。') }
  if (!parsed || Object.keys(parsed).some(key=>key!=='servers') || !Array.isArray(parsed.servers) || parsed.servers.length>64)
    throw new Error('Bot 工具配置格式无效或超过 64 个服务器。')
  const servers=parsed.servers.map(normalizeOwnTool)
  if (new Set(servers.map(row=>row.name.toLowerCase())).size!==servers.length) throw new Error('MCP 服务器名称重复。')
  return {file,revision:digest(bytes),servers}
}

// Only a list saved by the owner's settings is passed to the native process. A Bot can
// write files in its working directory; editing that file must never silently launch a host command.
export class BotOwnTools {
  readonly db: Database

  constructor(db: Database) {
    this.db=db
    db.db.exec('CREATE TABLE IF NOT EXISTS bot_tool_revisions(botId TEXT PRIMARY KEY REFERENCES bots(id) ON DELETE CASCADE,revision TEXT NOT NULL)')
  }
  read(botId: string, home: string) {
    const {revision,servers}=snapshot(home)
    const registered=this.db.get<{ revision: string }>('SELECT revision FROM bot_tool_revisions WHERE botId=?',botId)
    return {revision,servers,active:!servers.length || registered?.revision===revision}
  }
  save(botId: string, home: string, {revision,previous,tool,activate}: OwnToolEdit) {
    const current=snapshot(home)
    if (revision!==current.revision) throw new Error('Bot 工具已更新，请刷新列表后重试。')
    let nextRevision=revision
    if (!activate) {
      if (current.servers.length && this.db.get<{ revision: string }>('SELECT revision FROM bot_tool_revisions WHERE botId=?',botId)?.revision!==revision)
        throw new Error('Bot 工具文件已被外部修改，请先核对并采用当前配置。')
      const servers=current.servers.slice()
      const index=previous===undefined ? -1 : servers.findIndex(row=>row.name===previous)
      if (previous!==undefined && index<0) throw new Error('找不到要修改的 MCP 服务器。')
      if (tool) {
        const entry=normalizeOwnTool(tool)
        if (servers.some((row,i)=>i!==index && row.name.toLowerCase()===entry.name.toLowerCase())) throw new Error('MCP 服务器名称已存在。')
        if (index<0) servers.push(entry)
        else servers[index]=entry
      } else if (index>=0) servers.splice(index,1)
      else throw new Error('请选择 MCP 服务器。')
      const bytes=Buffer.from(JSON.stringify({servers},null,2)+'\n')
      if (servers.length>64 || bytes.length>maxFile) throw new Error('Bot 工具配置过大。')
      const dir=dirname(current.file)
      try { mkdirSync(dir,{mode:0o700}) } catch (error) { if(errorCode(error)!=='EEXIST') throw error }
      if (!lstatSync(dir).isDirectory()) throw new Error('Bot 工具目录无效。')
      replacePrivateFile(current.file, bytes, { verify() {
        if (snapshot(home).revision!==revision) throw new Error('Bot 工具已更新，请刷新列表后重试。')
      } })
      nextRevision=digest(bytes)
    }
    this.db.run('INSERT INTO bot_tool_revisions(botId,revision) VALUES(?,?) ON CONFLICT(botId) DO UPDATE SET revision=excluded.revision',botId,nextRevision)
    return this.read(botId,home)
  }
}

export function acpOwnServers(servers: OwnServer[]) {
  return servers.map(({name,url,command,args})=>url ? {name,type:'http',url,headers:[]} : {name,command,args,env:[]})
}
