/** Guest API for v2 panels. Access is checked separately on every request. */
interface PluginPanel {
  info():Promise<{version:string; language:"zh"|"en"; dark:boolean; scale:number;
    settings:Record<string,string|boolean>; toolReady:boolean}>
  read():Promise<{revision:number; value:string|null}>
  write(previousRevision:number, value:string):Promise<number>
  initialFile():Promise<{name:string; data:string}|null>
  openFile(type?:"text"|"image"):Promise<{name:string; data:string}|null>
  saveFile(name:string, data:string):Promise<boolean>
  counts():Promise<Record<"planned"|"working"|"waiting"|"needs_you"|"done"|"canceled",number>>
  worker(action:string,input?:unknown):Promise<unknown>
  search(query:string):Promise<string[]|null>
  close():Promise<void>
}
interface Window {readonly plugin:PluginPanel}
declare const plugin:PluginPanel
