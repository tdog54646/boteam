import type { BotTemplate, BotAppearance, SharedSkill, SkillDocument, ShareDownload, BotMascot } from './bot-share-types.mts'
import { reviewedSkills,isSharedSkillPath } from './bot-share-skills.mts'
import { selectableMascots } from '../shared/bot-avatar.mts'
import { createHash, randomUUID } from 'node:crypto'
import { gzipSync, gunzipSync } from 'node:zlib'
import { botTemplate } from './bot-sharing.mts'
import { scanBotText, withoutUnsafeText } from './bot-share-text.mts'

interface ArchiveEntry {
  path: string
  role: string
  size: number
  executable: boolean
  classification: 'binary' | 'text'
  sha256: string
  identitySha256: string
}

interface ArchiveBot extends Omit<BotTemplate, 'format' | 'version' | 'provider' | 'files' | 'skills' | 'appearance'> {
  schemaVersion: number
  avatar?: Partial<BotMascot> & { image?: string }
  agentHint: string
  memory: { topic: string }[]
  skills?: { name: string }[]
}

const manifestPath = 'boteam.bot-sharing/manifest.json'
const botPath = 'boteam.bot-sharing/bot.json'
const memoryPath = 'memory/memory.md'
const maxExpanded = 34 * 1024 * 1024
const invalid = () => new Error('分享包的清单或文件校验失败。')
export const sha256 = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex')
export const packageName = (botId: string) => 'bot-' + botId.replaceAll('-', '').toLowerCase()
const textDecoder = new TextDecoder('utf-8', {fatal:true})
const normalized = (text: string) => text.replace(/\r\n?/g, '\n')
const safeText = (text: string) => normalized(text).replace(/[^\n\t]+/gu, withoutUnsafeText)
const padding = (size: number) => (512 - size % 512) % 512

function fileDigest(files: ArchiveEntry[]) {
  return sha256(JSON.stringify(files.map(({path,role,executable,classification,identitySha256}) =>
    ({path,role,executable,classification,identitySha256}))))
}

// Writer emits only the known short paths below. Receiver never extracts paths to disk.
function tarEntry(path: string, bytes: Buffer) {
  const header = Buffer.alloc(512)
  if (Buffer.byteLength(path)<=100) header.write(path,0,100,'utf8')
  else {
    const split=path.lastIndexOf('/')
    if (split<0 || Buffer.byteLength(path.slice(0,split))>155 || Buffer.byteLength(path.slice(split+1))>100) throw invalid()
    header.write(path.slice(0,split),345,155,'utf8')
    header.write(path.slice(split+1),0,100,'utf8')
  }
  const fields: [offset: number, length: number, value: number][] = [
    [100,8,0o644],[108,8,0],[116,8,0],[124,12,bytes.length],[136,12,0],
  ]
  for (const [offset, length, value] of fields) {
    header.write(value.toString(8).padStart(length - 1, '0'), offset)
  }
  header.fill(32,148,156)
  header.write('0',156)
  header.write('ustar',257)
  header.write('00',263)
  header.write(header.reduce((sum,byte) => sum + byte,0).toString(8).padStart(6,'0') + '\0 ',148)
  return [header, bytes, Buffer.alloc(padding(bytes.length))]
}

export function buildShareArchive(template: BotTemplate, botId: string, packageId: string = randomUUID(), versionId: string = randomUUID()) {
  const value = botTemplate(template)
  const name = withoutUnsafeText(value.name).replace(/\s+/gu,' ').trim().slice(0,80)
  if (!name) throw invalid()
  const withMemory = Object.hasOwn(value.files,'memory')
  const description = ''
  const appearance=value.appearance
  const avatar=appearance?.png ? {image:'avatar.png'} : appearance
  const bot = {schemaVersion:1,name,...(avatar && {avatar}),purpose:description,agentHint:value.provider,skills:(value.skills||[]).map(({name})=>({name})),tools:(value.tools || []).map((tool,i)=>({id:'t'+(i+1),...tool})),connectors:value.connectors || [],
    schedules:value.schedules || [],eventSuggestions:value.eventSuggestions || [],...(value.setupNote && {setupNote:value.setupNote}),memory:withMemory ? [{topic:'memory'}] : []}
  const docs: [path: string, role: string, content: string | Buffer][] = [['SOUL.md','soul',value.files.soul || ''],[botPath,'manifest',JSON.stringify(bot)]]
  if (withMemory) docs.push([memoryPath,'memory',value.files.memory!])
  for (const {name,files} of value.skills||[]) for (const file of files)
    docs.push(['skills/'+name+'/'+file.path,'skill:'+name,file.text])
  if (appearance?.png) docs.push(['avatar.png','avatar',Buffer.from(appearance.png,'base64')])
  docs.sort(([a],[b])=>a<b ? -1 : a>b ? 1 : 0)
  const entries: Buffer[] = [], files: ArchiveEntry[] = []
  for (const [path,role,text] of docs) {
    if (typeof text==='string' && scanBotText(text).some(flag => flag.kind === 'secret')) throw new Error('分享内容可能包含凭据，请在预览的文件中移除后重试。')
    const bytes = Buffer.isBuffer(text) ? text : Buffer.from(safeText(text))
    const hash = sha256(bytes)
    files.push({path,size:bytes.length,executable:false,classification:role==='avatar'?'binary':'text',sha256:hash,identitySha256:hash,role})
    entries.push(...tarEntry(path,bytes))
  }
  const manifest = {schemaVersion:1,kind:'bot',packageId,versionId,name:packageName(botId),displayName:name,
    description,createdAt:new Date().toISOString(),files,botDigest:fileDigest(files)}
  const archive = gzipSync(Buffer.concat([...tarEntry(manifestPath,Buffer.from(JSON.stringify(manifest))),...entries,Buffer.alloc(1024)]),{level:0})
  return {archive,manifest}
}

