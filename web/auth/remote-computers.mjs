import { randomBytes } from 'node:crypto'
import { nonce } from './cookies.mjs'
import { currentRemoteBinding, trustDigest as digest } from './device-trust.mjs'
import { HomeAssistantError } from '../network/ha-client.mjs'
import { transaction } from '../memory-manager.mjs'

const lifetime = 30 * 24 * 60 * 60 * 1000
const validToken = token => typeof token === 'string' && /^[A-Za-z0-9_-]{43}$/.test(token)
const expired = () => new HomeAssistantError('此电脑的信任已失效，请重新使用通行密钥登录。', 403)

// The public row ID is safe for the Windows list. Only a digest of the
// separate, random browser credential is persisted. HA grants stay in DPAPI.
export function createRemoteComputers(db, { now = Date.now } = {}) {
    db.exec(`CREATE TABLE IF NOT EXISTS remote_computers (
        id TEXT PRIMARY KEY, digest TEXT NOT NULL UNIQUE, origin TEXT NOT NULL,
        parent TEXT NOT NULL, binding TEXT NOT NULL, account TEXT, version INTEGER,
        device TEXT NOT NULL, created INTEGER NOT NULL, used INTEGER NOT NULL,
        expires INTEGER NOT NULL, generation INTEGER NOT NULL DEFAULT 1
    );
    CREATE TRIGGER IF NOT EXISTS forget_remote_account AFTER DELETE ON assistant_accounts
        BEGIN DELETE FROM remote_computers WHERE account=OLD.owner; END;
    CREATE TRIGGER IF NOT EXISTS forget_remote_password AFTER UPDATE OF version ON assistant_accounts
        WHEN NEW.version <> OLD.version
        BEGIN DELETE FROM remote_computers WHERE account=OLD.owner; END;
    CREATE TRIGGER IF NOT EXISTS forget_remote_legacy AFTER UPDATE OF protected ON assistant_parents
        WHEN NEW.protected = 1 AND OLD.protected = 0
        BEGIN DELETE FROM remote_computers WHERE parent=OLD.parent AND account IS NULL; END;`)
    const eligible = `FROM remote_computers c JOIN assistant_parents p ON p.parent=c.parent
        LEFT JOIN assistant_accounts a ON a.owner=c.account AND a.parent=c.parent AND a.version=c.version
        WHERE c.expires > ? AND ((p.protected=0 AND c.account IS NULL) OR (p.protected=1 AND a.owner IS NOT NULL))`
    const select = `SELECT c.id, c.parent AS owner, c.binding, c.account, c.version,
        c.expires AS expiresAt, c.generation ${eligible}`
    const byToken = db.prepare(select + ' AND c.digest=? AND c.origin=?')
    const byId = db.prepare('SELECT 1 ' + eligible + ' AND c.id=? AND c.generation=?')
    const remove = db.prepare('DELETE FROM remote_computers WHERE id=?')
    const purge = db.prepare('DELETE FROM remote_computers WHERE expires<=?')
    const insert = db.prepare('INSERT INTO remote_computers VALUES (?,?,?,?,?,?,?,?,?,?,?,1)')
    const renew = db.prepare(`UPDATE remote_computers SET digest=?, used=?, generation=generation+1
        WHERE id=? AND generation=? AND digest=? AND origin=? AND expires>?`)
    const directory = db.prepare(`SELECT c.id, COALESCE(a.name,'家庭成员') AS name, c.device,
        c.created AS createdAt, c.used AS lastUsedAt, c.expires AS expiresAt ${eligible}
        ORDER BY c.used DESC, c.id`)

    function find(token, origin) {
        if (!validToken(token)) return null
        const row = byToken.get(now(), digest(token), origin)
        if (!row) return null
        const { account, version, ...record } = row
        return { ...record, assistant: account ? { owner: account, version } : null }
    }

    function issue({ origin, owner, credentialId, assistant, device }) {
        return transaction(db, () => {
            const created = now()
            const token = nonce()
            purge.run(created)
            insert.run(randomBytes(16).toString('hex'), digest(token), origin, owner, digest(credentialId),
                assistant?.owner ?? null, assistant?.version ?? null, device, created, created, created + lifetime)
            const record = find(token, origin)
            if (!record) throw expired()
            return { ...record, token }
        })
    }

    // Rotate after HA identity verification. Concurrent tabs may present the
    // same credential, but only one can turn it into a fresh dashboard session.
    function rotate(token, origin, record) {
        return transaction(db, () => {
            const next = nonce()
            const updated = now()
            if (!validToken(token) || !renew.run(digest(next), updated, record.id, record.generation,
                digest(token), origin, updated).changes) throw expired()
            const current = find(next, origin)
            if (!current) throw expired()
            return { ...current, token: next }
        })
    }

    function reconcile(origin, bindings) {
        const current = currentRemoteBinding(origin, bindings)
        transaction(db, () => {
            purge.run(now())
            for (const row of db.prepare('SELECT id,origin,parent,binding FROM remote_computers').all()) {
                if (!current(row)) remove.run(row.id)
            }
        })
    }

    return {
        issue, find, rotate, reconcile,
        active: record => Boolean(record && byId.get(now(), record.id, record.generation)),
        revoke: id => typeof id === 'string' && /^[a-f0-9]{32}$/.test(id) && Boolean(remove.run(id).changes),
        revokeKey({ owner, credentialId }) {
            db.prepare('DELETE FROM remote_computers WHERE parent=? AND binding=?').run(owner, digest(credentialId))
        },
        list() {
            purge.run(now())
            return directory.all(now()).map(row => ({ ...row }))
        },
    }
}
