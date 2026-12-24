import { protectedDomains, sensitiveSwitchPattern } from '../control-options.mjs'
import { isSensitiveMemory } from '../memory-extractor.mjs'

const domains = new Set([
    'binary_sensor', 'climate', 'cover', 'fan', 'humidifier', 'light',
    'media_player', 'sensor', 'switch', 'vacuum', 'water_heater',
])
const privateClasses = new Set([
    'location', 'motion', 'moving', 'occupancy', 'presence', 'sound', 'vibration',
    'door', 'garage_door', 'gate', 'lock', 'tamper',
])
const publicStates = new Set([
    'on', 'off', 'unavailable', 'unknown', 'standby', 'idle', 'playing', 'paused',
    'buffering', 'open', 'closed', 'opening', 'closing', 'docked', 'cleaning',
    'returning', 'heat', 'cool', 'heat_cool', 'dry', 'fan_only', 'auto', '常温', '冰水',
])

// Narrow the daemon snapshot before any of the shared agent tools see it.
// In particular, the overview otherwise includes raw states for stale entities.
export function taskSnapshot(snapshot) {
    const devices = snapshot.devices.flatMap(device => {
        if (device.controlBlocked || device.lanStatus || isSensitiveMemory(device.name) ||
            isSensitiveMemory(device.room) || device.entities.some(e => protectedDomains.has(e.domain))) return []
        const entities = device.entities.flatMap(entity => {
            if (!domains.has(entity.domain) || privateClasses.has(entity.attributes?.device_class) ||
                isSensitiveMemory(entity.name) || isSensitiveMemory(entity.unit) ||
                (entity.domain === 'switch' && sensitiveSwitchPattern.test([device.name, entity.name, entity.id].join(' ')))) return []
            const state = String(entity.state)
            if (!publicStates.has(state) && !/^-?\d{1,10}(?:\.\d{1,10})?$/u.test(state)) return []
            return [{ ...entity, id: undefined, controls: [] }]
        })
        return entities.length ? [{ ...device, model: undefined, entities }] : []
    })
    return { updatedAt: snapshot.updatedAt, devices, haUnavailable: snapshot.haUnavailable }
}

const categories = new Set([
    'timeout', 'authentication_error', 'connection_error', 'setup_error', 'integration_log', 'vendor_command_rejected',
])

// Do not spread vendor responses or log records into a scheduled model request.
export function taskDiagnostics({ homeAssistantLog, vendorErrors = [] }) {
    const entries = (homeAssistantLog?.entries ?? []).slice(0, 12).flatMap(item => {
        if (!categories.has(item.category)) return []
        return [{
            scope: item.scope === 'device' ? 'device' : 'integration',
            category: item.category,
            ...(Number.isInteger(item.code) && { code: item.code }),
            ...(Number.isFinite(Date.parse(item.lastGroupTimestamp)) && {
                lastGroupTimestamp: new Date(item.lastGroupTimestamp).toISOString(),
            }),
        }]
    })
    const status = ['ok', 'permission_denied'].includes(homeAssistantLog?.status) ? homeAssistantLog.status : 'unavailable'
    return {
        homeAssistantLog: { status, entries },
        vendorErrors: vendorErrors.slice(0, 12).flatMap(({ operation, code }) =>
            ['GetWorkState', 'GetBatteryInfo'].includes(operation) ? [{ operation, code: Number.isInteger(code) ? code : null }] : []),
    }
}
