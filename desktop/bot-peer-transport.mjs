import { X509Certificate, randomBytes } from 'node:crypto'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { request } from 'node:https'
import { checkServerIdentity } from 'node:tls'
import { isIP } from 'node:net'
import { networkInterfaces, tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { validId } from '../shared/bot-peer-member.mjs'
import { maxBotTemplateBytes } from './bot-sharing.mjs'

const execute = promisify(execFile)
export const serverName = 'paired-host.boteam.local'
export const token = () => randomBytes(32).toString('base64url')
export const validToken = value => typeof value === 'string' && /^[\w-]{43}$/.test(value)
export {validId}
export const validLabel = value => typeof value === 'string' && value.trim() && value.length <= 120 && !/[\u0000-\u001f]/u.test(value)
const maxBody = 4 * 1024 * 1024
export const maxPeerCropBytes = 32 * 1024 * 1024
export function peerBodyLimit(path) {
  if (path === '/v1/bots') return maxBotTemplateBytes
  if (path === '/v2/questions') return maxBody + Math.ceil(maxPeerCropBytes * 4 / 3)
  return maxBody
}
export const addresses = () => [...new Set(Object.values(networkInterfaces()).flat().filter(row =>
  row?.family === 'IPv4' && !row.internal).map(row => row.address).concat('127.0.0.1'))]

export async function newTlsIdentity() {
  const temp = await mkdtemp(join(tmpdir(),'boteam-peer-'))
  try {
    const path = name => join(temp,name)
    await writeFile(path('cert.cnf'),[
      '[req]','distinguished_name=dn','x509_extensions=ext','prompt=no','[dn]','CN='+serverName,
      '[ext]','subjectAltName=DNS:'+serverName,'basicConstraints=critical,CA:TRUE,pathlen:0',
      'keyUsage=critical,digitalSignature,keyEncipherment,keyCertSign','extendedKeyUsage=serverAuth',
    ].join('\n'),{mode:0o600})
    await execute(process.platform === 'win32' ? 'openssl.exe' : '/usr/bin/openssl',
      ['req','-new','-x509','-newkey','rsa:2048','-nodes','-days','730','-config',path('cert.cnf'),'-keyout',path('key'),'-out',path('cert')],{timeout:20_000})
    return {key:await readFile(path('key'),'utf8'),cert:await readFile(path('cert'),'utf8')}
  } catch { throw new Error('无法生成计算机证书，请检查本机的 OpenSSL。') }
  finally {await rm(temp,{recursive:true,force:true})}
}

export function invitation(link) {
  try {
    if (typeof link !== 'string' || link.length > 12000 || !link.startsWith('boteam://pair#')) throw new Error()
    const value = JSON.parse(Buffer.from(link.slice('boteam://pair#'.length),'base64url').toString('utf8'))
    if (value.v !== 1 || !validId(value.id) || !isIP(value.address) || !Number.isSafeInteger(value.port) ||
        value.port < 1 || value.port > 65535 || !validToken(value.ticket) || typeof value.cert !== 'string' ||
        value.cert.length > 5000 || !new X509Certificate(value.cert).checkHost(serverName)) throw new Error()
    return {id:value.id,address:value.address,port:value.port,cert:value.cert,ticket:value.ticket}
  } catch {throw new Error('BoTeam 计算机配对链接无效。')}
}

export async function readJsonBody(stream,limit=maxBody) {
  const chunks = []
  let length = 0
  for await (const part of stream) {
    length += part.length
    if (length > limit) throw new Error('请求内容超过限制。')
    chunks.push(part)
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { throw new Error('计算机请求格式无效。') }
}

export async function peerRequest(host, path, body, credential) {
  const payload = JSON.stringify(body)
  if (Buffer.byteLength(payload) > peerBodyLimit(path)) throw new Error('请求内容超过限制。')
  const pinned=new X509Certificate(host.cert)
  return new Promise((resolve,reject) => {
    const req = request({hostname:host.address,port:host.port,servername:serverName,ca:host.cert,
      checkServerIdentity:(name,leaf)=>checkServerIdentity(name,leaf) ||
        (leaf.raw?.equals(pinned.raw) ? undefined : new Error('远端计算机证书已变更。')),
      rejectUnauthorized:true,agent:false,minVersion:'TLSv1.2',path,method:'POST',headers:{
        'content-type':'application/json','content-length':Buffer.byteLength(payload),
        ...(credential && {authorization:'Bearer '+credential}),
      },signal:AbortSignal.timeout(45_000)}, async response => {
      try {
        const value = await readJsonBody(response)
        if (response.statusCode !== 200) throw Object.assign(
          new Error(typeof value.error === 'string' ? value.error.slice(0,250) : '远端计算机拒绝了操作。'),{status:response.statusCode})
        resolve(value)
      } catch (error) {reject(error)}
    })
    req.on('error',error => {
      const reason = /^[A-Z0-9_]{2,60}$/.test(error.code || '') ? ' ('+error.code+')' : ''
      reject(Object.assign(new Error('无法连接已配对的计算机，请检查网络、电脑共享和证书。'+reason),{code:'PEER_UNREACHABLE'}))
    })
    req.end(payload)
  })
}
