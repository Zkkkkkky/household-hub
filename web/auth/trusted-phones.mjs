import { createPublicKey, randomBytes } from 'node:crypto'
import { currentRemoteBinding, trustDigest } from './device-trust.mjs'
import { transaction } from '../memory-manager.mjs'
import { HomeAssistantError } from '../network/ha-client.mjs'

export const phoneDenied = () => new HomeAssistantError('手机信任已失效，请重新登录。', 403)

// Android exports an uncompressed P-256 point in DER SubjectPublicKeyInfo.
// Never accept a client-selected algorithm, private key, certificate or URL.
export function phonePublicKey(value) {
    if (typeof value !== 'string' || value.length !== 122) throw phoneDenied()
    try {
        const key = createPublicKey({ key: Buffer.from(value, 'base64url'), type: 'spki', format: 'der' })
        if (key.asymmetricKeyType === 'ec' && key.asymmetricKeyDetails.namedCurve === 'prime256v1' &&
            key.export({ type: 'spki', format: 'der' }).toString('base64url') === value) return key
    } catch { /* Invalid key material is never included in a response. */ }
    throw phoneDenied()
}

// No password, bearer credential, HA token, IMEI or MAC is saved here. A
// separate record is issued for each installation, account and HTTPS origin.
export function createTrustedPhones(db, { now = Date.now } = {}) {
    db.exec(`CREATE TABLE IF NOT EXISTS trusted_phones (
        id TEXT PRIMARY KEY, public_key TEXT NOT NULL UNIQUE,
        origin TEXT NOT NULL, scope TEXT NOT NULL CHECK(scope IN ('home','remote')),
        parent TEXT NOT NULL, binding TEXT NOT NULL, account TEXT NOT NULL,
        version INTEGER NOT NULL, device TEXT NOT NULL, created INTEGER NOT NULL,
        used INTEGER NOT NULL, generation INTEGER NOT NULL DEFAULT 1
    );
    CREATE TRIGGER IF NOT EXISTS forget_phone_account AFTER DELETE ON assistant_accounts
        BEGIN DELETE FROM trusted_phones WHERE account=OLD.owner; END;
    CREATE TRIGGER IF NOT EXISTS forget_phone_password AFTER UPDATE OF version ON assistant_accounts
        WHEN NEW.version <> OLD.version
        BEGIN DELETE FROM trusted_phones WHERE account=OLD.owner; END;`)
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='app_ha_grant'").get()) {
        db.exec(`CREATE TRIGGER IF NOT EXISTS forget_home_phone AFTER UPDATE OF revision ON app_ha_grant
            WHEN OLD.revision IS NOT NEW.revision
            BEGIN DELETE FROM trusted_phones WHERE scope='home'; END;`)
    }
    const eligible = `FROM trusted_phones t JOIN assistant_accounts a
        ON a.owner=t.account AND a.parent=t.parent AND a.version=t.version`
    const lookup = db.prepare(`SELECT t.id, t.parent AS owner, t.binding, t.account, t.version, t.generation
        ${eligible} WHERE t.origin=? AND t.scope=? AND t.public_key=?`)
    const live = db.prepare(`SELECT 1 ${eligible} WHERE t.id=? AND t.generation=?`)
    const home = db.prepare(`SELECT 1 ${eligible} WHERE t.id=? AND t.account=? AND t.scope='home'`)
    const insert = db.prepare(`INSERT INTO trusted_phones
        (id,public_key,origin,scope,parent,binding,account,version,device,created,used)
        VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(public_key) DO NOTHING`)
    const renew = db.prepare('UPDATE trusted_phones SET used=?,generation=generation+1 WHERE id=? AND generation=?')
    const remove = db.prepare('DELETE FROM trusted_phones WHERE id=?')
    const directory = db.prepare(`SELECT t.id, a.name, t.device, t.scope, t.created AS createdAt, t.used AS lastUsedAt
        ${eligible} ORDER BY t.used DESC, t.id`)

    function find(origin, scope, publicKey) {
        const row = lookup.get(origin, scope, publicKey)
        if (!row) return null
        const { account, version, ...record } = row
        return { ...record, assistant: { owner: account, version } }
    }

    function issue({ origin, scope, owner, assistant, binding, device, publicKey }, checkCurrent = () => {}) {
        phonePublicKey(publicKey)
        if (!assistant || !['home', 'remote'].includes(scope) || !/^https:\/\//.test(origin) ||
            !URL.canParse(origin) || new URL(origin).origin !== origin || !/^[a-f0-9]{64}$/.test(binding) ||
            typeof device !== 'string' || !device.trim() || device.length > 48 || /[\p{Cc}\p{Cf}]/u.test(device)) {
            throw phoneDenied()
        }
        return transaction(db, () => {
            // A panel revocation on a second connection must not slip between
            // checking the original login's grant and inserting this record.
            checkCurrent()
            const time = now()
            const id = randomBytes(16).toString('hex')
            if (!insert.run(id, publicKey, origin, scope, owner, binding, assistant.owner, assistant.version,
                device.trim(), time, time).changes) throw phoneDenied()
            const record = find(origin, scope, publicKey)
            if (record?.id !== id) throw phoneDenied()
            return record
        })
    }

    const active = record => Boolean(record && live.get(record.id, record.generation))
    function rotate(record) {
        return transaction(db, () => {
            if (!active(record) || !renew.run(now(), record.id, record.generation).changes) throw phoneDenied()
            return { ...record, generation: record.generation + 1 }
        })
    }

    return {
        issue, find, active, rotate,
        hasHomePhone: (id, account) => typeof id === 'string' && typeof account === 'string' &&
            Boolean(home.get(id, account)),
        revoke: id => typeof id === 'string' && /^[a-f0-9]{32}$/.test(id) && Boolean(remove.run(id).changes),
        revokeKey({ owner, credentialId }) {
            db.prepare("DELETE FROM trusted_phones WHERE scope='remote' AND parent=? AND binding=?")
                .run(owner, trustDigest(credentialId))
        },
        reconcile(origin, bindings) {
            const current = currentRemoteBinding(origin, bindings)
            transaction(db, () => {
                for (const row of db.prepare("SELECT id,origin,parent,binding FROM trusted_phones WHERE scope='remote'").all()) {
                    if (!current(row)) remove.run(row.id)
                }
            })
        },
        list: () => directory.all().map(row => ({ ...row })),
    }
}
