// Apply the assistant account's grants to an existing HA view. Never rebuild
// capabilities from the raw registry or change the source shared by readers.
export function scopeDevices(snapshot, access) {
    const devices = []
    for (const device of snapshot.devices) {
        const allows = module => access.allows('ha', device.id, module) === true
        if (!allows('visible')) continue
        const control = allows('control')
        const camera = device.entities.some(entity => entity.domain === 'camera')
        const preview = (camera || device.robotVideo) && allows('preview')
        const vision = camera && preview && allows('vision')
        const entities = []
        for (const entity of device.entities) {
            if (!preview && entity.domain === 'camera') continue
            if (access.restricted && (entity.domain === 'scene' || entity.domain === 'script')) continue
            let item = entity
            if (!control && item.controls?.length) item = { ...item, controls: [] }
            if (!vision && item.visionCamera) {
                item = { ...item }
                delete item.visionCamera
            }
            entities.push(item)
        }
        if (!entities.length) continue
        const item = { ...device, entities }
        if (!control) {
            if (!item.controlBlocked) item.controlNote = '当前账号只能查看此设备。'
            item.controlBlocked = true
        }
        if (item.robotVideo && (!preview || !entities.some(entity =>
            entity.domain === 'vacuum' && entity.id === item.robotVideo.vacuumId))) delete item.robotVideo
        if (item.cameraSourceGroups) {
            const visible = new Set(entities.filter(entity => entity.domain === 'camera').map(entity => entity.id))
            const groups = item.cameraSourceGroups.map(group => group.filter(id => visible.has(id)))
                .filter(group => group.length > 1)
            if (groups.length) item.cameraSourceGroups = groups
            else delete item.cameraSourceGroups
        }
        devices.push(item)
    }
    // HA scenes and scripts can target devices outside the visible inventory.
    return { ...snapshot, devices, ...(access.restricted && { scenes: [], scripts: [] }) }
}
