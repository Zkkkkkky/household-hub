// Apply only contiguous changes from the same filtered member view.
// A missing delta or a restarted backend requires a fresh snapshot.
export function applyChanges(snapshot, event) {
    if (!snapshot || !event?.epoch || snapshot.epoch !== event.epoch ||
        !Number.isSafeInteger(event.revision)) return null
    if (event.revision <= snapshot.revision) return snapshot
    if (snapshot.revision !== event.previousRevision || event.revision !== snapshot.revision + 1 ||
        !Array.isArray(event.upserts) || !Array.isArray(event.removed)) return null
    const map = new Map(snapshot.devices.map(device => [device.id, device]))
    for (const id of event.removed) map.delete(id)
    for (const item of event.upserts) {
        if (!item?.id || !Array.isArray(item.entities)) return null
        map.set(item.id, item)
    }
    return {
        ...snapshot, devices: [...map.values()].sort((a, b) =>
            (a.room || '').localeCompare(b.room || '', 'zh-CN') || (a.name || '').localeCompare(b.name || '', 'zh-CN')),
        scripts: event.scripts ?? snapshot.scripts, scenes: event.scenes ?? snapshot.scenes,
        revision: event.revision, updatedAt: event.updatedAt, syncedAt: event.syncedAt, sourceStatus: event.sourceStatus,
    }
}

export function attachDeviceEvents(stream, { current, stamp, read, render, reset, reload, verify }) {
    let ready = false
    let disconnected = false
    const listen = (name, handler) => stream.addEventListener(name, event => {
        if (!current()) return
        try { handler(JSON.parse(event.data)) }
        catch { reset('同步中断，正在重新读取。'); reload() }
    })
    listen('ready', data => {
        if (data.sessionStamp !== stamp) {
            ready = false
            stream.close()
            reset('登录已变化，请重新验证。')
            void verify()
            return
        }
        ready = true
        if (disconnected) reload()
        disconnected = false
    })
    stream.addEventListener('error', () => {
        if (!current()) return
        ready = false
        disconnected = true
        const snapshot = read()
        if (snapshot) render({ ...snapshot, sourceStatus: 'disconnected' })
        void verify()
    })
    listen('devices_changed', delta => {
        if (!ready) return
        const before = read()
        const next = applyChanges(before, delta)
        if (!next) return reload(delta)
        if (next !== before) render(next)
    })
    listen('devices_reset', event => {
        if (!ready) return
        reset(event.reason === 'denied' ? '设备权限需要重新验证。' : '设备服务正在重新同步。')
        if (event.reason === 'denied') void verify()
        else if (event.reason !== 'offline') reload()
    })
    listen('source_status', event => {
        if (!ready) return
        if (['offline', 'denied'].includes(event.sourceStatus)) {
            reset(event.sourceStatus === 'denied' ? '设备权限需要重新验证。' : '设备服务暂不可用，正在重试。')
            return
        }
        const snapshot = read()
        if (!snapshot || snapshot.epoch !== event.epoch || snapshot.revision < event.revision) return reload(event)
        if (snapshot.revision === event.revision) render({ ...snapshot, syncedAt: event.syncedAt, sourceStatus: event.sourceStatus })
    })
}
