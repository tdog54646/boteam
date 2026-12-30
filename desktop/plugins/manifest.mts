import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { allBuiltins } from './bundles.mts'
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs'
import { z } from 'zod'
import { editorIds, navigationIcons, pluginExtensions, pluginFileTypes } from '../../shared/plugin-file-types.mts'
import type { PluginCapability, PluginManifest, PluginSetting, PluginText, PluginValue } from '../../shared/contracts/plugins.mts'

export const maxBytes = 256 * 1024
export const hostVersion = '1.1.0'
export const capability = z.enum(['draft.insert','items.readCounts','service.check','storage.local','file.open','file.save',
  'panel.open','worker.run','events.task','tool.use'])
export const identifier = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/).refine(id=>!['prototype','constructor'].includes(id))
export const versionNumber = z.string().regex(/^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/)
export const digestString = z.string().regex(/^[a-f0-9]{64}$/)
const display = (max: number) => z.string().max(max).refine(s=>s.isWellFormed() && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u.test(s))
const label = (max: number) => display(max).refine(s=>!!s.trim() && !/[\n\r\t]/.test(s))
function localized(max: number, multiline = false) {
  const field = multiline ? display(max).refine(s=>!!s.trim()) : label(max)
  return z.union([field,z.strictObject({zh:field,en:field})])
}
const title = localized(80)
const contribution = {id:identifier,title}
const setting = {id:identifier,label:title}
const code=display(196608).refine(text=>!!text.trim())
const openWith=z.array(z.enum(pluginExtensions)).min(1).max(pluginExtensions.length).optional()
const navigation=z.strictObject({icon:z.enum(navigationIcons)}).optional()
const runtime=z.strictObject({
  openWith,navigation,
  scope:z.enum(['workspace','private']),
  features:z.array(z.enum(['storage.local','file.open','file.save','items.readCounts'])).max(4),
  panel:z.union([z.strictObject({html:display(98304),css:display(98304),script:code}),
    z.strictObject({editor:z.enum(editorIds),integrity:digestString})]),
  worker:z.strictObject({script:code,events:z.array(z.enum(['task.finished','settings.changed'])).max(2)}).optional(),
  tool:z.strictObject({backend:z.enum(['worker','https']),name:z.string().regex(/^[a-z][a-z0-9_]{0,47}$/),description:label(320)}).optional(),
})
export const manifestSchema = z.strictObject({
  manifestVersion:z.literal([1,2]), apiVersion:z.literal([1,2]), engines:z.strictObject({boteam:versionNumber}),
  id:identifier, name:title, author:label(80), version:versionNumber, description:localized(500),
  category:z.enum(['productivity','writing','coding','language','planning','integration','reference']),
  execution:z.enum(['data','declarative','sandboxed-ui','trusted-worker']),
  runtime:runtime.optional(),
  capabilities:z.array(z.strictObject({id:capability,required:z.boolean(),reason:localized(240)})).max(10),
  contributes:z.strictObject({
    templates:z.array(z.strictObject({...contribution,text:localized(8000,true)})).max(64).default([]),
    commands:z.array(z.strictObject({...contribution,action:z.literal('draft.insert'),template:identifier})).max(64).default([]),
    cards:z.array(z.strictObject({...contribution,action:z.literal('items.readCounts'),command:identifier.optional(),
      showCompleted:identifier.optional()})).max(64).default([]),
    serviceRefs:z.array(z.strictObject(contribution)).max(64).default([]),
  }),
  settings:z.array(z.discriminatedUnion('type',[
    z.strictObject({...setting,type:z.literal('boolean'),default:z.boolean()}),
    z.strictObject({...setting,type:z.literal('text'),default:display(240)}),
    z.strictObject({...setting,type:z.literal('enum'),values:z.array(label(64)).min(1).max(24),default:label(64)}),
  ])).max(24).default([]),
}) satisfies z.ZodType<PluginManifest>

export function valueFor(setting: PluginSetting, input: unknown): PluginValue {
  if (setting.type==='boolean' && typeof input==='boolean') return input
  if (setting.type==='text' && typeof input==='string' && display(240).safeParse(input).success) return input
  if (setting.type==='enum' && typeof input==='string' && setting.values.includes(input)) return input
  throw new Error('插件设置与声明不符。')
}

export function localize(text: PluginText, language?: string) {
  return typeof text==='string' ? text : language==='en' ? text.en : text.zh
}

export function compareVersions(a: string, b: string) {
  const parts=b.split('.')
  for (const [i,value] of a.split('.').entries()) {
    const difference=Number(value)-Number(parts[i])
    if (difference) return difference
  }
  return 0
}

export const summary=z.strictObject({id:identifier,name:title,author:label(80),description:localized(500,true),version:versionNumber,
  execution:z.enum(['data','declarative','sandboxed-ui','trusted-worker']),scope:z.enum(['workspace','private']).optional(),openWith,navigation,editor:z.enum(editorIds).optional(),category:z.enum(['productivity','writing','coding','language','planning','integration','reference'])})
export const basicInfo = ({id,name,author,description,version,execution,category,runtime}:PluginManifest) =>
  ({id,name,author,description,version,execution,category,...(runtime && {scope:runtime.scope}),...(runtime?.openWith && {openWith:runtime.openWith}),
    ...(runtime?.navigation && {navigation:runtime.navigation}),...(runtime && 'editor' in runtime.panel && {editor:runtime.panel.editor})})

export const digest = (bytes: Uint8Array|string) => createHash('sha256').update(bytes).digest('hex')

