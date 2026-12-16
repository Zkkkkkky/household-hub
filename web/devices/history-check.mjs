import { isDeepStrictEqual } from 'node:util'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { backup, DatabaseSync } from 'node:sqlite'
import { indexHistory, inspectHistory } from './history.mjs'
import { createCatalog } from './catalog.mjs'

// Rehearse initial aliases on a disposable pre-migration copy. A registry
// entry does not establish availability, permission or a control option.
function rehearse(db, folder) {
    const registry = (name, key) => {
        const rows = JSON.parse(readFileSync(join(folder, 'core.' + name + '_registry'), 'utf8')).data[key]
        if (!Array.isArray(rows)) throw new Error()
        return rows
    }
    const devices = registry('device', 'devices')
    const entries = registry('entity', 'entities')
    const areas = registry('area', 'areas')
    const states = entries.map(({ entity_id }) => ({ entity_id, state: 'unavailable', attributes: {} }))
    const raw = [states, devices, entries, areas, {}]
    const before = inspectHistory(db)
    const catalog = createCatalog(db)
    if (db.prepare('SELECT 1 FROM capability_routes LIMIT 1').get()) throw new Error()
    const first = catalog.sync(raw)
    const second = catalog.sync(raw)
    const after = inspectHistory(db)
    if (first.ambiguous || !isDeepStrictEqual(first.report, second.report) ||
        before.rows !== after.rows || before.fingerprint !== after.fingerprint) throw new Error()
    return { mappedDevices: first.report.length, mappedEntities: catalog.links().length }
}

function catalogLinks(db) {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='catalog_links'").get()) return []
    return db.prepare(`SELECT device_id AS deviceId, entity_id AS entityId,
        ha_device AS haDeviceId, ha_entity AS haEntityId FROM catalog_links`).all()
}

function check(db, trial) {
    if (db.prepare('PRAGMA quick_check').get().quick_check !== 'ok') throw new Error()
    db.exec('BEGIN')
    const links = catalogLinks(db)
    const before = inspectHistory(db, links)
    if (!Object.keys(before.counts).length) throw new Error()
    db.exec('COMMIT')
    if (trial) {
        const first = indexHistory(db, links)
        const second = indexHistory(db, links)
        const after = inspectHistory(db, catalogLinks(db))
        const changed = [first, second, after].some(report => !isDeepStrictEqual(before, report))
        const indexed = new Map(db.prepare(
            'SELECT status, COUNT(*) AS n FROM catalog_history_refs GROUP BY status').all().map(r => [r.status, r.n]))
        if (changed || ['linked', 'unresolved', 'ambiguous', 'invalid'].some(key =>
            before[key] !== (indexed.get(key) ?? 0))) throw new Error()
    }
    return { ...before, trial, ...(trial ? { verified: true } : {}) }
}

async function run(path, trial, registry) {
    const source = new DatabaseSync(path, { readOnly: true })
    try {
        source.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=5000')
        if (!trial) return check(source, false)
        const folder = mkdtempSync(join(tmpdir(), 'household-history-'))
        try {
            // SQLite's online backup includes committed WAL data. Only this
            // disposable copy ever gets a writable connection.
            const destination = join(folder, 'trial.sqlite')
            await backup(source, destination)
            const copy = new DatabaseSync(destination)
            try {
                copy.exec('PRAGMA trusted_schema=OFF')
                const mapping = registry ? rehearse(copy, registry) : {}
                return { ...check(copy, true), ...mapping }
            } finally { copy.close() }
        } finally { rmSync(folder, { recursive: true, force: true }) }
    } finally { source.close() }
}

const [flag, file, mode, ...rest] = process.argv.slice(2)
if (flag !== '--db' || !file || file === ':memory:' || (mode && mode !== '--trial') ||
    (rest.length && (mode !== '--trial' || rest.length !== 2 || rest[0] !== '--registry' || !rest[1]))) {
    console.error('node web/devices/history-check.mjs --db <SQLite 文件路径> [--trial [--registry <HA 备份的 .storage 目录>]]')
    process.exitCode = 2
} else {
    try { console.log(JSON.stringify(await run(file, mode === '--trial', rest[1]), null, 2)) }
    catch {
        // Never include DB paths, SQLite statements or data in command output.
        console.error('历史核对失败。请检查数据库、目录架构、备份权限及临时空间。')
        process.exitCode = 1
    }
}
