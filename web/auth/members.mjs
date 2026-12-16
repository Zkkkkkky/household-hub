import { createHash, randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { HomeAssistantError } from '../network/ha-client.mjs'

// A non-secret reference, not the WebAuthn ID. The signed credential and the
// HA grant never enter SQLite, including its WAL, backups and audit exports.
export function bindingRef(credentialId) {
  return createHash('sha256').update(credentialId).digest('base64url')
}

export function openMembers(dbPath, initialize) {
  const db = new DatabaseSync(dbPath)
  if (!initialize && !db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='trusted_bindings'").get()) {
    db.close()
    return null
  }
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA foreign_keys = ON;
    BEGIN IMMEDIATE;
    CREATE TABLE IF NOT EXISTS members (
      id TEXT PRIMARY KEY, created_at INTEGER NOT NULL, disabled_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS identity_links (
      owner TEXT PRIMARY KEY, member_id TEXT NOT NULL UNIQUE REFERENCES members(id)
    );
    CREATE TABLE IF NOT EXISTS trusted_bindings (
      ref TEXT PRIMARY KEY, member_id TEXT NOT NULL REFERENCES members(id),
      created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('active','reconnect','revoked'))
    );
    CREATE TABLE IF NOT EXISTS trusted_remote_revocations (
      owner TEXT PRIMARY KEY REFERENCES identity_links(owner)
    );
    COMMIT;
  `)
  // A repaired HA delegation must not resurrect an older direct-device
  // grant. Both changes belong to the same SQLite transaction.
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='catalog_grants'").get()) {
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS end_direct_grant AFTER UPDATE OF status ON trusted_bindings
      WHEN NEW.status != 'active' BEGIN
        DELETE FROM catalog_grants WHERE binding=NEW.ref AND member=NEW.member_id;
      END;
      DELETE FROM catalog_grants WHERE NOT EXISTS (
        SELECT 1 FROM trusted_bindings b WHERE b.ref=catalog_grants.binding
        AND b.member_id=catalog_grants.member AND b.status='active'
      );
    `)
  }
  const links = new Map(db.prepare(`
    SELECT owner, id, disabled_at FROM identity_links JOIN members ON members.id=identity_links.member_id
  `).all().map(item => [item.owner, item]))
  const records = new Map(db.prepare(`
    SELECT ref, member_id, expires_at, status FROM trusted_bindings WHERE status!='revoked'
  `).all().map(item => [item.ref, item]))

  function allowed(owner) {
    return links.get(owner)?.disabled_at == null
  }

  function link(owner) {
    if (!/^member:[a-f0-9]{64}$/.test(owner) || !allowed(owner)) throw new HomeAssistantError('成员未启用。', 403)
    if (!links.has(owner)) {
      const id = randomUUID()
      db.exec('BEGIN IMMEDIATE')
      try {
        db.prepare('INSERT INTO members(id,created_at) VALUES (?,?)').run(id, Date.now())
        db.prepare('INSERT INTO identity_links(owner,member_id) VALUES (?,?)').run(owner, id)
        db.exec('COMMIT')
        links.set(owner, { id, owner, disabled_at: null })
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
    }
    return links.get(owner).id
  }

  function register(owner, credentialId, createdAt, days) {
    const ref = bindingRef(credentialId)
    const memberId = link(owner)
    const expiresAt = createdAt + days * 86_400_000
    db.prepare("INSERT INTO trusted_bindings VALUES (?,?,?,?,'active')").run(ref, memberId, createdAt, expiresAt)
    records.set(ref, { ref, member_id: memberId, expires_at: expiresAt, status: 'active' })
  }

  function update(ref, status) {
    const record = records.get(ref)
    if (!record) throw new HomeAssistantError('绑定已失效。', 403)
    db.prepare('UPDATE trusted_bindings SET status=? WHERE ref=?').run(status, ref)
    record.status = status
    if (status === 'revoked') records.delete(ref)
  }

  function setEnabled(id, enabled) {
    const row = [...links.values()].find(item => item.id === id)
    if (!row) throw new HomeAssistantError('未找到成员。', 404)
    const at = enabled ? null : Date.now()
    db.exec('BEGIN IMMEDIATE')
    try {
      db.prepare('UPDATE members SET disabled_at=? WHERE id=?').run(at, id)
      if (!enabled) {
        db.prepare("UPDATE trusted_bindings SET status='revoked' WHERE member_id=?").run(id)
        db.prepare('INSERT OR IGNORE INTO trusted_remote_revocations(owner) VALUES (?)').run(row.owner)
      }
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
    row.disabled_at = at
    if (!enabled) {
      for (const [ref, record] of records) {
        if (record.member_id === id) {
          record.status = 'revoked'
          records.delete(ref)
        }
      }
    }
    return row.owner
  }

  return {
    allowed, link, register, update, setEnabled,
    memberId: owner => links.get(owner)?.id,
    entries: () => [...links.values()].map(({ id, disabled_at }) => ({ id, disabled: disabled_at != null })),
    disabled: () => [...links.values()].filter(item => item.disabled_at != null).map(item => item.owner),
    pendingRemote: () => db.prepare('SELECT owner FROM trusted_remote_revocations').all().map(row => row.owner),
    remoteRemoved: owner => db.prepare('DELETE FROM trusted_remote_revocations WHERE owner=?').run(owner),
    get(owner, ref) {
      const item = records.get(ref)
      return item && links.get(owner)?.id === item.member_id ? item : null
    },
    close() { db.close() },
  }
}
