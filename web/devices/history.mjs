import { createHash } from 'node:crypto'

// Only business data participates in the reconciliation. In particular the
// derived index below, search indexes and catalog snapshots are not evidence.
const sources = [
    'members', 'identity_links', 'trusted_bindings', 'trusted_remote_revocations',
    'conversation_turns', 'household_memory', 'memory_settings', 'memory_origins',
    'memory_summary_facts', 'learning_settings', 'habit_observations', 'habit_feedback',
    'habit_evidence', 'proactive_settings', 'proactive_feedback', 'patrol_events',
    'scheduled_tasks', 'schedule_owners', 'pending_actions', 'approval_owners',
    'command_receipts', 'action_audit_log', 'catalog_audit', 'household_reports', 'household_report_counts',
    'household_report_snapshot',
]
const hash = value => createHash('sha256').update(value).digest('hex')
const version = 1

function targets(links) {
    const lookup = new Map()
    function add(kind, key, deviceId, entityId = null) {
        if (!key) return
        const id = kind + ':' + key
        const old = lookup.get(id)
        if (old === undefined) lookup.set(id, { deviceId, entityId })
        else if (old && (old.deviceId !== deviceId || old.entityId !== entityId)) lookup.set(id, null)
    }
    for (const { deviceId, entityId, haDeviceId, haEntityId } of links) {
        if (!deviceId) continue
        add('device', haDeviceId, deviceId)
        add('device', deviceId, deviceId)
        if (!entityId || !haEntityId) continue
        add('entity', haEntityId, deviceId, entityId)
        add('entity', entityId, deviceId, entityId)
        // habit-learner hashes the HA domain and entity ID. Its older water
        // observations only hashed a display label, which cannot prove identity.
        const domain = haEntityId.split('.')[0]
        add('habit', hash(domain + ':' + haEntityId), deviceId, entityId)
    }
    return (kind, value) => {
        if (typeof value !== 'string' || !value.trim()) return { kind, status: 'invalid' }
        const match = lookup.get(kind + ':' + value)
        const status = match === undefined ? 'unresolved' : match === null ? 'ambiguous' : 'linked'
        return { kind, status, ref: hash(value), ...match }
    }
}

function* jsonReferences(text, resolve) {
    let root
    try { root = JSON.parse(text) }
    catch {
        // Old audits and patrols could be truncated at their storage limit.
        yield { kind: 'json', status: 'invalid' }
        return
    }
    const stack = [root]
    while (stack.length) {
        const item = stack.pop()
        if (!item || typeof item !== 'object') continue
        const refs = []
        for (const [field, value] of Object.entries(item)) {
            const key = field.replaceAll('_', '').toLowerCase()
            const kind = /^deviceids?$/.test(key) ? 'device'
                : /^(entity|camera|vacuum)ids?$/.test(key) ? 'entity' : null
            if (!kind) {
                if (value && typeof value === 'object') stack.push(value)
                continue
            }
            for (const id of Array.isArray(value) ? value : [value]) refs.push(resolve(kind, id))
        }
        // In an action, the device and entity must describe the same target.
        // A mismatched pair must never be silently remapped to two devices.
        const devices = refs.filter(ref => ref.kind === 'device')
        if (devices.length === 1 && devices[0].deviceId &&
            refs.some(ref => ref.deviceId && ref.deviceId !== devices[0].deviceId)) {
            for (const { kind, ref } of refs) yield { kind, ref, status: 'ambiguous' }
        } else yield* refs
    }
}

function* references(table, row, resolve) {
    if (table === 'habit_observations') yield resolve('habit', row.device)
    if (table === 'action_audit_log') {
        // The original text agent passed the HA device ID in entity_id for
        // water presets. The dashboard passed a full sensor entity instead.
        const entity = resolve('entity', row.entity_id)
        const device = row.domain === 'household_philips_water' && entity.status === 'unresolved' &&
            !row.entity_id.includes('.')
        yield device ? resolve('device', row.entity_id) : entity
    }
    for (const [key, value] of Object.entries(row)) {
        if (key.endsWith('_json') && value != null) yield* jsonReferences(value, resolve)
    }
}

