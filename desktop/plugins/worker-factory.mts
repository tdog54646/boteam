import { utilityProcess } from 'electron'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { SpawnWorker } from './workers.mts'

export const spawnWorker:SpawnWorker=(receive,end)=>{
  const child=utilityProcess.fork(join(import.meta.dirname,'worker-entry.cjs'),[],{
    cwd:tmpdir(),env:{LANG:'en_US.UTF-8'},stdio:'ignore',serviceName:'BoTeam plugin',
    execArgv:['--max-old-space-size=128'],
  })
  let timer:NodeJS.Timeout|undefined
  child.on('message',receive)
  child.once('exit',()=>{clearTimeout(timer);end()})
  return {send:wire=>child.postMessage(wire),stop(){
    timer=setTimeout(()=>{child.kill()},2000)
    try {child.postMessage(JSON.stringify({kind:'stop'}))} catch {child.kill()}
  }}
}
