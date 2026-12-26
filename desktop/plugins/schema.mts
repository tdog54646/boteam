import type { Database } from '../database.mts'

// Keep old preferences and version bytes for rollback, but never offer an
// editor whose host has been removed. A local plugin may share the same ID.
// Only an exported copy of the system editor has the reserved editor field.
export const withdrawnEditor = `pluginId IN ('docx','spreadsheet','sqlite-browser') AND (
  source='builtin' OR EXISTS (
    SELECT 1 FROM plugin_versions v
    WHERE v.installId=plugin_installs.id AND v.digest=plugin_installs.digest
      AND json_extract(CASE WHEN json_valid(v.summary) THEN v.summary END,'$.editor')=plugin_installs.pluginId
  )
)`

// This registry is device-local and deliberately absent from the portable backup.
// Grants disappear in the same transaction as the identity they depended on.
export function createPluginSchema(db: Database) {
  return db.transaction(()=>{
    db.db.exec(`
      CREATE TABLE IF NOT EXISTS plugin_state(
        id INTEGER PRIMARY KEY CHECK(id=1), schemaVersion INTEGER NOT NULL, revision INTEGER NOT NULL DEFAULT 0,
        identityRevision INTEGER NOT NULL DEFAULT 0);
      INSERT OR IGNORE INTO plugin_state(id,schemaVersion) VALUES(1,1);`)
    if (db.get('SELECT schemaVersion FROM plugin_state WHERE id=1')?.schemaVersion!==1) return false
    db.db.exec(`
      CREATE TABLE IF NOT EXISTS plugin_installs(
        id TEXT PRIMARY KEY, source TEXT NOT NULL, pluginId TEXT NOT NULL, digest TEXT NOT NULL,
        candidate TEXT, previous TEXT, enabled INTEGER NOT NULL DEFAULT 0, quarantined INTEGER NOT NULL DEFAULT 0,
        revision INTEGER NOT NULL DEFAULT 1, UNIQUE(source,pluginId));
      CREATE TABLE IF NOT EXISTS plugin_pins(
        installId TEXT PRIMARY KEY REFERENCES plugin_installs(id) ON DELETE CASCADE);
      CREATE TRIGGER IF NOT EXISTS plugin_forget_pin AFTER UPDATE OF enabled,quarantined ON plugin_installs
        WHEN new.enabled=0 OR new.quarantined=1
        BEGIN DELETE FROM plugin_pins WHERE installId=old.id; END;
      CREATE TABLE IF NOT EXISTS plugin_versions(
        installId TEXT NOT NULL REFERENCES plugin_installs(id) ON DELETE CASCADE, digest TEXT NOT NULL,
        version TEXT NOT NULL, summary TEXT NOT NULL, content BLOB NOT NULL, PRIMARY KEY(installId,digest));
      CREATE TABLE IF NOT EXISTS plugin_grants(
        id TEXT PRIMARY KEY, installId TEXT NOT NULL REFERENCES plugin_installs(id) ON DELETE CASCADE,
        digest TEXT NOT NULL, botId TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE, chatId TEXT NOT NULL,
        accountId TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, binding TEXT NOT NULL,
        capabilities TEXT NOT NULL, approvedAt INTEGER NOT NULL, UNIQUE(installId,botId,chatId));
      CREATE INDEX IF NOT EXISTS plugin_actors ON plugin_grants(botId,chatId);
      CREATE TABLE IF NOT EXISTS plugin_bindings(
        grantId TEXT NOT NULL REFERENCES plugin_grants(id) ON DELETE CASCADE, ref TEXT NOT NULL,
        name TEXT NOT NULL, revision TEXT NOT NULL, PRIMARY KEY(grantId,ref));
      CREATE TABLE IF NOT EXISTS plugin_settings(
        installId TEXT NOT NULL REFERENCES plugin_installs(id) ON DELETE CASCADE,
        key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(installId,key));
      CREATE TABLE IF NOT EXISTS plugin_storage(
        installId TEXT NOT NULL REFERENCES plugin_installs(id) ON DELETE CASCADE, digest TEXT NOT NULL,
        scope TEXT NOT NULL, revision INTEGER NOT NULL, value TEXT NOT NULL, PRIMARY KEY(installId,digest,scope),
        FOREIGN KEY(installId,digest) REFERENCES plugin_versions(installId,digest) ON DELETE CASCADE);
      CREATE TABLE IF NOT EXISTS plugin_editor_storage(
        installId TEXT NOT NULL REFERENCES plugin_installs(id) ON DELETE CASCADE,
        key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(installId,key));
      CREATE TABLE IF NOT EXISTS plugin_code_approvals(
        installId TEXT PRIMARY KEY REFERENCES plugin_installs(id) ON DELETE CASCADE, digest TEXT NOT NULL);
      CREATE TRIGGER IF NOT EXISTS plugin_forget_code AFTER UPDATE OF enabled,digest,quarantined ON plugin_installs
        WHEN new.enabled=0 OR new.digest<>old.digest OR new.quarantined=1
        BEGIN DELETE FROM plugin_code_approvals WHERE installId=old.id; END;
      CREATE TABLE IF NOT EXISTS plugin_services(
        grantId TEXT PRIMARY KEY REFERENCES plugin_grants(id) ON DELETE CASCADE,
        revision TEXT NOT NULL, destination TEXT NOT NULL, descriptor TEXT NOT NULL, credential BLOB);
      CREATE TABLE IF NOT EXISTS plugin_task_requests(
        taskId TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
        ref TEXT NOT NULL UNIQUE, request TEXT NOT NULL, attempted INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS plugin_registries(
        source TEXT PRIMARY KEY, publicKey TEXT NOT NULL, location TEXT, publisher TEXT NOT NULL, sequence INTEGER NOT NULL,
        issuedAt INTEGER NOT NULL, expires INTEGER NOT NULL, checkedAt INTEGER NOT NULL, checksum TEXT NOT NULL, content BLOB);
      CREATE TABLE IF NOT EXISTS plugin_releases(
        source TEXT NOT NULL REFERENCES plugin_registries(source), pluginId TEXT NOT NULL, version TEXT NOT NULL,
        digest TEXT NOT NULL, PRIMARY KEY(source,pluginId,version));
      CREATE TABLE IF NOT EXISTS plugin_revocations(
        source TEXT NOT NULL REFERENCES plugin_registries(source), digest TEXT NOT NULL, reason TEXT NOT NULL,
        PRIMARY KEY(source,digest));
      CREATE TABLE IF NOT EXISTS plugin_audit(
        operationId TEXT PRIMARY KEY, installId TEXT NOT NULL, action TEXT NOT NULL, version TEXT NOT NULL,
        time INTEGER NOT NULL, requestHash TEXT, receipt TEXT);
      CREATE INDEX IF NOT EXISTS plugin_history ON plugin_audit(installId,time);
      CREATE TRIGGER IF NOT EXISTS plugin_actor_changed AFTER UPDATE OF archived,accountId ON bots
        WHEN new.archived<>old.archived OR new.accountId<>old.accountId
        BEGIN
          DELETE FROM plugin_grants WHERE botId=old.id;
          UPDATE plugin_state SET identityRevision=identityRevision+1 WHERE id=1;
        END;
      CREATE TRIGGER IF NOT EXISTS plugin_bot_paused AFTER UPDATE OF config ON bot_profiles
        WHEN CASE WHEN json_valid(new.config) THEN json_extract(new.config,'$.paused') ELSE 1 END
        BEGIN
          DELETE FROM plugin_grants WHERE botId=old.botId;
          UPDATE plugin_state SET identityRevision=identityRevision+1 WHERE id=1;
        END;
      CREATE TRIGGER IF NOT EXISTS plugin_login_changed AFTER UPDATE OF identity,provider ON accounts
        WHEN new.identity<>old.identity OR new.provider<>old.provider
        BEGIN
          DELETE FROM plugin_grants WHERE accountId=old.id;
          UPDATE plugin_state SET identityRevision=identityRevision+1 WHERE id=1;
        END;
      CREATE TRIGGER IF NOT EXISTS plugin_member_left AFTER DELETE ON members
        BEGIN
          DELETE FROM plugin_grants WHERE chatId=old.chatId AND botId=old.botId;
          UPDATE plugin_state SET identityRevision=identityRevision+1 WHERE id=1;
        END;
      CREATE TRIGGER IF NOT EXISTS plugin_chat_archived AFTER UPDATE OF archived ON chat_organization
        WHEN new.archived=1 AND old.archived=0
        BEGIN
          DELETE FROM plugin_grants WHERE chatId=old.chatId;
          UPDATE plugin_state SET identityRevision=identityRevision+1 WHERE id=1;
        END;
      CREATE TRIGGER IF NOT EXISTS plugin_archived_chat_added AFTER INSERT ON chat_organization
        WHEN new.archived=1
        BEGIN
          DELETE FROM plugin_grants WHERE chatId=new.chatId;
          UPDATE plugin_state SET identityRevision=identityRevision+1 WHERE id=1;
        END;
      CREATE TRIGGER IF NOT EXISTS plugin_disabled_grant AFTER DELETE ON plugin_grants
        BEGIN
          UPDATE plugin_installs SET revision=revision+1,
            enabled=CASE WHEN EXISTS(SELECT 1 FROM plugin_grants WHERE installId=old.installId) THEN enabled ELSE 0 END
            WHERE id=old.installId;
          UPDATE plugin_state SET revision=revision+1 WHERE id=1;
        END;
    `)
    // Disabling also clears navigation pins and code approvals via the triggers above.
    const disabled=db.run(`UPDATE plugin_installs SET enabled=0,revision=revision+1
      WHERE enabled=1 AND ${withdrawnEditor}`)
    if(disabled.changes)db.run('UPDATE plugin_state SET revision=revision+1 WHERE id=1')
    return true
  })
}

export function pluginRevision(db: Pick<Database,'get'>) {
  const revision=db.get('SELECT revision FROM plugin_state WHERE id=1 AND schemaVersion=1')?.revision
  return typeof revision==='number' && Number.isSafeInteger(revision) && revision>=0 ? revision : 0
}
