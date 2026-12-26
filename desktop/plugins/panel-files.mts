import { basename,extname } from 'node:path'
import { z } from 'zod'
import { pluginFileTypes } from '../../shared/plugin-file-types.mts'
import { readRegularFile } from './manifest.mts'
import { replacePrivateFile } from '../private-files.mts'

const images=['png','jpg','jpeg','webp']
const textTypes:string[]=pluginFileTypes.filter(ext=>!images.includes(ext))
export const maxFile=2*1024*1024
const allowedName=z.string().min(1).max(100).regex(/^[^./\\:\x00-\x1f][^/\\:\x00-\x1f]*$/)
const suffix=(path:string)=>extname(path).slice(1).toLowerCase()

export function fileType(path:string) {
  const ext=suffix(path)
  return pluginFileTypes.find(value=>value===ext)
}

export function readPanelCopy(path:string) {
  const ext=fileType(path)
  if (!ext) throw new Error('File type not permitted')
  const file=readRegularFile(path,maxFile)
  return {name:basename(path),data:images.includes(ext) ?
    'data:image/'+(ext==='jpg'?'jpeg':ext)+';base64,'+file.toString('base64') :
    new TextDecoder('utf-8',{fatal:true}).decode(file)}
}

export function panelFile(name:string,data:string) {
  const ext=suffix(allowedName.parse(name))
  if (ext==='png') {
    const png=Buffer.from(data,'base64')
    if (png.byteLength>maxFile || !png.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])))
      throw new Error('Invalid PNG')
    return png
  }
  if (!textTypes.includes(ext) || !data.isWellFormed() || Buffer.byteLength(data)>maxFile)
    throw new Error('Invalid text export')
  return Buffer.from(data)
}
export async function chooseFile(dialog:Electron.Dialog,parent:Electron.BrowserWindow,label:string,
  incoming:boolean,payload:unknown,verify:()=>void) {
  if (incoming) {
    const {type}=z.strictObject({type:z.enum(['text','image'])}).parse(payload)
    const extensions=type==='image'?images:textTypes
    const result=await dialog.showOpenDialog(parent,{title:label,message:label,filters:[{name:type,extensions}],
      properties:['openFile','noResolveAliases']})
    verify()
    const path=result.filePaths[0]
    if (result.canceled || !path) return null
    const ext=suffix(path)
    if (!extensions.includes(ext)) throw new Error('File type not permitted')
    return readPanelCopy(path)
  }
  const {name,data}=z.strictObject({name:allowedName,data:z.string().max(maxFile*1.4)}).parse(payload)
  const bytes=panelFile(name,data)
  const ext=suffix(name)
  const result=await dialog.showSaveDialog(parent,{title:label,message:label,defaultPath:name,filters:[{name:ext,extensions:[ext]}]})
  verify()
  if (result.canceled || !result.filePath) return false
  if (suffix(result.filePath)!==ext || basename(result.filePath).startsWith('.')) throw new Error('File extension changed')
  replacePrivateFile(result.filePath,bytes,{verify})
  return true
}
