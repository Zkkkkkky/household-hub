// Use the four roles registered by ecovacs_live. Entity IDs can be renamed in HA.
const roles = [
    ['cameraId', 'camera', '_live_view_camera'],
    ['startId', 'button', '_start_live_view'],
    ['stopId', 'button', '_stop_live_view'],
    ['sensorId', 'sensor', '_live_view_status'],
]
const inactive = new Set(['idle', 'stopped', 'auto_stopped', 'error', 'failed', 'timeout_waiting_video'])
const active = new Set(['requesting_session', 'starting', 'connecting', 'connected_waiting_video', 'video_received'])

// Keep duplicates ambiguous even when one entry is disabled or currently offline.
function uniqueIndex(items, key) {
    const index = new Map()
    for (const item of items) {
        const id = key(item)
        if (typeof id === 'string' && id) index.set(id, index.has(id) ? null : item)
    }
    return index
}

function validEntity(id, domain) {
    return typeof id === 'string' && id.startsWith(domain + '.') && /^[a-z_]+\.[a-z0-9_]+$/.test(id)
}

function targetsFor(device, liveEntries, registry) {
    const entries = liveEntries.filter((item) => item.device_id === device.id)
    const ids = {}
    let prefix, config
    for (const [key, domain, suffix] of roles) {
        const matches = entries.filter((item) => typeof item.unique_id === 'string' && item.unique_id.endsWith(suffix))
        if (matches.length !== 1) return null
        const [entry] = matches
        if (entry.disabled_by || !validEntity(entry.entity_id, domain) || registry.get(entry.entity_id) !== entry) return null
        prefix ??= entry.unique_id.slice(0, -suffix.length)
        config ??= entry.config_entry_id
        if (!prefix.trim() || entry.unique_id !== prefix + suffix ||
            typeof config !== 'string' || !config.trim() || entry.config_entry_id !== config) return null
        ids[key] = entry.entity_id
    }
    if (device.config_entries && !device.config_entries.includes(config)) return null
    const identifiers = device.identifiers?.filter((item) => item[0] === 'ecovacs_live')
    if (identifiers?.length && (identifiers.length !== 1 || identifiers[0][1] !== prefix)) return null
    return ids
}

function statusFor(states, ids) {
    const vacuum = states.get(ids.vacuumId)
    const camera = states.get(ids.cameraId)
    const sensor = states.get(ids.sensorId)
    for (const id of Object.values(ids)) {
        const raw = states.get(id)
        // A button reports "unknown" until the first press.
        if (typeof raw?.state !== 'string' || !raw.state || raw.state === 'unavailable' ||
            raw.attributes?.restored || (raw.state === 'unknown' && !id.startsWith('button.'))) return 'unavailable'
    }
    const streaming = sensor.attributes?.streaming
    if (['cleaning', 'paused', 'returning'].includes(vacuum.state) ||
        ['streaming', 'recording'].includes(camera.state) || streaming === true || active.has(sensor.state)) return 'busy'
    if (['idle', 'docked'].includes(vacuum.state) && camera.state === 'idle' &&
        inactive.has(sensor.state) && (streaming === undefined || streaming === false)) return 'ready'
    return 'unavailable'
}

// Backend only. Pass just the status to the dashboard, never the service targets.
export function robotVideoBindings([states, deviceRegistry, entityRegistry]) {
    const result = new Map()
    const vacuums = entityRegistry.filter((entry) =>
        entry.platform === 'household_ecovacs' && validEntity(entry.entity_id, 'vacuum'))
    if (!vacuums.length) return result

    const live = entityRegistry.filter((entry) => entry.platform === 'ecovacs_live')
    const liveIds = new Set(live.map((entry) => entry.device_id))
    const cameras = deviceRegistry.filter((device) => liveIds.has(device.id) ||
        device.identifiers?.some(([domain]) => domain === 'ecovacs_live'))
    const bySerial = uniqueIndex(cameras, (device) => device.serial_number)
    const devices = uniqueIndex(deviceRegistry, (device) => device.id)
    // Older household_ecovacs entries put the Open Platform deviceName (serial) in model.
    const serialOf = (entry) => {
        const device = devices.get(entry.device_id)
        return device?.serial_number || device?.model
    }
    const owners = uniqueIndex(vacuums, serialOf)
    const registry = uniqueIndex(entityRegistry, (entry) => entry.entity_id)
    const readings = uniqueIndex(states, (state) => state.entity_id)
    for (const entry of vacuums) {
        const device = devices.get(entry.device_id)
        if (!device || device.disabled_by || device.entry_type === 'service' || entry.disabled_by || result.has(device.id)) continue
        const binding = { vacuumId: entry.entity_id, status: live.length || cameras.length ? 'unmatched' : 'setup' }
        result.set(device.id, binding)
        const serial = serialOf(entry)
        if (registry.get(entry.entity_id) !== entry || owners.get(serial) !== entry ||
            !serial.trim() || /^(?:none|null|unknown|unavailable)$/i.test(serial)) continue
        const camera = bySerial.get(serial)
        if (!camera || devices.get(camera.id) !== camera || camera.disabled_by || camera.entry_type === 'service') continue
        const targets = targetsFor(camera, live, registry)
        if (!targets) continue
        const ids = { vacuumId: entry.entity_id, ...targets }
        result.set(device.id, { ...ids, status: statusFor(readings, ids) })
    }
    return result
}
