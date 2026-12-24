import { randomUUID } from 'node:crypto'
import { transaction } from '../memory-manager.mjs'
import { HomeAssistantError } from '../network/ha-client.mjs'

// Reserve space before accepting any bytes, including concurrent uploads.
// Only published rows (created_at set) can be listed or downloaded. If the
// service crashes during a write the reservation expires with the partial file.
export function createTransferStore(db) {
    db.exec(`
        CREATE TABLE IF NOT EXISTS transfer_files (
            id TEXT PRIMARY KEY, owner TEXT NOT NULL, name TEXT NOT NULL,
            size INTEGER NOT NULL, created_at INTEGER, expires_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS transfer_owner ON transfer_files(owner, created_at);
        CREATE INDEX IF NOT EXISTS transfer_expiry ON transfer_files(expires_at);
        CREATE TABLE IF NOT EXISTS transfer_cleanup (id TEXT PRIMARY KEY);
        CREATE TRIGGER IF NOT EXISTS transfer_removed AFTER DELETE ON transfer_files
        BEGIN
            INSERT INTO transfer_cleanup(id) VALUES (OLD.id);
        END;
    `)
    const usage = db.prepare(`SELECT count(*) AS count, coalesce(sum(size),0) AS used,
        count(*) FILTER (WHERE created_at IS NULL) AS pending FROM transfer_files
        WHERE owner=? AND expires_at>?`)
    const reserve = db.prepare('INSERT INTO transfer_files(id,owner,name,size,expires_at) VALUES(?,?,?,?,?)')
    const publish = db.prepare(`UPDATE transfer_files SET created_at=?,expires_at=?
        WHERE id=? AND owner=? AND created_at IS NULL AND expires_at>?`)
    const visible = 'FROM transfer_files WHERE owner=? AND created_at IS NOT NULL AND expires_at>?'
    const fields = 'SELECT id,name,size,created_at,expires_at '
    const all = db.prepare(fields + visible + ' ORDER BY created_at DESC, rowid DESC')
    const one = db.prepare(fields + visible + ' AND id=?')
    const summary = db.prepare('SELECT count(*) AS count, coalesce(sum(size),0) AS usedBytes, ' +
        'max(created_at) AS lastUpload, min(expires_at) AS nextExpiry ' + visible)
    const discard = db.prepare('DELETE FROM transfer_files WHERE owner=? AND id=?')
    const expire = db.prepare('DELETE FROM transfer_files WHERE expires_at<=?')
    const garbage = db.prepare('SELECT id FROM transfer_cleanup')
    const cleaned = db.prepare('DELETE FROM transfer_cleanup WHERE id=?')

    function file(row) {
        if (!row) throw new HomeAssistantError('文件不存在或已过期，请刷新中转站。', 404)
        return { id: row.id, name: row.name, size: row.size,
            createdAt: new Date(row.created_at).toISOString(), expiresAt: new Date(row.expires_at).toISOString() }
    }

    return {
        reserve(owner, name, size, limits, now) {
            return transaction(db, () => {
                const { count, used, pending } = usage.get(owner, now)
                if (pending >= 4) throw new HomeAssistantError('同时上传的文件太多，请稍后重试。', 429)
                if (count >= limits.maxFiles || used + size > limits.quotaBytes) {
                    throw new HomeAssistantError('中转站剩余空间或文件数不足，请先删除一些文件。', 413)
                }
                const id = randomUUID()
                reserve.run(id, owner, name, size, now + 10 * 60_000)
                return id
            })
        },
        publish(owner, id, hours, now) {
            if (!publish.run(now, now + hours * 3_600_000, id, owner, now).changes) {
                throw new HomeAssistantError('上传已失效，请刷新后重试。', 409)
            }
            return file(one.get(owner, now, id))
        },
        list: (owner, now) => all.all(owner, now).map(file),
        summary(owner, now) {
            const { count, usedBytes, lastUpload, nextExpiry } = summary.get(owner, now)
            return { count, usedBytes, lastUpload: count ? new Date(lastUpload).toISOString() : null,
                nextExpiry: count ? new Date(nextExpiry).toISOString() : null }
        },
        get: (owner, id, now) => file(one.get(owner, now, id)),
        discard: (owner, id) => discard.run(owner, id).changes,
        // A transaction in the Windows panel can erase an entire account
        // while the dashboard is offline. Keep the unlink queue durable.
        collect(now) {
            expire.run(now)
            return garbage.all().map(row => row.id)
        },
        cleaned: id => cleaned.run(id),
    }
}
