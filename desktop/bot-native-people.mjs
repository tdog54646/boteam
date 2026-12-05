export class BotNativePeople {
  constructor(host) {
    this.host=host
    this.db=host.db
    this.db.db.exec(`CREATE TABLE IF NOT EXISTS bot_native_people(
      botId TEXT NOT NULL,provider TEXT NOT NULL,account TEXT NOT NULL,place TEXT NOT NULL,userId TEXT NOT NULL,name TEXT NOT NULL,
      PRIMARY KEY(botId,provider,account,place,userId),
      FOREIGN KEY(botId,provider,account) REFERENCES bot_native_grants(botId,provider,account) ON DELETE CASCADE)`)
  }
  grant(botId,provider,account,place) {
    const row=this.db.get("SELECT * FROM bot_native_grants WHERE botId=? AND provider=? AND account=? AND state='connected'",botId,provider,String(account))
    if(!row || (provider==='github' && !JSON.parse(row.installations).some(org=>org.id===String(place))))return null
    return row
  }
  allows(botId,provider,accountId,actorId,installationId='') {
    if(!actorId || !this.grant(botId,provider,accountId,installationId))return false
    return String(accountId)===String(actorId) || !!this.db.get(
      'SELECT 1 FROM bot_native_people WHERE botId=? AND provider=? AND account=? AND place=? AND userId=?',
      botId,provider,String(accountId),String(installationId),String(actorId))
  }
}
