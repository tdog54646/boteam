import type { EditorId, NavigationIcon, PluginCategory, PluginFileType, PluginText } from './contracts/plugins.mts'

export interface EditorDefinition {
  name: PluginText
  version: string
  icon: NavigationIcon
  category: PluginCategory
  description: PluginText
  files: {extensions:PluginFileType[]; entry:string; bytes:boolean; title:string}[]
  cover: string
  screenshots: string[]
  storage: boolean
  write: PluginFileType[]
  export: string[]
}
export const editors: Record<EditorId,EditorDefinition> = {
  excalidraw:{
    name:'Excalidraw',version:'2.7.0',icon:'pen-tool',category:'productivity',
    description:{
      zh:'绘制手绘风格的流程图、线框图和架构图。编辑 Excalidraw 画布、Obsidian 笔记，以及嵌入了画布的 SVG 和 PNG 图像。',
      en:'Draw and edit Excalidraw diagrams, Obsidian .excalidraw.md notes, and .excalidraw.svg and .excalidraw.png images.',
    },
    files:[
      {extensions:['excalidraw','excalidraw.json'],entry:'index.html',bytes:false,title:'Excalidraw'},
      {extensions:['excalidraw.md'],entry:'markdown.html',bytes:false,title:'Excalidraw'},
      {extensions:['excalidraw.svg'],entry:'image.html',bytes:false,title:'Excalidraw'},
      {extensions:['excalidraw.png'],entry:'image.html',bytes:true,title:'Excalidraw'},
    ],
    cover:'cover.png',screenshots:['editing.png','dark.png'],storage:true,
    write:['excalidraw','excalidraw.json','excalidraw.md','excalidraw.svg','excalidraw.png'],export:['png','svg','excalidraw','excalidrawlib'],
  },
  'image-markup':{
    name:{zh:'图片标注',en:'Image Markup'},version:'2.0.1',icon:'image',category:'productivity',
    description:{
      zh:'用画笔、荧光笔、箭头、矩形、椭圆、文字和编号步骤标注图片，遮盖敏感信息。将可编辑标注保存到图片中，或导出副本。',
      en:'Annotate images with pen, highlighter, arrows, shapes, text, numbered steps and redaction. Keep editable markup in the image or export a copy.',
    },
    files:[{extensions:['png','jpg','jpeg','webp','gif','bmp','avif'],entry:'index.html',bytes:true,title:'Markup'}],
    cover:'cover.webp',screenshots:[],storage:false,write:['png','jpg','jpeg'],export:['png'],
  },
}

export const editorTypes=(id:EditorId)=>editors[id].files.flatMap(file=>file.extensions)
