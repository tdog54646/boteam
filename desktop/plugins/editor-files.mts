import { accessSync, constants, lstatSync, realpathSync } from 'node:fs'
import { basename, dirname, extname, join } from 'node:path'
import { z } from 'zod'
import { editors, editorTypes } from '../../shared/plugin-editors.mts'
import type { EditorId, PluginFileType } from '../../shared/contracts/plugins.mts'
import { replacePrivateFile } from '../private-files.mts'
import { editorBundle, sampleImage } from './editor-bundle.mts'
import { digest, readRegularFile } from './manifest.mts'

export const maxDocument=64*1024*1024
export type EditorContent={kind:'text';text:string;fileType?:string}|{kind:'bytes';bytes:ArrayBuffer;fileType?:string}
export type EditorDocument={
  id:EditorId; name:string; path?:string; extension:PluginFileType; entry:string; binary:boolean
  readOnly:boolean; bytes:Buffer; hash:string; sample:boolean
}
export function editorSuffix(id:EditorId,name:string) {
  const lower=basename(name).toLowerCase()
  return editorTypes(id).find(ext=>lower.endsWith('.'+ext))
}
const canonical=(path:string)=>join(realpathSync(dirname(path)),basename(path))

function documentFor(id:EditorId,name:string,bytes:Buffer,path?:string,sample=false):EditorDocument {
  const extension=editorSuffix(id,name)
  const spec=editors[id]
  const handler=extension && spec.files.find(file=>file.extensions.includes(extension))
  if(!extension || !handler || bytes.length>maxDocument)throw new Error('编辑器不支持此文件类型或大小。')
  let readOnly=!spec.write.includes(extension)
  if(path && !readOnly) {
    try {accessSync(path,constants.W_OK)} catch {readOnly=true}
  }
  return {id,extension,name,bytes,path,sample,hash:digest(bytes),readOnly,entry:handler.entry,binary:handler.bytes}
}

export function editorDocument(id:EditorId,path:string) {
  const target=canonical(path)
  return documentFor(id,basename(target),readRegularFile(target,maxDocument),target)
}

export function initialDocument(id:EditorId,en:boolean) {
  if (id==='excalidraw')return documentFor(id,en?'Untitled.excalidraw':'未命名.excalidraw',
    editorBundle(id).get('templates/empty.excalidraw')!)
  return documentFor(id,'Checkout.png',sampleImage(),undefined,true)
}

export function documentInput(doc:EditorDocument):EditorContent {
  const fileType=doc.extension
  if(!doc.binary)return {kind:'text',text:new TextDecoder('utf-8',{fatal:true}).decode(doc.bytes),fileType}
  return {kind:'bytes',bytes:Uint8Array.from(doc.bytes).buffer,fileType}
}

export function documentOutput(doc:EditorDocument,content:EditorContent) {
  const result=doc.binary && content.kind==='bytes' && content.bytes instanceof ArrayBuffer ? Buffer.from(content.bytes) :
    !doc.binary && content.kind==='text' && typeof content.text==='string' && content.text.isWellFormed() ? Buffer.from(content.text):null
  if(!result?.length || result.length>maxDocument || doc.readOnly)throw new Error('无法保存编辑器内容。')
  return result
}

function originalHash(path:string) {
  return lstatSync(path,{throwIfNoEntry:false})?digest(readRegularFile(path,maxDocument)):null
}

function publish(target:string,bytes:Buffer,expected:string|null,live:()=>void) {
  const verify=()=>{
    live()
    if (canonical(target)!==target || originalHash(target)!==expected)
      throw new Error('文件已在其他位置修改，请重新载入或另存为。')
  }
  verify()
  replacePrivateFile(target,bytes,{verify,flush:true,mode:lstatSync(target,{throwIfNoEntry:false})?.mode})
}

function matchesSource(doc:EditorDocument,target:string) {
  if(!doc.path)return false
  if(doc.path===target)return true
  const original=lstatSync(doc.path,{throwIfNoEntry:false})
  const file=lstatSync(target,{throwIfNoEntry:false})
  return !!file && original?.dev===file.dev && original.ino===file.ino
}

export function persistDocument(doc:EditorDocument,path:string,bytes:Buffer,live:()=>void) {
  const target=canonical(path)
  const extension=editorSuffix(doc.id,target)
  if(doc.readOnly || !bytes.length || bytes.length>maxDocument || extension!==doc.extension ||
      (doc.path===path && doc.path!==target))throw new Error('请保留原文件类型。')
  publish(target,bytes,matchesSource(doc,target)?doc.hash:originalHash(target),live)
  return documentFor(doc.id,basename(target),bytes,target)
}

const formats:Record<string,string>={
  'image/png':'png','image/svg+xml':'svg',
  'application/vnd.excalidraw+json':'excalidraw','application/vnd.excalidrawlib+json':'excalidrawlib',
}
export function exportFile(id:EditorId,input:unknown) {
  const {suggestedName,mimeType,data}=z.strictObject({
    suggestedName:z.string().min(1).max(240).regex(/^[^./\\:\x00-\x1f][^/\\:\x00-\x1f]*$/),
    mimeType:z.string().max(128),data:z.union([z.string().max(maxDocument),z.instanceof(ArrayBuffer),z.instanceof(Uint8Array)]),
  }).parse(input)
  const ext=formats[mimeType.split(';')[0]!.toLowerCase()]
  if(!ext || !editors[id].export.includes(ext))throw new Error('不支持此导出格式。')
  const name=extname(suggestedName).toLowerCase()==='.'+ext?suggestedName:suggestedName+'.'+ext
  const bytes=typeof data==='string'?Buffer.from(data):data instanceof ArrayBuffer?Buffer.from(data):Buffer.from(data.buffer,data.byteOffset,data.byteLength)
  if(bytes.length>maxDocument || ext==='png' && !bytes.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex')))
    throw new Error('导出文件超出限制或格式错误。')
  if(ext==='excalidraw' || ext==='excalidrawlib'){
    const json:unknown=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes))
    z.object({type:z.literal(ext),version:z.number().int().positive()}).parse(json)
  }
  return {bytes,name,ext}
}

export function persistExport(doc:EditorDocument,path:string,result:ReturnType<typeof exportFile>,live:()=>void) {
  const target=canonical(path)
  if(!editors[doc.id].export.includes(result.ext) || extname(target).toLowerCase()!=='.'+result.ext ||
      basename(target).startsWith('.') || matchesSource(doc,target))
    throw new Error('请选择不同的导出文件。')
  publish(target,result.bytes,originalHash(target),live)
}
