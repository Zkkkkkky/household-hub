import { createHash } from 'node:crypto'
import { nonce } from '../auth/cookies.mjs'
import { transaction } from '../memory-manager.mjs'

const day = 86_400_000
const digest = token => createHash('sha256').update(token).digest('hex')

// Authorization metadata never appears in the payload provided to the model,
// the browser or the device. Only the one-time subscription response has a token.
export function createTaskStore(db) {
    const columns = db.prepare('PRAGMA table_info(scheduled_tasks)').all()
    for (const name of ['owner', 'task_grant']) {
        if (!columns.some(col => col.name === name)) db.exec(`ALTER TABLE scheduled_tasks ADD COLUMN ${name} TEXT`)
    }
    db.exec(`
        CREATE INDEX IF NOT EXISTS task_owner ON scheduled_tasks(owner, enabled);
        CREATE TABLE IF NOT EXISTS task_results (
            id INTEGER PRIMARY KEY AUTOINCREMENT, owner TEXT NOT NULL, schedule_id INTEGER NOT NULL,
            title TEXT NOT NULL, summary TEXT NOT NULL, status TEXT NOT NULL, tools TEXT NOT NULL,
            created_at INTEGER NOT NULL, seen INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS task_results_by_owner ON task_results(owner,id);
        CREATE TABLE IF NOT EXISTS task_subscriptions (
            token_hash TEXT PRIMARY KEY, owner TEXT NOT NULL, grant_json TEXT NOT NULL,
            origin TEXT NOT NULL, session_hash TEXT NOT NULL, after_id INTEGER NOT NULL,
            expires INTEGER NOT NULL, last_seen INTEGER
        );
        CREATE INDEX IF NOT EXISTS task_subscriptions_owner ON task_subscriptions(owner);
        CREATE TABLE IF NOT EXISTS task_run_budget (owner TEXT NOT NULL, started INTEGER NOT NULL);
    `)
    const binding = db.prepare('SELECT owner, task_grant FROM scheduled_tasks WHERE id=?')
    const active = db.prepare('SELECT * FROM task_subscriptions WHERE token_hash=? AND origin=? AND expires>?')
    const expiry = db.prepare('DELETE FROM task_subscriptions WHERE expires<=?')
    const remove = db.prepare('DELETE FROM task_subscriptions WHERE token_hash=?')
    const latest = db.prepare('SELECT coalesce(max(id),0) AS id FROM task_results WHERE owner=?')
    const feed = db.prepare(`SELECT id, title, summary, created_at FROM task_results
        WHERE owner=? AND id>? AND created_at>? ORDER BY id LIMIT 10`)
    const inbox = db.prepare(`SELECT id,schedule_id AS scheduleId,title,summary,status,tools,created_at,seen
        FROM task_results WHERE owner=? AND created_at>? ORDER BY id DESC LIMIT 30`)
    function clean(now) {
        expiry.run(now)
        db.prepare('DELETE FROM task_results WHERE created_at<=?').run(now - 7 * day)
        db.prepare('DELETE FROM task_run_budget WHERE started<=?').run(now - 3_600_000)
    }
    function result({ created_at, ...row }) {
        return { ...row, createdAt: new Date(created_at).toISOString() }
    }
    function ownerOf(id) { return binding.get(id)?.owner ?? null }
    clean(Date.now())
    return {
        clean, ownerOf,
        grant(id) {
            const row = binding.get(id)
            if (!row?.owner || !row.task_grant) return null
            const grant = JSON.parse(row.task_grant)
            return grant.owner === row.owner ? grant : null
        },
        renew(id, grant) {
            db.prepare('UPDATE scheduled_tasks SET task_grant=? WHERE id=? AND owner=?')
                .run(JSON.stringify(grant), id, grant.owner)
        },
        count(owner) {
            return db.prepare('SELECT count(*) AS n FROM scheduled_tasks WHERE owner=?').get(owner).n
        },
        reserve(owner, limit, now = Date.now()) {
            return transaction(db, () => {
                db.prepare('DELETE FROM task_run_budget WHERE started<=?').run(now - 3_600_000)
                if (db.prepare('SELECT count(*) AS n FROM task_run_budget').get().n >= limit) return false
                db.prepare('INSERT INTO task_run_budget VALUES (?,?)').run(owner, now)
                return true
            })
        },
        publish(owner, task, { summary, status, tools = [] }, now = Date.now()) {
            return transaction(db, () => {
                // Commit a receipt and its final status together. A dashboard restart
                // must neither re-run a paid request nor report a finished run as lost.
                const updated = db.prepare(`UPDATE scheduled_tasks SET last_status=?, last_error=?
                    WHERE id=? AND owner=? AND last_status='running'`)
                    .run(status, status === 'ok' ? null : summary.slice(0, 400), task.id, owner)
                if (!updated.changes) return null
                const id = db.prepare(`INSERT INTO task_results
                    (owner,schedule_id,title,summary,status,tools,created_at) VALUES (?,?,?,?,?,?,?)`)
                    .run(owner, task.id, task.title, summary.slice(0, 3000), status, JSON.stringify(tools), now).lastInsertRowid
                db.prepare(`DELETE FROM task_results WHERE owner=? AND id NOT IN
                    (SELECT id FROM task_results WHERE owner=? ORDER BY id DESC LIMIT 100)`).run(owner, owner)
                return Number(id)
            })
        },
        interrupted() {
            return db.prepare(`SELECT id,owner,title FROM scheduled_tasks
                WHERE owner IS NOT NULL AND last_status='running'`).all()
        },
        inbox(owner, now = Date.now()) {
            return inbox.all(owner, now - 7 * day).map(row =>
                result({ ...row, tools: JSON.parse(row.tools), seen: Boolean(row.seen) }))
        },
        markRead(owner, through) {
            db.prepare('UPDATE task_results SET seen=1 WHERE owner=? AND id<=?').run(owner, through)
        },
        subscribe(grant, origin, stamp, now = Date.now()) {
            const token = nonce()
            const after = latest.get(grant.owner).id
            const expires = now + 30 * day
            expiry.run(now)
            db.prepare('DELETE FROM task_subscriptions WHERE session_hash=?').run(digest(stamp))
            if (db.prepare('SELECT count(*) AS n FROM task_subscriptions WHERE owner=?').get(grant.owner).n >= 8) {
                throw Object.assign(new Error('通知设备已满，请先在定时任务中解绑旧手机。'), { status: 409 })
            }
            db.prepare(`INSERT INTO task_subscriptions
                (token_hash,owner,grant_json,origin,session_hash,after_id,expires) VALUES (?,?,?,?,?,?,?)`)
                .run(digest(token), grant.owner, JSON.stringify(grant), origin, digest(stamp), after, expires)
            return { token, after, expiresAt: new Date(expires).toISOString() }
        },
        subscription(token, origin, now = Date.now()) {
            const row = active.get(digest(token), origin, now)
            return row && { owner: row.owner, grant: JSON.parse(row.grant_json), after: row.after_id }
        },
        resume(token, stamp) {
            db.prepare('UPDATE task_subscriptions SET session_hash=? WHERE token_hash=?').run(digest(stamp), digest(token))
        },
        bindPhone(stamp, owner, origin, phoneId) {
            // Existing subscriptions can predate enrollment. Never transfer
            // an already bound token to a different phone.
            db.prepare(`UPDATE task_subscriptions SET grant_json=json_insert(grant_json,'$.phoneId',?)
                WHERE session_hash=? AND owner=? AND origin=?`).run(phoneId, digest(stamp), owner, origin)
        },
        feed(owner, after, now = Date.now()) {
            return feed.all(owner, after, now - 7 * day).map(result)
        },
        touch(token) {
            db.prepare('UPDATE task_subscriptions SET last_seen=? WHERE token_hash=?').run(Date.now(), digest(token))
        },
        pushStatus(owner, authorized) {
            if (authorized) {
                const entries = db.prepare('SELECT token_hash,grant_json FROM task_subscriptions WHERE owner=?').all(owner)
                for (const row of entries) if (!authorized(JSON.parse(row.grant_json))) remove.run(row.token_hash)
            }
            const row = db.prepare(`SELECT count(*) AS devices,max(last_seen) AS lastSeen
                FROM task_subscriptions WHERE owner=? AND expires>?`).get(owner, Date.now())
            return { devices: row.devices, lastSeen: row.lastSeen && new Date(row.lastSeen).toISOString() }
        },
        revoke(token) { remove.run(digest(token)) },
        revokeSession(stamp) { db.prepare('DELETE FROM task_subscriptions WHERE session_hash=?').run(digest(stamp)) },
        revokeAll(owner) { db.prepare('DELETE FROM task_subscriptions WHERE owner=?').run(owner) },
        revokeAllDevices() { db.exec('DELETE FROM task_subscriptions') },
    }
}
