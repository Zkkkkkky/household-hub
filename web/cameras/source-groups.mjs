import { haOrigin } from '../network/ha-client.mjs'

// Match only within one member's visible device. HA compares authenticated
// stream URLs locally. Neither those URLs nor their hashes belong in the UI.
function candidates(device) {
    return device.entities.filter(entity => entity.domain === 'camera' && entity.compatibleVideo &&
        entity.visionCamera && !['off', 'unknown', 'unavailable'].includes(entity.state)).map(entity => entity.id)
}

export async function readCameraGroups(token, snapshot, signal) {
    const targets = snapshot.devices.map(device => [device.id, candidates(device)])
        .filter(([, ids]) => ids.length > 1 && ids.length <= 16)
    const groups = new Map()
    if (!targets.length) return groups
    const timeout = AbortSignal.timeout(2500)
    await Promise.all(targets.map(async ([deviceId, entityIds]) => {
        try {
            const response = await fetch(haOrigin + '/api/household_camera/source_groups', {
                method: 'POST', redirect: 'error', cache: 'no-store',
                signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
                headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
                body: JSON.stringify({ entityIds }),
            })
            if (!response.ok) return await response.body?.cancel()
            const data = await response.json()
            if (!Array.isArray(data?.groups) || !data.groups.length) return
            const remaining = new Set(entityIds)
            for (const group of data.groups) {
                if (!Array.isArray(group) || group.length < 2 || !group.every(id => remaining.delete(id))) return
            }
            groups.set(deviceId, data.groups)
        } catch {
            // Older components and offline cameras still have independent playback options.
        }
    }))
    return groups
}

// Re-check visibility on every event patch, including permission-only updates.
export function applyCameraGroups(snapshot, groups) {
    if (!groups?.size) return
    for (const device of snapshot.devices) {
        const matches = groups.get(device.id)
        if (!matches) continue
        const visible = candidates(device)
        const current = matches.map(group => visible.filter(id => group.includes(id))).filter(group => group.length > 1)
        if (current.length) device.cameraSourceGroups = current
    }
}
