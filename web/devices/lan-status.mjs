import { isCurrent, requireSession } from '../auth/sessions.mjs'
import { lanDirectory } from '../lan-settings.mjs'
import { HomeAssistantError } from '../network/ha-client.mjs'
import { probeLanDevices } from './lan-probes.mjs'

const unknown = { status: '暂未确认', detail: '本次检测没有取得有效结果，请稍后刷新。', reachable: null }

function project(entry, name, sample, checkedAt) {
    const { id, kind, index, room } = entry
    const { status, detail, reachable, latencyMs, signalPct } = sample ?? unknown
    const lanStatus = { kind, index, status, detail, reachable, checkedAt }
    if (kind === 'ps5' && sample?.canWake === true && entry.paired) lanStatus.canWake = true
    const entities = []
    function sensor(key, label, value, unit = null) {
        entities.push({ id: 'sensor.' + id + '_' + key, domain: 'sensor', name: label, state: String(value),
            unit, attributes: {}, controls: [], reportedAt: checkedAt })
    }
    sensor('status', '检测结果', status)
    if (Number.isFinite(latencyMs)) {
        lanStatus.latencyMs = latencyMs
        sensor('latency', '局域网延迟', latencyMs, 'ms')
    }
    if (Number.isFinite(signalPct)) {
        lanStatus.signalPct = signalPct
        sensor('signal', '电脑接收信号', signalPct, '%')
    }
    sensor('detail', '检测依据', detail)
    return { id, name: name || entry.name, ...(name && { originalName: entry.name }),
        ...(kind === 'uu' && { aliases: ['网易 UU 游戏加速器', 'UU 加速器'] }),
        room, entities, controlBlocked: true, lanStatus }
}

// Only the bounded measurement is shared. Resolve grants and display names for each caller.
export function createLanStatus({ config, member, accessFor, lookupName = () => {}, probe = probeLanDevices, now = Date.now,
    ps5, dispatchPower, gameCenter }) {
    const directory = lanDirectory(config)
    const measurements = new Map()
    function measure(force, binding, remote) {
        const key = remote ? 'ps5' : 'home'
        const previous = measurements.get(key)
        if (previous && previous.binding === binding) {
            if (previous.pending) return previous.pending
            if (now() - previous.time < (force ? 3_000 : 15_000)) return previous
        }
        const sample = { binding }
        measurements.set(key, sample)
        const scope = remote ? { ps5: true, uuSsid: '', gateways: [] } : config
        sample.pending = Promise.resolve().then(() => probe(scope, { consoleTarget: binding })).catch(() => [])
            .then(rows => Object.assign(sample, { time: now(), rows, pending: null }))
        return sample.pending
    }

    function reader(session) {
        const site = session?.site
        if (!directory.length || !site || !(site.setup || site.secure) || !isCurrent(session)) return
        const binding = config.ps5 && ps5?.current()
        const remote = Boolean(site.remote)
        if (remote && (!site.secure || !binding?.remote)) return
        const owner = member(session)
        if (!owner) return
        const access = accessFor?.(session)
        const allowed = directory.filter(item => (!remote || item.kind === 'ps5') &&
            (!access || access.allows('lan', item.identity, 'visible')))
        if (!allowed.length) return
        const consoleEntry = allowed.find(item => item.kind === 'ps5')
        const canControl = consoleEntry && (!access || access.allows('lan', consoleEntry.identity, 'control'))
        const stamp = session.sessionStamp
        const permissions = session.permissionVersion
        function check(signal) {
            requireSession(session)
            if (signal?.aborted) throw new HomeAssistantError('已取消网络检测。', 408)
            if (session.site !== site || Boolean(site.remote) !== remote || !(remote ? site.secure : site.setup || site.secure) ||
                binding !== (config.ps5 && ps5?.current()) || stamp !== session.sessionStamp ||
                permissions !== session.permissionVersion || owner !== member(session) ||
                access?.revision !== accessFor?.(session)?.revision) {
                throw new HomeAssistantError('网络状态查看权限已变化，请刷新。', 403)
            }
        }
        const wakeId = canControl && binding && dispatchPower ? 'lan_ps5_0_' + binding.revision : null
        const entries = allowed.map(item =>
            item.kind === 'ps5' && wakeId ? { ...item, paired: true, id: wakeId } : item)
        async function read({ force = false, signal } = {}) {
            check(signal)
            const { time, rows } = await measure(force, binding, remote)
            check(signal)
            const checkedAt = new Date(time).toISOString()
            return entries.map(entry => {
                const device = project(entry, lookupName(entry.identity),
                    rows.find(row => row.kind === entry.kind && row.index === entry.index), checkedAt)
                if (entry.kind === 'ps5' && center) Object.assign(device.lanStatus, {
                    gameCenter: true, standbyEnabled: center.standbyEnabled,
                    canStandby: center.standbyEnabled && device.lanStatus.reachable === true &&
                        device.lanStatus.status === '已开机',
                })
                return device
            })
        }
        async function power(action, options = {}) {
            check(options.signal)
            try {
                const result = await dispatchPower(session, wakeId, { ...options, action }, async () => {
                    check(options.signal)
                    return ps5[action](binding, check, options.signal)
                })
                check(options.signal)
                return result
            } finally { measurements.clear() }
        }
        const center = !remote && consoleEntry && gameCenter?.forReader({
            session, owner, binding, check, read,
            runStandby: wakeId && ps5.standby && (options => power('standby', options)),
        })
        return Object.assign(read, { check, remote, ...center, ...(center && { centerId: wakeId || 'lan_ps5_0' }),
            ...(wakeId && { wakeId, wake: options => power('wake', options) }) })
    }

    return { reader, enabled: directory.length > 0 }
}

// HA and LAN have independent availability. Authorization failures must still
// fail closed, and a water-only refresh must never trigger a network probe.
export async function withLanStatus(readBase, readLan, options = {}) {
    if (!readLan || options.philipsOnly) return readBase()
    const [snapshot, local] = await Promise.all([
        Promise.resolve().then(readBase).catch(error => {
            if (![424, 502, 503, 504].includes(error.status)) throw error
            return { devices: [], scenes: [], scripts: [], sourceStatus: 'direct', haUnavailable: true,
                updatedAt: new Date().toISOString() }
        }),
        readLan(options),
    ])
    readLan.check(options.signal)
    return { ...snapshot, devices: [...snapshot.devices, ...local] }
}