function scan(db, links, collect) {
    const tables = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(t => t.name))
    const members = new Map()
    if (tables.has('identity_links')) {
        for (const row of db.prepare('SELECT owner,member_id FROM identity_links').iterate()) {
            members.set(row.owner, row.member_id)
        }
    }
    const bound = tables.has('schedule_owners') ? new Set(db.prepare(
        "SELECT schedule FROM schedule_owners WHERE owner != ''").all().map(row => row.schedule)) : new Set()
    const resolve = targets(links)
    const summary = {
        version, rows: 0, references: 0, linked: 0, unresolved: 0, ambiguous: 0, invalid: 0,
        pendingApprovals: 0, legacySchedules: 0, counts: {},
    }
    const groups = new Map()
    for (const table of sources) {
        if (!tables.has(table)) continue
        summary.counts[table] = 0
        // Order by the actual primary key, including composite keys, so a
        // backup that repacks SQLite pages produces the same fingerprint.
        const pk = db.prepare(`PRAGMA table_info(${table})`).all().filter(col => col.pk)
            .sort((a, b) => a.pk - b.pk).map(col => '"' + col.name.replaceAll('"', '""') + '"')
        for (const row of db.prepare(`SELECT * FROM ${table} ORDER BY ${pk.join(',') || 'rowid'}`).iterate()) {
            summary.counts[table]++
            summary.rows++
            if (table === 'pending_actions' && row.status === 'pending') summary.pendingApprovals++
            if (table === 'scheduled_tasks' && row.enabled && row.task_type === 'action_confirm' &&
                !bound.has(row.id)) summary.legacySchedules++
            // Schedule/approval fingerprints cannot be inverted to identify
            // a member. Never attribute these or shared audits to the caller.
            const owner = table === 'schedule_owners' ? null : row.owner ?? row.session_key ?? null
            if (!groups.has(owner)) groups.set(owner, createHash('sha256'))
            groups.get(owner).update(JSON.stringify([table, row]))
            let ordinal = 0
            for (const entry of references(table, row, resolve)) {
                summary.references++
                summary[entry.status]++
                collect?.([table, String(row.id), ordinal++, owner ? hash(owner) : null, members.get(owner) ?? null,
                    entry.kind, entry.ref ?? null, entry.status, entry.deviceId ?? null, entry.entityId ?? null])
            }
        }
    }
    summary.conflicts = summary.unresolved + summary.ambiguous + summary.invalid
    summary.owners = [...groups.keys()].filter(owner => owner && owner !== 'household').length
    // Reconcile every row within each owner first. Expose a single checksum,
    // never an owner's ID, sample text, settings or individual activity counts.
    summary.fingerprint = hash(JSON.stringify([...groups].map(([scope, digest]) => [scope, digest.digest('hex')])))
    return summary
}

function transaction(db, work) {
    db.exec('SAVEPOINT catalog_history')
    try {
        const result = work()
        db.exec('RELEASE catalog_history')
        return result
    } catch (error) {
        db.exec('ROLLBACK TO catalog_history; RELEASE catalog_history')
        throw error
    }
}

// Safe on a read-only connection, including pre-V3 databases with no catalog.
export function inspectHistory(db, links = []) {
    return transaction(db, () => scan(db, links))
}

// This is a derived, private cross-reference only, never a control target,
// approval, grant or authentication source. The original records stay intact.
export function indexHistory(db, links = []) {
    return transaction(db, () => {
        db.exec(`
            CREATE TABLE IF NOT EXISTS catalog_history_migrations (
                version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS catalog_history_refs (
                source TEXT NOT NULL, source_id TEXT NOT NULL, ordinal INTEGER NOT NULL,
                owner_hash TEXT, member_id TEXT, kind TEXT NOT NULL, reference_hash TEXT,
                status TEXT NOT NULL, device_id TEXT, entity_id TEXT,
                PRIMARY KEY (source,source_id,ordinal)
            ) WITHOUT ROWID;
            CREATE INDEX IF NOT EXISTS history_by_device ON catalog_history_refs(device_id,entity_id,owner_hash);
        `)
        if (db.prepare('SELECT MAX(version) AS v FROM catalog_history_migrations').get().v > version) {
            throw new Error('历史索引版本较新，请先升级管家。')
        }
        db.prepare('INSERT OR IGNORE INTO catalog_history_migrations VALUES (?,?)').run(version, Date.now())
        const remaining = new Map()
        const key = values => JSON.stringify(values.slice(0, 3))
        for (const row of db.prepare('SELECT * FROM catalog_history_refs').iterate()) {
            const values = Object.values(row)
            remaining.set(key(values), values)
        }
        const insert = db.prepare('INSERT OR REPLACE INTO catalog_history_refs VALUES (?,?,?,?,?,?,?,?,?,?)')
        const result = scan(db, links, values => {
            const id = key(values)
            const previous = remaining.get(id)
            if (!previous || values.some((value, i) => value !== previous[i])) insert.run(...values)
            remaining.delete(id)
        })
        const remove = db.prepare('DELETE FROM catalog_history_refs WHERE source=? AND source_id=? AND ordinal=?')
        for (const values of remaining.values()) remove.run(...values.slice(0, 3))
        return result
    })
}
