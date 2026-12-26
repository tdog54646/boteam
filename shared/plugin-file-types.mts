// Third-party panels exchange small text or image copies. Only the packaged
// document editors have a binary document session and compound suffixes.
export const pluginFileTypes=['txt','md','json','csv','tsv','log','yaml','yml','xml','diff','png','jpg','jpeg','webp'] as const
export const pluginExtensions=[...pluginFileTypes,'excalidraw','excalidraw.json','excalidraw.md','excalidraw.svg','excalidraw.png',
  'gif','bmp','avif'] as const
export const editorIds=['excalidraw','image-markup'] as const
export const navigationIcons=['pen-tool','file-text','table','image','database','blocks','clock','code','notebook','chart'] as const
