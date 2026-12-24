import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'

const filename = 'kudouding-binding.json'
const valid = data => typeof data?.deviceId === 'string' && data.deviceId.length > 0 &&
    Array.isArray(data.entityIds) && data.entityIds.length > 0 &&
    data.entityIds.every(id => typeof id === 'string' && /^camera\.[a-z0-9_]{1,248}$/.test(id))

// Local display mapping only. No URL, password or authorization is stored here.
// A replacement pairing must not claim the previous camera's HA profiles.
export function kudoudingBinding(runtime, version) {
    if (!version) return null
    try {
        const data = JSON.parse(readFileSync(join(runtime, filename), 'utf8'))
        return data.version === version && valid(data) ? data : null
    } catch { return null }
}

export function saveKudoudingBinding(runtime, version, { deviceId, entityIds }) {
    if (!version || !valid({ deviceId, entityIds })) throw new Error('无法确认酷豆丁原视频源。')
    const file = join(runtime, filename)
    const temp = file + '.' + randomUUID() + '.tmp'
    writeFileSync(temp, JSON.stringify({ version, deviceId, entityIds }), { flag: 'wx', mode: 0o600, flush: true })
    renameSync(temp, file)
}

export function withoutBackupVideo(snapshot, binding, customName) {
    if (!binding) return snapshot
    const devices = snapshot.devices.flatMap(device => {
        if (device.id !== binding.deviceId) return [device]
        const entities = device.entities.filter(entity => !(entity.visionCamera && binding.entityIds.includes(entity.id)))
        if (!entities.length) return []
        return [{ ...device, entities, ...(customName && { name: customName }) }]
    })
    return { ...snapshot, devices }
}