function readEntries(archive: Uint8Array) {
  const tar = gunzipSync(archive,{maxOutputLength:maxExpanded})
  const entries = new Map<string, Buffer>()
  let pos = 0
  while (pos + 512 <= tar.length) {
    const header = tar.subarray(pos,pos + 512)
    if (header.every(byte => byte === 0)) break
    if (entries.size >= 513 || ![0,48].includes(header.readUInt8(156)) || header.toString('ascii',257,262) !== 'ustar') throw invalid()
    const field = (start: number, length: number) => header.toString('utf8',start,start + length).replace(/\0.*$/s,'')
    const path = [field(345,155),field(0,100)].filter(Boolean).join('/')
    const sizeField = field(124,12).trim(), checksum = field(148,8).trim()
    if (!/^[0-7]+$/.test(sizeField) || !/^[0-7]+$/.test(checksum) || !path ||
        path.startsWith('/') || path.split('/').some(s => !s || s === '.' || s === '..') || entries.has(path)) throw invalid()
    const sum = header.reduce((total,b,i) => total + (i >= 148 && i < 156 ? 32 : b),0)
    if (sum !== parseInt(checksum,8)) throw invalid()
    const size = parseInt(sizeField,8)
    pos += 512
    if (pos + size + padding(size) > tar.length) throw invalid()
    entries.set(path,tar.subarray(pos,pos + size))
    pos += size + padding(size)
  }
  if (tar.length - pos < 1024 || tar.subarray(pos).some(Boolean)) throw invalid()
  return entries
}

export function readShareArchive(archive: Uint8Array, version: ShareDownload) {
  if (archive.length !== version.compressedBytes || sha256(archive) !== version.archiveSha256) throw invalid()
  const entries = readEntries(archive)
  const json = <T,>(path: string): T => {
    if (!entries.has(path)) throw invalid()
    return JSON.parse(textDecoder.decode(entries.get(path)))
  }
  const manifest = json<ReturnType<typeof buildShareArchive>['manifest']>(manifestPath)
  if (manifest.kind !== 'bot' || manifest.schemaVersion !== 1 || manifest.packageId !== version.packageId ||
      manifest.versionId !== version.versionId || manifest.botDigest !== version.packageDigest ||
      !Array.isArray(manifest.files) || entries.size !== manifest.files.length + 1 ||
      fileDigest(manifest.files) !== manifest.botDigest) throw invalid()
  let previous = ''
  for (const file of manifest.files) {
    const entry = entries.get(file.path)
    if (file.path <= previous || file.path === manifestPath || !entry || file.size !== entry.length ||
        sha256(entry) !== file.sha256) throw invalid()
    previous = file.path
  }
  const bot = json<ArchiveBot>(botPath)
  if (bot.schemaVersion !== 1 || !entries.has('SOUL.md') || !Array.isArray(bot.memory)) throw invalid()
  const files: BotTemplate['files'] = {soul:textDecoder.decode(entries.get('SOUL.md'))}
  if (bot.memory.length) {
    files.memory = bot.memory.map(({topic}) => {
      if (typeof topic !== 'string' || !/^[a-z0-9-]{1,64}$/.test(topic) || !entries.has('memory/' + topic + '.md')) throw invalid()
      const content = textDecoder.decode(entries.get('memory/' + topic + '.md'))
      return bot.memory.length === 1 ? content : '# ' + topic + '\n\n' + content
    }).join('\n\n')
  }
  const skills: SharedSkill[]=[], skippedSkills: string[]=[]
  for (const skill of bot.skills || []) {
    const files: SkillDocument[]=[]
    for (const f of manifest.files.filter(f=>f.path.startsWith('skills/'+skill.name+'/'))) {
      const path=f.path.slice(('skills/'+skill.name+'/').length)
      if (f.role!=='skill:'+skill.name || f.executable || f.classification!=='text') continue
      if (isSharedSkillPath(path)) files.push({path,text:textDecoder.decode(entries.get(f.path))})
    }
    try { skills.push(...reviewedSkills([{name:skill.name,files}])) }
    catch { skippedSkills.push(skill.name) }
  }
  let appearance: BotAppearance | undefined
  if(bot.avatar?.image==='avatar.png') {
    const entry=manifest.files.find(f=>f.path==='avatar.png')
    if(entry?.role!=='avatar' || entry.classification!=='binary' || entry.executable) throw invalid()
    appearance={png:entries.get('avatar.png')!.toString('base64')}
  } else if(bot.avatar?.mascot && selectableMascots.includes(bot.avatar.mascot)) appearance={mascot:bot.avatar.mascot,color:bot.avatar.color,outfit:bot.avatar.outfit}
  const template = botTemplate({schedules:bot.schedules,eventSuggestions:bot.eventSuggestions,setupNote:bot.setupNote,tools:bot.tools,connectors:bot.connectors,skills,...(appearance && {appearance}),format:'boteam.bot',version:1,name:bot.name,provider:bot.agentHint,files})
  const omitted = []
  omitted.push(...skippedSkills.map(name=>'skill: '+name))
  if (bot.avatar && !appearance) omitted.push('avatar')
  return {...template,omitted}
}
