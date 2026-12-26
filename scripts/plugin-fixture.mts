import { mkdir,writeFile } from 'node:fs/promises'
import { delimiter, join } from 'node:path'
import { Workspace } from '../desktop/workspace.mts'
import { agentCatalog } from '../shared/agent-catalog.mts'

// Preview and offline acceptance share a temporary home without a real agent,
// account credentials, developer environment variables, or a system Keychain.
export function pluginEnvironment(home:string) {
  const bin=join(home,'.local','bin')
  return {
    HOME:home,USERPROFILE:home,PATH:[bin,'/usr/bin','/bin'].join(delimiter),
    ...Object.fromEntries(['LANG','LC_ALL','DISPLAY','WAYLAND_DISPLAY','XDG_RUNTIME_DIR','TMPDIR','SystemRoot']
      .filter(k=>process.env[k]).map(k=>[k,process.env[k]])),
  }
}

export async function seedPluginProfile(root:string,home:string,prepare?:(ws:Workspace)=>Promise<void>,claude?:string) {
  const bin=join(home,'.local','bin')
  const provider=claude?'claude':'opencode'
  await mkdir(bin,{recursive:true})
  await writeFile(join(bin,provider),claude?'#!'+process.execPath+'\n'+claude:'#!/bin/sh\nexit 0\n',{mode:0o700,flag:'wx'})
  const ws=new Workspace({root,adapters:{}})
  try {
    for (const agent of agentCatalog) if (agent.id!==provider)
      await ws.handle('setAgentSettings',{provider:agent.id,enabled:false})
    await ws.handle('setAgentSettings',{defaultAgent:provider})
    ws.db.run('INSERT INTO accounts(id,provider,identity,info) VALUES(?,?,?,?)',
      'fixture',provider,claude?'native:claude':'local-fixture',JSON.stringify({status:'ready',source:home,managed:false,bin:join(bin,provider)}))
    await ws.handle('finishOnboarding')
    await prepare?.(ws)
  } finally {await ws.close()}
}
