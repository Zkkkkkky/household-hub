import { createHash, randomUUID } from 'node:crypto'
import { HomeAssistantError } from '../network/ha-client.mjs'
import { normalizeDevices } from '../home-assistant.mjs'
import { createDeviceNames } from './names.mjs'

const hash = value => createHash('sha256').update(value).digest('hex')
const key = (...parts) => hash(JSON.stringify(parts))
const platform = 'household_philips_water'
const conflict = () => new HomeAssistantError('设备来源、权限或路由已变化，请刷新后核对。', 409)
const kinds = ['read', 'control', 'video', 'diagnostics', 'automation']

function vendorIds(device) {
    const ids = device?.identifiers?.filter(item => Array.isArray(item) && item[0] === platform) ?? []
    return ids.map(item => typeof item[1] === 'string' && item[1].trim() ? hash(item[1]) : null)
}
function fingerprint(device) {
    const ids = vendorIds(device)
    return ids.length === 1 ? ids[0] : null
}

function volumeControl(entity) {
    return entity.controls?.find(item => item.action === 'set_preset' && item.field === 'volumeMl')
}

function counts(items) {
    const result = new Map()
    for (const item of items) result.set(item, 1 + (result.get(item) ?? 0))
    return result
}

function identity(entry) {
    // Prefer the registry row over the human-editable entity_id. Some HA
    // versions supply only the integration's stable unique_id.
    const source = entry.id ? ['registry', entry.id] : entry.unique_id ?
        ['unique', entry.entity_id.split('.')[0], entry.unique_id] : ['alias', entry.entity_id]
    return key(entry.device_id, entry.platform, source)
}

