import type { NamedEntity } from '../shared/renderer-models.mts'
import type { Database } from './database.mts'
import type { ServiceAccess } from './bot-service-access.mts'
import type { BotNativeConnectors } from './bot-native-connectors.mts'
import type { NativeProvider, NativePeopleAction } from './bot-service-types.mts'
import { gitHubInstalls, type NativeGrant } from './bot-native-connectors.mts'
import { limitedBytes, serviceFetch } from './bot-service-network.mts'
import { linearUser } from './bot-linear-user.mts'

interface PeopleHost extends Pick<ServiceAccess,'checkBot'|'controller'|'db'|'send'> {
  nativeConnectors: Pick<BotNativeConnectors,'token'>
}

export class BotNativePeople {
  readonly host: PeopleHost
  readonly db: Database

  constructor(host: PeopleHost) {
    this.host=host
    this.db=host.db
    this.db.db.exec(`CREATE TABLE IF NOT EXISTS bot_native_people(
      botId TEXT NOT NULL,provider TEXT NOT NULL,account TEXT NOT NULL,place TEXT NOT NULL,userId TEXT NOT NULL,name TEXT NOT NULL,
      PRIMARY KEY(botId,provider,account,place,userId),
      FOREIGN KEY(botId,provider,account) REFERENCES bot_native_grants(botId,provider,account) ON DELETE CASCADE)`)
  }
  grant(botId: string, provider: NativeProvider, account: string, place: string) {
    const row=this.db.get<NativeGrant>("SELECT * FROM bot_native_grants WHERE botId=? AND provider=? AND account=? AND state='connected'",botId,provider,String(account))
    if(!row || (provider==='github' && !gitHubInstalls(row).some(org=>org.id===String(place))))return null
    return row
  }
  allows(botId: string, provider: NativeProvider, accountId: string, actorId: string, installationId='') {
    if(!actorId || !this.grant(botId,provider,accountId,installationId))return false
    return String(accountId)===String(actorId) || !!this.db.get(
      'SELECT 1 FROM bot_native_people WHERE botId=? AND provider=? AND account=? AND place=? AND userId=?',
      botId,provider,String(accountId),String(installationId),String(actorId))
  }
  async action({id,provider,accountId,installationId='',query,userId,operation}: NativePeopleAction) {
    const row=this.grant(id,provider,accountId,installationId)
    if(!row || !['github','linear'].includes(provider)) throw new Error('请先完成此账号或工作区的授权。')
    const scope=[id,provider,row.account,provider==='github' ? String(installationId) : '']
    const list=()=>this.db.all<NamedEntity>('SELECT userId AS id,name FROM bot_native_people WHERE botId=? AND provider=? AND account=? AND place=? ORDER BY name',...scope).map(({id,name})=>({id,name}))
    if(operation==='list')return list()
    if(operation==='remove'){
      if(typeof userId!=='string' || !userId.trim())throw new Error('请选择要移除的成员。')
      this.db.run('DELETE FROM bot_native_people WHERE botId=? AND provider=? AND account=? AND place=? AND userId=?',...scope,userId)
      return list()
    }
    if(!['add','search'].includes(operation) || typeof query!=='string' || !query.trim() || query.length>254)throw new Error('请输入成员的姓名或账号。')
    this.host.checkBot(id)
    const finder=query.trim()
    const signal=AbortSignal.any([this.host.controller.signal,AbortSignal.timeout(15000)])
    const token=await this.host.nativeConnectors.token(row,signal)
    let person
    if(provider==='github'){
      if(!/^[\w-]{1,39}$/.test(finder)) throw new Error('请输入准确的 GitHub 用户名。')
      const url=new URL('https://api.github.com/users/'+encodeURIComponent(finder))
      const response=await serviceFetch(url,this.host.send)(url,{signal,headers:{authorization:'Bearer '+token,accept:'application/json','user-agent':'BoTeam'}})
      if(!response.ok) {await response.body?.cancel();throw new Error('GitHub 未找到此用户或暂时无法返回结果。')}
      const found: { id: number, login: string, type: string } = JSON.parse((await limitedBytes(response.body)).toString('utf8'))
      if(!found.id || !found.login || found.type!=='User')throw new Error('请选择 GitHub 个人账号。')
      person={id:String(found.id),name:String(found.login)}
    } else {
      const found=await linearUser(this.host.send,{tokens:{access_token:token}},signal,finder)
      person={id:found.account,name:found.label}
    }
    if(operation==='search')return person
    this.host.checkBot(id)
    if(this.grant(id,provider,accountId,installationId)?.revision!==row.revision)throw new Error('账号权限已更新，请刷新重试。')
    if(userId && userId!==person.id)throw new Error('此成员的信息已更改，请再次确认。')
    if(person.id!==row.account) {
      if(list().length>=100)throw new Error('允许的成员已满。')
      this.db.run('INSERT OR IGNORE INTO bot_native_people VALUES(?,?,?,?,?,?)',...scope,person.id,person.name)
    }
    return list()
  }
}
