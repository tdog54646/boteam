import test from 'node:test'
import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import {once} from 'node:events'
import {authFetch,discoverToolAuth} from '../desktop/bot-service-discovery.mts'

const site='https://resource.example.test'
const issuer='https://auth.example.test'
const redirect=(location: string,status=302)=>new Response(null,{status,headers:{location}})
const metadata=(origin: string)=>Response.json({
  issuer:origin,registration_endpoint:origin+'/register',authorization_endpoint:origin+'/authorize',
  token_endpoint:origin+'/token',response_types_supported:['code'],scopes_supported:['offline_access'],
})

test('discovery follows public metadata redirects and retains the selected resource and challenge scope',async()=>{
  const result=await discoverToolAuth(site+'/mcp',async(url,init)=>{
    if(init!.method==='POST')return new Response(null,{status:401,headers:{'www-authenticate':'Bearer scope="reports.read"'}})
    assert.equal(init!.redirect,'manual')
    assert.ok(init && 'dispatcher' in init && init.dispatcher)
    if((url as URL).pathname==='/.well-known/oauth-protected-resource/mcp')return redirect(issuer+'/resource')
    if((url as URL).href===issuer+'/resource')return Response.json({resource:site,authorization_servers:[issuer],scopes_supported:['reports.write']})
    if((url as URL).href===issuer+'/.well-known/oauth-authorization-server')return redirect('/metadata',308)
    if((url as URL).pathname==='/metadata')return metadata(issuer)
    throw Error('Unexpected endpoint')
  },new AbortController().signal)
  assert.equal(result.auth,'browser')
  assert.equal(result.issuer,issuer)
  assert.equal(result.resource,site)
  assert.equal(result.scope,'reports.read offline_access')
})

test('legacy MCP can advertise its issuer at the origin when the resource path returns HTML',async()=>{
  const result=await discoverToolAuth(site+'/mcp',async(url,init)=>{
    if(init!.method==='POST')return new Response(null,{status:401})
    if((url as URL).pathname.startsWith('/.well-known/oauth-protected-resource'))return new Response('<html></html>')
    return metadata(site)
  },new AbortController().signal)
  assert.equal(result.auth,'browser')
  assert.equal(result.issuer,site)
})

test('same-origin OAuth POSTs retain the body on 307 and drop it on 303',async t=>{
  const server=createServer(async(req,res)=>{
    if(req.url==='/register')return res.writeHead(307,{location:'/register/'}).end()
    if(req.url==='/summary')return res.writeHead(303,{location:'/read'}).end()
    let body=''
    for await (const chunk of req)body+=chunk
    return res.end(JSON.stringify({method:req.method,body}))
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(()=>{server.close();server.closeAllConnections()})
  const origin='http://127.0.0.1:'+(server.address()! as import('node:net').AddressInfo).port
  const request=authFetch(origin, undefined, new AbortController().signal)
  const post={method:'POST',body:'test'}
  assert.deepEqual(await (await request(origin+'/register',post)).json(),{method:'POST',body:'test'})
  assert.deepEqual(await (await request(origin+'/summary',post)).json(),{method:'GET',body:''})
})

test('each OAuth hop denies private addresses and keeps credentials on their original origin',async()=>{
  const cases: [string, RequestInit][]=[
    ['https://192.168.0.1/metadata',{}],['http://localhost/token',{}],
    [issuer,{method:'POST',body:'code=test'}],[issuer,{headers:{Authorization:'Bearer test'}}],
    [issuer,{headers:{'X-API-Key':'test'}}],
  ]
  for(const [destination,init] of cases){
    const visited: string[]=[]
    const request=authFetch(site,async url=>{
      visited.push((url as URL).href)
      return (url as URL).pathname==='/one' ? redirect('/two',307) : redirect(destination,308)
    }, new AbortController().signal)
    await assert.rejects(request(site+'/one',init))
    assert.deepEqual(visited,[site+'/one',site+'/two'])
  }
})

test('OAuth redirect loops stop after five hops',async()=>{
  let calls=0
  const request=authFetch(site,async()=>{calls++;return redirect('/same')}, new AbortController().signal)
  await assert.rejects(request(site+'/same'))
  assert.equal(calls,6)
})
