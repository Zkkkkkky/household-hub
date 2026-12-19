import { createHash } from 'node:crypto'
import { memberKey } from '../habit-events.mjs'
import { transaction } from '../memory-manager.mjs'
import { HomeAssistantError } from '../network/ha-client.mjs'
import { nonce, loginLifetime } from './cookies.mjs'
import { revoke } from './sessions.mjs'
import { appGrantCipher } from './vault.mjs'

function digest(ticket) {
  return createHash('sha256').update(ticket).digest('hex')
}

function requireSetup(value) {
  if (!value) throw new HomeAssistantError('授权已失效，请从电脑控制后台重新发起。', 403)
}

// The control panel can initiate or revoke a grant without knowing the HA
// credential. Only an OAuth callback for the one-time ticket can install it.
export function createAppGrant(db, { cipher = appGrantCipher, revokeGrant = revoke, now = Date.now } = {}) {
  db.exec(`CREATE TABLE IF NOT EXISTS app_ha_grant (
    id INTEGER PRIMARY KEY CHECK(id=1), owner TEXT, revision TEXT, envelope BLOB,
    ticket_hash TEXT, expiry INTEGER, flow TEXT
  );
  INSERT OR IGNORE INTO app_ha_grant(id) VALUES(1);
  CREATE TABLE IF NOT EXISTS app_ha_revocations(revision TEXT PRIMARY KEY, envelope BLOB NOT NULL);`)
  const info = db.prepare('SELECT owner,revision,expiry FROM app_ha_grant WHERE id=1')
  const current = db.prepare('SELECT owner,revision,envelope FROM app_ha_grant WHERE id=1 AND revision=?')
  const readFlow = db.prepare('SELECT 1 FROM app_ha_grant WHERE id=1 AND flow=? AND expiry>? AND owner IS NULL')
  let draining

  function status() {
    const { owner, expiry } = info.get()
    const label = owner && db.prepare('SELECT label FROM assistant_parents WHERE parent=?').get(owner)?.label
    return { owner: owner || '', pending: expiry > now(), label: label || '' }
  }

  function begin() {
    const ticket = nonce()
    const result = db.prepare(`UPDATE app_ha_grant SET ticket_hash=?,expiry=?,flow=NULL
      WHERE id=1 AND owner IS NULL`).run(digest(ticket), now() + loginLifetime * 1000)
    if (!result.changes) throw new HomeAssistantError('请先解除当前默认连接。', 409)
    return ticket
  }

  function consume(ticket) {
    requireSetup(typeof ticket === 'string' && /^[\w-]{43}$/.test(ticket))
    const flow = nonce()
    requireSetup(db.prepare(`UPDATE app_ha_grant SET ticket_hash=NULL,flow=?
      WHERE id=1 AND ticket_hash=? AND expiry>? AND owner IS NULL`).run(flow, digest(ticket), now()).changes)
    return flow
  }

  async function install(flow, grant, identity, accounts) {
    requireSetup(readFlow.get(flow, now()))
    const owner = memberKey(identity.id)
    const revision = nonce()
    const envelope = await cipher.seal({ ...grant, owner, revision })
    transaction(db, () => {
      requireSetup(readFlow.get(flow, now()))
      accounts.rememberMember(owner, identity.name)
      db.prepare(`UPDATE app_ha_grant SET owner=?,revision=?,envelope=?,flow=NULL,expiry=NULL WHERE id=1`)
        .run(owner, revision, envelope)
    })
  }

  function disconnect(revision) {
    transaction(db, () => {
      if (revision && revision !== info.get().revision) return
      db.exec(`INSERT INTO app_ha_revocations SELECT revision,envelope FROM app_ha_grant WHERE owner IS NOT NULL;
        UPDATE app_ha_grant SET owner=NULL,revision=NULL,envelope=NULL,ticket_hash=NULL,expiry=NULL,flow=NULL WHERE id=1;`)
    })
  }

  async function drain() {
    if (draining) return draining
    draining = (async () => {
      for (const row of db.prepare('SELECT * FROM app_ha_revocations').all()) {
        try {
          const grant = await cipher.open(row.envelope)
          if (row.revision !== grant.revision) continue
          await revokeGrant(grant)
          db.prepare('DELETE FROM app_ha_revocations WHERE revision=?').run(row.revision)
        } catch { /* Inaccessible or offline. Keep it for the next retry. */ }
      }
    })().finally(() => { draining = undefined })
    return draining
  }

  function active(owner, revision) {
    const row = info.get()
    return !!owner && !!revision && row.owner === owner && row.revision === revision
  }

  async function credentials(owner, revision) {
    const row = current.get(revision)
    requireSetup(row?.owner === owner)
    const grant = await cipher.open(row.envelope)
    requireSetup(grant.owner === owner && grant.revision === revision && active(owner, revision))
    return { refreshToken: grant.refreshToken, clientId: grant.clientId }
  }

  return { status, begin, consume, install, disconnect, drain, active, credentials, binding: () => info.get() }
}
