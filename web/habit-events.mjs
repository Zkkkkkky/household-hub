import { createHash } from 'node:crypto'

export function memberKey(id) {
    return 'member:' + createHash('sha256').update(id).digest('hex')
}

// State changes are evidence only for known devices with a direct HA user
// context. Do not infer the actor from the last browser or the daemon token.
function manualChange(event, snapshot) {
    const { entity_id: entityId, old_state: before, new_state: after } = event || {}
    const actor = after?.context?.user_id
    if (!snapshot || typeof actor !== 'string' || !actor.trim() || after.context.parent_id ||
        !entityId || after.entity_id !== entityId || before?.entity_id !== entityId ||
        (after.context.id && after.context.id === before.context?.id) ||
        [before.state, after.state].some(state => !state || ['unknown', 'unavailable'].includes(state))) return
    const device = snapshot.devices.find(item => item.entities.some(entity => entity.id === entityId))
    if (!device || device.controlBlocked) return
    const entity = device.entities.find(item => item.id === entityId)
    const { domain } = entity
    const old = before.attributes || {}
    const attrs = after.attributes || {}
    const changed = field => Number.isFinite(attrs[field]) && Number.isFinite(old[field]) && attrs[field] !== old[field]
    const observed = (service, params = {}) => ({
        source: 'ha_manual', outcomeStatus: 'updated', room: entity.room || device.room,
        deviceName: device.name || entity.name, domain, entityId, service, params,
        createdAt: after.last_updated || new Date().toISOString(),
    })
    if (domain === 'climate' && changed('temperature')) return observed('set_temperature', { temperature: attrs.temperature })
    if (domain === 'humidifier' && changed('humidity')) return observed('set_humidity', { humidity: attrs.humidity })
    if (domain === 'light' && after.state === 'on' && changed('brightness')) {
        return observed('turn_on', { brightness_pct: Math.round(attrs.brightness / 2.55) })
    }
    if (domain === 'fan' && after.state === 'on' && changed('percentage')) return observed('set_percentage', { percentage: attrs.percentage })
    if (before.state === after.state) return
    if (['light', 'fan', 'switch', 'humidifier'].includes(domain) && ['on', 'off'].includes(after.state)) {
        return observed('turn_' + after.state)
    }
    if (domain === 'vacuum' && after.state === 'cleaning') return observed('start')
    if (domain === 'climate') {
        return after.state === 'off' ? observed('turn_off') : observed('set_hvac_mode', { hvac_mode: after.state })
    }
    if (domain === 'cover' && ['open', 'closed'].includes(after.state)) {
        return observed(after.state === 'open' ? 'open_cover' : 'close_cover')
    }
}

export function createHabitEvents(manager) {
    // HA may report the very same operation before an HTTP readback completes.
    // Suppress local echoes even if learning is disabled for the initiating member.
    const local = new Map()
    return {
        noteCommand(entityId) {
            const now = Date.now()
            for (const [key, until] of local) if (until <= now) local.delete(key)
            local.set(entityId, now + 60_000)
        },
        onStateChange(data, snapshot) {
            if ((local.get(data?.entity_id) || 0) > Date.now() || !manager.householdLearning()) return
            const event = manualChange(data, snapshot)
            if (event) manager.observeHousehold(event, memberKey(data.new_state.context.user_id))
        },
    }
}