// After syntax validation, walk string tokens (including escaped keys) before
// the parsed object can be used. JSON.parse alone silently keeps the last key.
export function validateKeys(source: string) {
  const levels: Set<string>[] = []
  for (const token of source.matchAll(/"(?:[^"\\]|\\.)*"|[[\]{}]/g)) {
    const part=token[0]
    if (part==='{' || part==='[') {
      if (levels.length>=8) throw new Error('插件清单嵌套超过 8 层。')
      levels.push(new Set())
    } else if (part==='}' || part===']') levels.pop()
    else {
      let next=token.index+part.length
      while (/\s/.test(source.charAt(next))) next++
      if (source[next]!==':') continue
      const keys=levels.at(-1)
      const key: string=JSON.parse(part)
      if (!keys || keys.has(key) || ['__proto__','prototype','constructor'].includes(key))
        throw new Error('插件清单含重复或保留字段。')
      keys.add(key)
    }
  }
}

export function parsePlugin(input: Uint8Array) {
  if (!input.length || input.length>maxBytes) throw new Error('插件清单不能为空或超过 256 KiB。')
  const bytes=Buffer.from(input)
  let text, value:unknown
  try {
    text=new TextDecoder('utf-8',{fatal:true}).decode(bytes)
    value=JSON.parse(text)
  } catch { throw new Error('请选择 UTF-8 编码的 JSON 插件清单。') }
  validateKeys(text)
  const parsed=manifestSchema.safeParse(value)
  if (!parsed.success) {
    const issue=parsed.error.issues[0]
    throw new Error('插件清单字段无效或包含未支持的权限、脚本。请检查 '+(issue?.path.join('.') || 'manifest')+'。')
  }
  const manifest=parsed.data
  if (compareVersions(manifest.engines.boteam,hostVersion)>0) throw new Error('请升级 BoTeam 后再安装此插件。')
  const {templates,commands,cards,serviceRefs}=manifest.contributes
  const contributions=[...templates,...commands,...cards,...serviceRefs]
  if ((!manifest.runtime && !contributions.length) || contributions.length>64 ||
      new Set(contributions.map(entry=>entry.id)).size!==contributions.length)
    throw new Error('需要 1 至 64 个具有唯一标识的插件项目。')
  const expected=new Set<PluginCapability>()
  if (commands.length) expected.add('draft.insert')
  if (cards.length) expected.add('items.readCounts')
  if (serviceRefs.length) expected.add('service.check')
  const spec=manifest.runtime
  let execution:PluginManifest['execution']=expected.size ? 'declarative' : 'data'
  if (spec) {
    // The packaged document bridge is reserved for the reviewed editor bundles.
    // Validate on import AND each time the stored version is read at launch.
    if ('editor' in spec.panel && !isDeepStrictEqual(manifest,allBuiltins.find(item=>item.id===manifest.id)))
      throw new Error('系统编辑器的清单与本机版本不一致。请从系统默认目录安装。')
    const {scope,features,worker,tool}=spec
    const events=worker?.events??[]
    if (manifest.manifestVersion!==2 || contributions.length || manifest.capabilities.some(c=>!c.required) ||
        new Set(features).size!==features.length || new Set(events).size!==events.length ||
        (spec.navigation && scope!=='workspace') ||
        ('editor' in spec.panel ? scope!=='workspace' || !!worker || !!tool || !spec.openWith :
          spec.openWith?.some(ext=>!pluginFileTypes.some(type=>type===ext))) ||
        (spec.openWith && (scope!=='workspace' || !features.includes('file.open') || new Set(spec.openWith).size!==spec.openWith.length)) ||
        (scope!=='private' && (features.includes('items.readCounts') || events.includes('task.finished') || tool)) ||
        (tool?.backend==='worker' && !worker))
      throw new Error('插件面板、工具或事件的范围与声明不匹配。')
    execution=worker ? 'trusted-worker' : 'sandboxed-ui'
    expected.add('panel.open')
    for(const key of features) expected.add(key)
    if (worker) expected.add('worker.run')
    if (events.includes('task.finished')) expected.add('events.task')
    if (tool) expected.add('tool.use')
  }
  if (manifest.manifestVersion!==(spec?2:1) || manifest.apiVersion!==manifest.manifestVersion ||
      manifest.execution!==execution || manifest.capabilities.length!==expected.size ||
      manifest.capabilities.some(c=>!expected.delete(c.id))) throw new Error('插件执行等级或申请权限与实际功能不一致。')
  if (commands.some(c=>!templates.some(t=>t.id===c.template)) ||
      cards.some(c=>c.command && !commands.some(command=>command.id===c.command) ||
        c.showCompleted && !manifest.settings.some(s=>s.type==='boolean' && s.id===c.showCompleted)))
    throw new Error('插件引用了不存在的模板、命令或设置。')
  if (new Set(manifest.settings.map(s=>s.id)).size!==manifest.settings.length) throw new Error('插件设置标识重复。')
  for (const item of manifest.settings) valueFor(item,item.default)
  return {manifest,bytes,digest:digest(bytes)}
}
export type ParsedPlugin = ReturnType<typeof parsePlugin>

export function readPluginFile(path:string) {
  return readRegularFile(path,maxBytes)
}
export function readRegularFile(path:string,limit:number) {
  const initial=lstatSync(path)
  if (!initial.isFile() || initial.nlink!==1) throw new Error('请选择普通文件。')
  const fd=openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const file=fstatSync(fd)
    if (!file.isFile() || file.nlink!==1 || file.ino!==initial.ino || file.dev!==initial.dev || file.size>limit)
      throw new Error('文件已变化或超过大小限制。')
    const bytes=Buffer.alloc(file.size+1)
    let count=0
    while (count<bytes.length) {
      const size=readSync(fd,bytes,count,bytes.length-count,null)
      if (!size) break
      count+=size
    }
    if (count!==file.size) throw new Error('插件文件已变化，请重新选择。')
    return bytes.subarray(0,count)
  } finally { closeSync(fd) }
}
