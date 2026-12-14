import { hasKey } from '../shared/guards.mts'
import { errorCode } from './errors.mts'
import { constants } from 'node:fs'
import { lstat, mkdir, open, readdir, realpath, symlink } from 'node:fs/promises'
import { basename, join } from 'node:path'

import type { BotSkill } from '../shared/contracts/bot-resources.mts'
export type { BotSkill }

type SkillMetadata = Pick<BotSkill, 'name' | 'description'>
type SkillFile = Pick<BotSkill, 'name' | 'description' | 'path' | 'folder'>

const roots = {agents:'.agents',claude:'.claude'}
const maxBytes = 256 * 1024

async function namedStat(path: string) {
  try { return await lstat(path) } catch (error) {
    if (errorCode(error) === 'ENOENT' || errorCode(error) === 'ENOTDIR') return null
    throw error
  }
}

// Never write through existing links in the Bot's skills roots, or replace an existing entry.
async function folder(root: string, parts: string[], create: boolean) {
  let path = root
  for (const part of parts) {
    path = join(path,part)
    if (create) {
      try { await mkdir(path,{mode:0o700}) } catch (error) { if (errorCode(error) !== 'EEXIST') throw error }
    }
    if (!(await namedStat(path))?.isDirectory()) return null
  }
  return path
}

export async function botOwnSkillsFolder(home: string) {
  const root = await realpath(home)
  const directory = await folder(root,['skills'],true)
  if (!directory) throw new Error('Bot 的 skills 路径已被其他文件占用。')
  return directory
}

function metadata(text: string) {
  const header = /^---[^\S\n]*\n([\s\S]*?)\n---[^\S\n]*(?:\n|$)/u.exec(text.replace(/^\uFEFF/,'').replace(/\r\n?/g,'\n'))?.[1]
  if (!header) return null
  const values: SkillMetadata = { name: '', description: '' }
  const lines = header.split('\n')
  for (let i=0;i<lines.length;i++) {
    const line = lines[i]
    if (!line) continue
    const match = /^(name|description):\s*(.*?)\s*$/u.exec(line)
    if (!match?.[1] || !hasKey(values,match[1]) || match[2] === undefined) continue
    let value = match[2]
    if (/^[|>][-+]?$/u.test(value)) {
      const block = []
      for (;;) {
        const next = lines[i+1]
        if (next === undefined || !/^(?:\s|$)/u.test(next)) break
        block.push(next.trim())
        i++
      }
      value = block.join(' ')
    } else if (/^".*"$/u.test(value)) value = value.slice(1,-1).replace(/\\(["\\])/gu,'$1')
    else if (/^'.*'$/u.test(value)) value = value.slice(1,-1).replace(/''/gu,"'")
    values[match[1]] = value.trim().replace(/\s+/gu,' ')
  }
  return values.name && values.description ? values : null
}

async function readSkill(directory: string) {
  let file
  try {
    const path = join(directory,'SKILL.md')
    if (!(await namedStat(path))?.isFile()) return null
    file = await open(path,constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const stat = await file.stat()
    if (!stat.isFile()) return null
    const buffer = Buffer.alloc(Math.min(stat.size,maxBytes))
    const {bytesRead} = await file.read(buffer)
    const fields = metadata(buffer.toString('utf8',0,bytesRead))
    return fields && {...fields,folder:directory,path}
  } catch (error) {
    if (['ENOENT','ENOTDIR','ELOOP','EACCES','EPERM'].includes(errorCode(error) ?? '')) return null
    throw error
  } finally { await file?.close() }
}

async function agentSkills(root: string) {
  const found = new Map<string, SkillFile>()
  const visited = new Set<string>()
  async function walk(dir: string, depth: number) {
    if (visited.has(dir)) return
    visited.add(dir)
    for (const entry of await readdir(dir,{withFileTypes:true})) {
      if (entry.name.startsWith('.') || !(entry.isDirectory() || entry.isSymbolicLink())) continue
      const path = await realpath(join(dir,entry.name)).catch(()=>null)
      if (!path || !(await namedStat(path))?.isDirectory()) continue
      const skill = await readSkill(path)
      if (skill) found.set(path,skill)
      else if (depth<4 && !entry.isSymbolicLink()) await walk(path,depth+1)
    }
  }
  await walk(root,1)
  return found
}

export async function botOwnSkills(home: string) {
  const root = await realpath(home)
  const own = await folder(root,['skills'],false)
  const entries = own ? await readdir(own,{withFileTypes:true}) : []
  const skills = new Map<string, BotSkill>()
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue
    const skill = await readSkill(join(own!,entry.name))
    if (skill) skills.set(skill.folder,{...skill,own:true,loadedBy:[]})
  }
  const shared = [...skills.values()]
  for (const [agent,hidden] of Object.entries(roots)) {
    const target = await folder(root,[hidden,'skills'],shared.length>0)
    if (!target) continue
    for (const skill of shared) {
      try { await symlink(skill.folder,join(target,basename(skill.folder)),process.platform==='win32' ? 'junction' : 'dir') }
      catch (error) { if (errorCode(error) !== 'EEXIST') throw error }
    }
    for (const skill of (await agentSkills(target)).values()) {
      if (!skills.has(skill.folder)) skills.set(skill.folder,{...skill,own:false,loadedBy:[]})
      skills.get(skill.folder)!.loadedBy.push(agent)
    }
  }
  return {directory:join(root,'skills'),skills:[...skills.values()].sort((a,b)=>a.name.localeCompare(b.name))}
}

export function botSkillPrompt(skills: BotSkill[], provider: string, prompt: string) {
  const agent = provider==='claude' ? 'claude' : 'agents'
  const available = skills.filter(skill=>skill.loadedBy.includes(agent))
    .map(({name,description,path})=>({name,description,path}))
  return available.length ? '当前 Bot 可用的本地技能如下。任务匹配时读取对应 SKILL.md，按需使用。\n'+
    JSON.stringify(available)+'\n\n'+prompt : prompt
}
