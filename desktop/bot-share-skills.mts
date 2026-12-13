import type { SharedSkill, SkillDocument, SkillPreview } from './bot-share-types.mts'
import {createHash} from 'node:crypto'
import {constants,lstatSync,mkdirSync,mkdtempSync,renameSync,rmSync,writeFileSync} from 'node:fs'
import {lstat,open,readdir,realpath} from 'node:fs/promises'
import {dirname,join} from 'node:path'
import {parseDocument} from 'yaml'
import {scanBotText,withoutUnsafeText} from './bot-share-text.mts'

const skillName=/^[a-z0-9][a-z0-9-]{0,63}$/
const skipNames=new Set(['agents.md','claude.md','gemini.md'])
const invalid=()=>new Error('分享技能包含无效的文档、名称或大小。')
export function isSharedSkillPath(path: unknown): path is string {
  if(typeof path!=='string' || !path || Buffer.byteLength(path)>225 || /[\\:\x00-\x1f]/.test(path)) return false
  const parts=path.split('/')
  const first=parts[0], last=parts.at(-1)
  if(!first || !last) return false
  return parts.length<=12 && parts.every(p=>p && !p.startsWith('.') && Buffer.byteLength(p)<=100) &&
    first.toLowerCase()!=='agents' && !skipNames.has(last.toLowerCase()) && /\.(?:md|markdown|txt)$/i.test(path)
}
function safeDocument(name: string, path: string, raw: unknown) {
  if(typeof raw!=='string' || raw.includes('\0') || Buffer.byteLength(raw)>256*1024) throw invalid()
  let text=raw.replace(/\r\n?/g,'\n').replace(/[^\n\t]+/gu,withoutUnsafeText)
  if(path==='SKILL.md') {
    const front=/^---[^\S\n]*\n([\s\S]*?)\n---[^\S\n]*(?:\n|$)/.exec(text)
    if(!front?.[1]) throw invalid()
    const doc=parseDocument(front[1],{uniqueKeys:true,merge:false,customTags:[]})
    const data: { name?: unknown, description?: unknown } | null = doc.errors.length ? null : doc.toJS({maxAliasCount:0})
    if(data?.name!==name || typeof data.description!=='string' || !data.description.trim()) throw invalid()
    text='---\nname: '+name+'\ndescription: '+JSON.stringify(data.description.trim().replace(/\s+/g,' '))+'\n---\n'+text.slice(front[0].length)
  }
  if(scanBotText(text).some(f=>f.kind==='secret')) throw new Error('所选技能文档可能含有凭据，请核对后再分享。')
  return text
}

export function reviewedSkills(skills: SharedSkill[]): SharedSkill[] {
  if (!Array.isArray(skills) || skills.length>64) throw invalid()
  const names=new Set<string>()
  let count=0,bytes=0
  return skills.map(({name,files})=>{
    if(!skillName.test(name) || typeof name!=='string' || names.has(name) || !Array.isArray(files))throw invalid()
    names.add(name)
    const paths=new Set<string>()
    const docs=files.map(file=>{
      if(!isSharedSkillPath(file?.path) || paths.has(file.path.toLowerCase()))throw invalid()
      paths.add(file.path.toLowerCase())
      const text=safeDocument(name,file.path,file.text)
      bytes+=Buffer.byteLength(text)
      if(++count>480 || bytes>8*1024*1024)throw invalid()
      return {path:file.path,text}
    }).sort((a,b)=>a.path.localeCompare(b.path))
    if(!docs.some(f=>f.path==='SKILL.md'))throw invalid()
    return {name,files:docs}
  })
}

export async function previewShareSkills(home: string): Promise<SkillPreview[]> {
  const root=join(await realpath(home),'skills')
  if(!(await lstat(root).catch(()=>null))?.isDirectory())return []
  const result: SkillPreview[]=[]
  for(const entry of (await readdir(root,{withFileTypes:true})).slice(0,256)) {
    if(!entry.isDirectory() || !skillName.test(entry.name))continue
    const files: SkillDocument[]=[]
    try {
      let size=0,visited=0
      const read=async(folder: string, relative: string): Promise<void>=>{
        if(await realpath(folder)!==folder) throw invalid()
        for(const f of await readdir(folder,{withFileTypes:true})){
          if(++visited>512)throw invalid()
          const path=relative+f.name
          if(f.name.startsWith('.') || path.split('/').length>12)continue
          const abs=join(folder,f.name)
          if(f.isDirectory() && path.toLowerCase()!=='agents') await read(abs,path+'/')
          else if(f.isFile() && isSharedSkillPath(path)){
            const file=await open(abs,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
            try {
              const s=await file.stat()
              if(!s.isFile() || s.nlink!==1 || s.size>256*1024 || (size+=s.size)>2*1024*1024)throw invalid()
              const buffer=Buffer.alloc(s.size)
              if((await file.read(buffer,0,s.size,0)).bytesRead!==s.size)throw invalid()
              files.push({path,text:new TextDecoder('utf-8',{fatal:true}).decode(buffer)})
            } finally {await file.close()}
          }
        }
      }
      await read(join(root,entry.name),'')
      const [skill]=reviewedSkills([{name:entry.name,files}])
      if(!skill)throw invalid()
      result.push({...skill,revision:createHash('sha256').update(JSON.stringify(skill)).digest('hex')})
    } catch {result.push({name:entry.name,unavailable:true})}
    if(result.length===64)break
  }
  return result
}

export function installShareSkills(home: string, skills?: SharedSkill[]) {
  if(!skills?.length) return
  const target=join(home,'skills')
  // This path is only used during creation, before the new bot has taken any work.
  if(lstatSync(target,{throwIfNoEntry:false}))throw new Error('新 Bot 的技能目录已被占用。')
  const stage=mkdtempSync(join(home,'.import-skills-'))
  try {
    for(const {name,files} of reviewedSkills(skills)) for(const {path,text} of files){
      const output=join(stage,name,path)
      mkdirSync(dirname(output),{recursive:true,mode:0o700})
      writeFileSync(output,text,{flag:'wx',mode:0o600})
    }
    renameSync(stage,target)
  } finally {rmSync(stage,{recursive:true,force:true})}
}
