import { partial } from './fixtures/partial.mts'
import { fixtureAdapter } from './fixtures/agent-adapter.mts'
import type { Payload } from '../shared/ipc.mts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import { z } from 'zod'
import { Workspace } from '../desktop/workspace.mts'

test('Linear signs in through its browser callback, obtains the current MCP user, refreshes once and invalidates only the selected account',async t=>{
  const root=await mkdtemp(join(tmpdir(),'boteam-linear-'))
  const site='https://mcp.linear.app', url=site+'/mcp', accounts=new Map()
  let user='reader-a', challenge: string | null, refreshes=0
  const reads: string[]=[]
  const safeStorage={isEncryptionAvailable:()=>true,encryptString:(v: string)=>Buffer.from(v).reverse(),decryptString:(v: Buffer)=>Buffer.from(v).reverse().toString()}
  const openServiceUrl=async (raw: string)=>{
    const consent=new URL(raw)
    assert.equal(consent.origin+consent.pathname,site+'/authorize')
    challenge=consent.searchParams.get('code_challenge')
    const callback=new URL(consent.searchParams.get('redirect_uri')!)
    callback.search=new URLSearchParams({code:'accepted',state:consent.searchParams.get('state')!}).toString()
    assert.equal((await fetch(callback)).status,200)
  }
  const serviceRequest=async(raw: string | URL,init: RequestInit={})=>{
    assert.ok(raw instanceof URL)
    const path=raw.pathname
    if(path.startsWith('/.well-known/oauth-protected-resource')) return Response.json({resource:url,authorization_servers:[site]})
    if(path==='/.well-known/oauth-authorization-server') return Response.json({issuer:site,authorization_endpoint:site+'/authorize',registration_endpoint:site+'/register',
      token_endpoint:site+'/token',response_types_supported:['code'],code_challenge_methods_supported:['S256']})
    if(path==='/register') return Response.json({...JSON.parse(init.body as string),client_id:'linear-test'})
    if(path==='/token'){
      const fields=new URLSearchParams(init.body as string)
      if(fields.get('grant_type')==='refresh_token'){
        const id=fields.get('refresh_token')
        refreshes++
        accounts.set('renewed-'+id,id)
        return Response.json({access_token:'renewed-'+id,refresh_token:id,token_type:'Bearer',expires_in:3600})
      }
      assert.equal(createHash('sha256').update(fields.get('code_verifier')!).digest('base64url'),challenge)
      accounts.set('first-'+user,user)
      return Response.json({access_token:'first-'+user,refresh_token:user,token_type:'Bearer',expires_in:0})
    }
    assert.equal(raw.href,url)
    const token=new Headers(init.headers).get('authorization')?.replace(/^Bearer /,'')
    const id=accounts.get(token)
    if(!id)return new Response(null,{status:401,headers:{'www-authenticate':'Bearer'}})
    if(init.method==='GET')return new Response(null,{status:405})
    const request=new Request(raw,{method:init.method,headers:init.headers,body:init.body})
    const server=new McpServer({name:'Linear',version:'test'})
    server.registerTool('get_user',{inputSchema:{query:z.string()}},async({query})=>{
      assert.equal(query,'me')
      reads.push(id)
      return {content:[{type:'text',text:JSON.stringify({id,displayName:id.toUpperCase()})}]}
    })
    const transport=new WebStandardStreamableHTTPServerTransport({sessionIdGenerator:undefined,enableJsonResponse:true})
    await server.connect(transport)
    try{return await transport.handleRequest(request)}finally{await server.close()}
  }
  const makeWorkspace=()=>new Workspace(partial({root,safeStorage,openServiceUrl,serviceRequest,adapters:{codex:fixtureAdapter({})}}))
  let ws=makeWorkspace()
  t.after(async()=>{await ws.close();await rm(root,{recursive:true,force:true})})
  ws.db.run("INSERT INTO accounts(id,provider,identity,info) VALUES('local','codex','owner',?)",JSON.stringify({status:'ready'}))
  const bot=await ws.handle('createBot',{name:'Alpha',accountId:'local'})
  const other=await ws.handle('createBot',{name:'Beta',accountId:'local'})
  const action=<K extends Extract<Payload<'botServices'>, { action: 'nativeConnector' }>['operation']>(id: string,operation: K,extra={}) => ws.handle('botServices', {id,provider:'linear',action:'nativeConnector',operation,...extra} as Extract<Payload<'botServices'>, { action: 'nativeConnector' }> & { operation: K })
  await action(bot,'login')
  user='reader-b'
  await action(bot,'login')
  assert.deepEqual(reads,['reader-a','reader-b'])
  await ws.close()
  ws=makeWorkspace()
  assert.deepEqual((await action(bot,'status')).accounts.map(a=>[a.id,a.label,a.state]),[
    ['reader-a','READER-A','connected'],['reader-b','READER-B','connected']])
  assert.deepEqual((await action(other,'status')).accounts,[])
  const relay=await ws.botServices.native(bot,[],new AbortController().signal)
  t.after(()=>relay.close!())
  assert.deepEqual(relay.servers.map(row=>row.name),['linear','linear_2'])
  const rpc=(address: string | undefined)=>fetch(address!,{method:'POST',headers:{'content-type':'application/json',accept:'application/json, text/event-stream'},
    body:JSON.stringify({id:1,jsonrpc:'2.0',method:'tools/call',params:{name:'get_user',arguments:{query:'me'}}})})
  assert.deepEqual(await Promise.all([rpc(relay.servers[0]!.url),rpc(relay.servers[0]!.url)]).then(rs=>rs.map(r=>r.status)),[200,200])
  assert.equal(refreshes,1)
  assert.equal(reads.at(-1),'reader-a')
  await action(bot,'disconnect',{accountId:'reader-a'})
  assert.equal((await rpc(relay.servers[0]!.url)).status,502)
  assert.equal((await rpc(relay.servers[1]!.url)).status,200)
  assert.equal(reads.at(-1),'reader-b')
  assert.deepEqual((await action(bot,'status')).accounts.map(a=>a.id),['reader-b'])
})