export function createCatalog(db) {
    const names = createDeviceNames(db)
    db.exec(`
        CREATE TABLE IF NOT EXISTS catalog_rooms (
            id TEXT PRIMARY KEY, area TEXT NOT NULL UNIQUE, name TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS catalog_devices (
            id TEXT PRIMARY KEY, ha_device TEXT NOT NULL, source_key TEXT UNIQUE NOT NULL,
            room_id TEXT NOT NULL, name TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS catalog_entities (
            id TEXT PRIMARY KEY, device_id TEXT NOT NULL, source_key TEXT NOT NULL,
            ha_entity TEXT NOT NULL, room_id TEXT NOT NULL, name TEXT NOT NULL, domain TEXT NOT NULL,
            UNIQUE(device_id, source_key));
        CREATE TABLE IF NOT EXISTS catalog_links (
            device_id TEXT NOT NULL, entity_id TEXT NOT NULL, ha_device TEXT NOT NULL,
            ha_entity TEXT NOT NULL, PRIMARY KEY(entity_id,ha_entity));
        CREATE INDEX IF NOT EXISTS catalog_alias ON catalog_links(ha_entity);
        CREATE TABLE IF NOT EXISTS catalog_capabilities (
            entity_id TEXT NOT NULL, kind TEXT NOT NULL, PRIMARY KEY(entity_id,kind));
        CREATE TABLE IF NOT EXISTS capability_routes (
            id TEXT PRIMARY KEY, device_id TEXT NOT NULL, ha_device TEXT NOT NULL,
            fingerprint TEXT NOT NULL, mode TEXT NOT NULL DEFAULT 'ha'
                CHECK (mode IN ('ha','direct','frozen')),
            version INTEGER NOT NULL DEFAULT 1, options TEXT NOT NULL,
            matched INTEGER NOT NULL DEFAULT 0, mismatched INTEGER NOT NULL DEFAULT 0,
            checked INTEGER, compared INTEGER, unresolved INTEGER NOT NULL DEFAULT 0);
        CREATE UNIQUE INDEX IF NOT EXISTS one_writer_per_volume
            ON capability_routes(fingerprint) WHERE mode!='ha';
        CREATE TABLE IF NOT EXISTS catalog_comparisons (
            route TEXT PRIMARY KEY, checked INTEGER NOT NULL, ha_ml INTEGER, direct_ml INTEGER,
            outcome TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS catalog_grants (
            route TEXT NOT NULL, member TEXT NOT NULL, binding TEXT NOT NULL, origin TEXT NOT NULL,
            version INTEGER NOT NULL, expires INTEGER NOT NULL, PRIMARY KEY(route,member,binding,origin));
        CREATE TABLE IF NOT EXISTS catalog_audit (
            id INTEGER PRIMARY KEY, route TEXT NOT NULL, version INTEGER NOT NULL,
            actor TEXT NOT NULL, event TEXT NOT NULL, created INTEGER NOT NULL);
    `)
    const upsertRoom = db.prepare(`INSERT INTO catalog_rooms VALUES (?,?,?)
        ON CONFLICT(area) DO UPDATE SET name=excluded.name RETURNING id`)
    const upsertDevice = db.prepare(`INSERT INTO catalog_devices VALUES (?,?,?,?,?)
        ON CONFLICT(source_key) DO UPDATE SET name=excluded.name, room_id=excluded.room_id RETURNING id`)
    const upsertEntity = db.prepare(`INSERT INTO catalog_entities VALUES (?,?,?,?,?,?,?)
        ON CONFLICT(device_id,source_key) DO UPDATE SET ha_entity=excluded.ha_entity,
        room_id=excluded.room_id, name=excluded.name, domain=excluded.domain RETURNING id`)
    const link = db.prepare('INSERT OR IGNORE INTO catalog_links VALUES (?,?,?,?)')
    const feature = db.prepare('INSERT INTO catalog_capabilities VALUES (?,?)')
    const clear = db.prepare('DELETE FROM catalog_capabilities')
    const routeById = db.prepare('SELECT * FROM capability_routes WHERE id=?')
    const reserved = db.prepare("SELECT * FROM capability_routes WHERE mode!='ha'")
    const byDevice = db.prepare('SELECT * FROM capability_routes WHERE ha_device=? ORDER BY version DESC')
    const log = db.prepare('INSERT INTO catalog_audit(route,version,actor,event,created) VALUES (?,?,?,?,?)')
    const revoke = db.prepare('DELETE FROM catalog_grants WHERE route=?')
    function audit(route, actor, event) {
        log.run(route.id, route.version, key(actor), event, Date.now())
    }
    function transaction(run) {
        db.exec('BEGIN IMMEDIATE')
        try {
            const result = run()
            db.exec('COMMIT')
            return result
        } catch (e) {
            db.exec('ROLLBACK')
            throw e
        }
    }
    function current(id, version) {
        const row = routeById.get(id)
        if (!row || row.version !== version) throw conflict()
        return row
    }
    function occupied(row) {
        return !!db.prepare(`SELECT 1 FROM capability_routes WHERE id<>? AND (mode!='ha' OR unresolved=1)
            AND (ha_device=? OR fingerprint=?)`).get(row.id, row.ha_device, row.fingerprint)
    }
    function change(route, mode, actor, reason, options = route.options) {
        current(route.id, route.version)
        if (mode === 'direct' && occupied(route)) throw conflict()
        db.prepare(`UPDATE capability_routes SET mode=?, version=version+1, checked=NULL,
            compared=NULL, options=? WHERE id=?`).run(mode, options, route.id)
        revoke.run(route.id)
        audit(route, actor, reason)
    }

    // Only an explicitly requested, fresh administrator inventory can publish
    // mappings. Member GETs and background patrols cannot populate this table.
    function sync(raw) {
        const [, devices, entities, areas] = raw
        const sources = new Map(devices.map(d => [d.id, d]))
        const entries = new Map(entities.map(e => [e.entity_id, e]))
        const ambiguous = sources.size !== devices.length || entries.size !== entities.length
        const snapshot = ambiguous ? { devices: [] } : normalizeDevices(raw, false, true)
        const locations = new Map(areas.map(a => [a.area_id, a.name]))
        const fingerprints = counts(devices.flatMap(vendorIds))
        const volumes = counts(entities.filter(e => e.platform === platform &&
            e.translation_key === 'preset_volume').map(e => e.device_id))
        const keys = counts(entities.map(identity))
        const pilots = new Map()
        const report = []
        const changed = []
        const active = db.prepare("SELECT * FROM capability_routes WHERE mode!='ha' OR unresolved=1").all()
        const room = area => upsertRoom.get(randomUUID(), area || '', locations.get(area) || '未分配房间').id
        return transaction(() => {
            // Feature rows represent the current inventory. Historical IDs and
            // aliases survive deletion, but never retain a stale capability.
            clear.run()
            for (const device of snapshot.devices) {
                const source = sources.get(device.id)
                const digest = fingerprint(source)
                const sourceKey = key(device.id, digest)
                const id = upsertDevice.get(randomUUID(), device.id, sourceKey, room(source.area_id), device.name).id
                const totals = new Map(kinds.map(kind => [kind, 0]))
                let pilot
                for (const entity of device.entities) {
                    const entry = entries.get(entity.id)
                    const unique = identity(entry)
                    if (keys.get(unique) !== 1) continue
                    const area = entry.area_id || source.area_id
                    const entityId = upsertEntity.get(randomUUID(), id, unique, entity.id, room(area),
                        entity.name, entity.domain).id
                    link.run(id, entityId, device.id, entity.id)
                    function add(kind) {
                        feature.run(entityId, kind)
                        totals.set(kind, totals.get(kind) + 1)
                    }
                    add('read')
                    if (entity.controls?.length) add('control')
                    if (entity.visionCamera || device.robotVideo?.vacuumId === entity.id) add('video')
                    if (entry.entity_category === 'diagnostic') add('diagnostics')
                    if (entity.domain === 'automation') add('automation')
                    if (volumes.get(device.id) !== 1 || entry.platform !== platform ||
                        entry.translation_key !== 'preset_volume' || !digest ||
                        fingerprints.get(digest) !== 1 || device.controlBlocked || entity.domain !== 'sensor' ||
                        (entity.unit && !/^ml$/i.test(entity.unit))) continue
                    const control = volumeControl(entity)
                    if (!control || !Number.isInteger(control.value) || !control.options?.length) {
                        // An unavailable HA sensor is not an identity change.
                        // Keep independent grants; don't use this as a sample.
                        const old = routeById.get(entityId)
                        if (old && old.mode !== 'ha' && ['unknown','unavailable'].includes(entity.state)) {
                            pilot = entityId
                            pilots.set(entityId, { unavailable: true })
                        }
                        continue
                    }
                    const options = JSON.stringify(control.options.map(o => o.value).sort((a, b) => a - b))
                    db.prepare(`INSERT OR IGNORE INTO capability_routes(id,device_id,ha_device,fingerprint,options)
                        VALUES (?,?,?,?,?)`).run(entityId, id, device.id, digest, options)
                    const route = routeById.get(entityId)
                    if (route.options !== options) {
                        change(route, route.mode === 'ha' ? 'ha' : 'frozen', 'catalog', 'options_changed', options)
                        changed.push(route.id)
                    }
                    pilot = entityId
                    pilots.set(entityId, { value: control.value, haEntityId: entity.id, reportedAt: entity.reportedAt })
                }
                const name = names.lookup('ha', device.id) ?? device.name
                report.push({ id, name, room: device.room, haDeviceId: device.id, pilot,
                    capabilities: kinds.map(kind => ({ kind, entityCount: totals.get(kind) })) })
            }
            // No transfer of a grant to a replacement, duplicate or missing target.
            for (const row of active) {
                if (pilots.has(row.id)) continue
                if (row.mode === 'direct') {
                    change(row, 'frozen', 'catalog', 'mapping_lost')
                    changed.push(row.id)
                }
                // The operator must be able to retire a detached reservation.
                // Don't disclose old room names or readings from the previous inventory.
                report.push({ id: row.device_id, haDeviceId: row.ha_device, name: '旧映射，需核对',
                    room: '已停用', pilot: row.id, capabilities: [] })
                pilots.set(row.id, { detached: true })
            }
            return { report, pilots, changed, ambiguous }
        })
    }

    // Suppress the old data/control path on *every* HA view, including tools
    // and remote views. A changed HA ID cannot silently regain write access.
    function project(snapshot, raw) {
        const protectedRows = reserved.all()
        if (!protectedRows.length) return snapshot
        const ids = new Set(protectedRows.map(r => r.ha_device))
        const fingerprints = new Set(protectedRows.map(r => r.fingerprint))
        for (const source of raw[1]) {
            const matches = source.identifiers?.some(item => item[0] === platform &&
                typeof item[1] === 'string' && fingerprints.has(hash(item[1])))
            if (matches) ids.add(source.id)
        }
        const volumeIds = new Set(raw[2].filter(e => e.platform === platform &&
            e.translation_key === 'preset_volume').map(e => e.entity_id))
        return { ...snapshot, devices: snapshot.devices.flatMap(device => {
            if (!ids.has(device.id)) return [device]
            const entities = device.entities.filter(e => !volumeIds.has(e.id) && !volumeControl(e))
            return entities.length ? [{ ...device, entities }] : []
        }) }
    }

    function routeTag(command) {
        if (!command) return 'ha-v1'
        const target = command.request ?? command
        if (typeof target.deviceId === 'string' && target.deviceId.startsWith('philips_water_')) {
            return 'philips-direct:' + target.deviceId
        }
        const water = target.data?.volumeMl !== undefined || target.params?.volumeMl !== undefined
        if (!water || typeof target.deviceId !== 'string') return 'ha-v1'
        const rows = byDevice.all(target.deviceId)
        if (!rows.length) return 'ha-v1'
        return 'ha-volume:' + key(rows.map(row => [row.id, row.version, row.mode]).sort())
    }
    function assertHA(command, expected) {
        if (command.domain !== platform || !Object.hasOwn(command.data ?? {}, 'volumeMl')) return
        if (routeTag(command) !== expected || byDevice.all(command.deviceId).some(r => r.mode !== 'ha' || r.unresolved)) throw conflict()
    }
    async function executeHA(request, actor, execute) {
        if (request.domain !== platform || !Object.hasOwn(request.data ?? {}, 'volumeMl')) return execute()
        const rows = db.prepare(`SELECT r.* FROM capability_routes r JOIN catalog_capabilities c
            ON r.id=c.entity_id AND c.kind='control' WHERE r.ha_device=?`).all(request.deviceId)
        if (!rows.length) return execute()
        // A HA operation may still be outstanding when the host next starts.
        // Invalidate previous comparisons even if the command ultimately fails.
        transaction(() => {
            for (const row of rows) {
                db.prepare('UPDATE capability_routes SET checked=NULL,compared=NULL,unresolved=1 WHERE id=?').run(row.id)
                audit(row, actor, 'ha_started')
            }
        })
        const result = await execute()
        const settled = ['updated','already_set','rejected','unsupported','permission_denied','unavailable','busy']
            .includes(result?.status)
        transaction(() => {
            for (const row of rows) {
                if (settled) db.prepare('UPDATE capability_routes SET unresolved=0 WHERE id=?').run(row.id)
                audit(row, actor, settled ? 'ha_finished' : 'ha_unconfirmed')
            }
        })
        return result
    }

    return {
        names, sync, project, routeTag, assertHA, executeHA, current, audit, transaction, change, occupied,
        links: () => db.prepare(`SELECT device_id AS deviceId,entity_id AS entityId,
            ha_device AS haDeviceId,ha_entity AS haEntityId FROM catalog_links`).all(),
        route: id => routeById.get(id),
        lastComparison: id => db.prepare(`SELECT checked,ha_ml AS haMl,direct_ml AS directMl,outcome
            FROM catalog_comparisons WHERE route=?`).get(id),
        startComparison(row) {
            current(row.id, row.version)
            db.prepare('UPDATE capability_routes SET checked=NULL,compared=NULL WHERE id=?').run(row.id)
        },
        compare(row, sample, reading, outcome, actor) {
            current(row.id, row.version)
            const matched = outcome === 'matched'
            const checked = Date.now()
            transaction(() => {
                db.prepare(`INSERT OR REPLACE INTO catalog_comparisons VALUES (?,?,?,?,?)`)
                    .run(row.id, checked, sample.value ?? null, reading?.volumeMl ?? null, outcome)
                db.prepare(`UPDATE capability_routes SET matched=matched+?, mismatched=mismatched+?,
                    checked=?, compared=? WHERE id=?`).run(+matched, +!matched, checked, matched ? sample.value : null, row.id)
                audit(row, actor, outcome)
            })
        },
        mark(row, pending, actor, event) {
            current(row.id, row.version)
            db.prepare('UPDATE capability_routes SET unresolved=? WHERE id=?').run(Number(pending), row.id)
            audit(row, actor, event)
        },
        grant(row, member, binding, origin, expires, actor) {
            current(row.id, row.version)
            db.prepare('INSERT OR REPLACE INTO catalog_grants VALUES (?,?,?,?,?,?)')
                .run(row.id, member, binding, origin, row.version, expires)
            audit(row, actor, 'grant')
        },
        granted: id => !!db.prepare('SELECT 1 FROM catalog_grants WHERE route=? AND expires>?').get(id, Date.now()),
        allowed(member, binding, origin) {
            return db.prepare(`SELECT r.*,d.name,rooms.name AS room,e.ha_entity,g.expires
                FROM catalog_grants g JOIN capability_routes r ON g.route=r.id AND g.version=r.version
                JOIN catalog_devices d ON r.device_id=d.id JOIN catalog_entities e ON r.id=e.id
                JOIN catalog_rooms rooms ON e.room_id=rooms.id
                WHERE r.mode='direct' AND g.member=? AND g.binding=? AND g.origin=? AND g.expires>?`)
                .all(member, binding, origin, Date.now())
                .map(row => ({ ...row, name: names.lookup('ha', row.ha_device) ?? row.name }))
        },
    }
}
