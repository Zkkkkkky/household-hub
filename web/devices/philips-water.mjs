import { createHash } from 'node:crypto'
import { requireSession } from '../auth/sessions.mjs'
import { waterOptions } from '../control-options.mjs'
import { HomeAssistantError } from '../network/ha-client.mjs'
import { invokePhilips, modes, sampleFrom, sensors, waterDescription, waterError, waterStore } from './philips-cloud.mjs'

export function waterAccess(session) {
    return Boolean(session?.site && !session.site.remote && (session.site.secure || session.site.setup))
}
const denied = () => { throw new HomeAssistantError('仅限已登录的本机或家庭 HTTPS 看板使用净水器。', 403) }
const prefix = 'philips_water_'
export const isWaterId = id => typeof id === 'string' && id.startsWith(prefix)
const hash = value => createHash('sha256').update(value).digest('hex').slice(0, 24)

export function withoutHAWater(snapshot) {
    return { ...snapshot, devices: snapshot.devices.filter(device => !device.philipsWater) }
}

export function withWater(snapshot, appliance) {
    return appliance ? { ...snapshot, devices: [...snapshot.devices, appliance] } : snapshot
}

// A partial inventory is explicitly marked. Never carry HA data across a
// failed permission check or turn a revoked dashboard login into a fallback.
export async function readInventory(session, water, readHA, options = {}) {
    if (!water || !waterAccess(session)) return readHA()
    requireSession(session)
    const { philipsOnly, force, signal } = options
    const empty = { devices: [], scenes: [], scripts: [], updatedAt: new Date().toISOString() }
    const reading = water.read(session, { force }).catch(error => {
        if (error.status === 401) throw error
        return null
    })
    const [ha, observed] = await Promise.all([
        philipsOnly ? { snapshot: empty } : readHA().then(snapshot => ({ snapshot }), error => ({ error })),
        reading,
    ])
    requireSession(session)
    if (signal?.aborted) throw new HomeAssistantError('设备读取已取消。', 408)
    // HA may have taken several seconds. The grant may have been retired or
    // replaced while waiting, so do not return a stale copy of the appliance.
    const appliance = observed && water.cached(session)
    if (ha.error) {
        if (!appliance || ![424, 502, 503, 504].includes(ha.error.status)) throw ha.error
        return withWater({ ...empty, sourceStatus: 'direct', haUnavailable: true }, appliance)
    }
    return withWater(ha.snapshot, appliance)
}

function deviceFor(grant, sample, code, previous) {
    const chosen = grant?.devices.find(d => d.fingerprint === grant.fingerprint)
    const source = hash(chosen?.fingerprint ?? 'unconfigured')
    // A form from before a re-login, disable or switch cannot address the new grant.
    const id = prefix + hash(source + (grant?.revision ?? ''))
    const carry = previous?.id === id && ['unconfirmed', 'unavailable', 'offline', 'partial', 'unsynced'].includes(code)
    const syncedAt = sample?.count ? new Date(sample.at).toISOString() : carry ? previous.waterSyncedAt : null
    const controlBlocked = !['online', 'partial', 'unsynced'].includes(code)
    const entities = Object.entries(sensors).map(([key, [name, unit]]) => {
        const { value = null, reportedAt, options = [] } = sample?.readings?.[key] ?? {}
        const entityId = 'sensor.' + prefix + source + '_' + key
        if (carry && value === null) {
            const last = previous.entities.find(entity => entity.id === entityId)
            if (last && last.state !== 'unavailable') return { ...last, controls: [], stale: true }
        }
        const measured = !['total_water', 'average_tds'].includes(key)
        const state = value === null ? 'unavailable' : String(value)
        const controls = controlBlocked || value === null ? [] : waterOptions(key, {
            available_temperature_modes: options.map(v => modes.get(v)).filter(Boolean),
            available_temperature_c: options, available_volume_ml: options,
        }, state)
        return {
            id: entityId, domain: 'sensor', name, state,
            unit: modes.has(value) ? null : unit, attributes: {}, controls,
            deviceMeasurement: measured, reportedAt: measured ? reportedAt ?? null : value === null ? null : syncedAt,
        }
    })
    const stale = entities.filter(entity => entity.stale)
    const waterStatus = waterDescription(sample ?? { code }) + (stale.length ?
        (stale.length === entities.length ? '显示上次读数。' : '部分项目显示上次读数。') : '')
    return {
        id, name: '飞利浦净水器', room: chosen?.name || '未分配房间', manufacturer: 'Philips',
        model: chosen?.model || null, entities, philipsWater: true, philipsDirect: true,
        controlBlocked, waterStatus, waterSyncedAt: syncedAt,
        controlNote: '管家直连 · ' + waterStatus + (controlBlocked ? '' : ' · 仅调整预设，不会出水。'),
    }
}

function outcome(result, sample, preset) {
    const temp = sample.readings.preset_temperature.value
    const observedTemperatureC = typeof temp === 'number' ? temp : undefined
    const observedTemperatureMode = modes.get(temp)
    const observedVolumeMl = sample.readings.preset_volume.value
    const observed = { temperatureC: observedTemperatureC, temperatureMode: observedTemperatureMode, volumeMl: observedVolumeMl }
    const confirmed = result.online && ['already_set', 'updated'].includes(result.status) &&
        Object.entries(preset).every(([k, v]) => observed[k] === v &&
            sample.readings[k === 'volumeMl' ? 'preset_volume' : 'preset_temperature'].pending === undefined)
    return { status: confirmed ? result.status : 'unconfirmed', observedTemperatureC, observedTemperatureMode, observedVolumeMl }
}

export function createPhilipsWater({ store = waterStore(), invoke = invokePhilips, onChange, onFilterLow, lookupName, accessFor,
    intervalMs = 300_000, watchMs = 3_000 } = {}) {
    let version, grant, device, timer, active, loading
    let next = 0, failures = 0, closed = false, low = false
    const jobs = new Map()

    function publish(sample, code) {
        device = code === 'login' ? null : deviceFor(grant, sample, code, device)
        onChange?.()
        const life = sample?.readings?.filter_life.value
        if (Number.isFinite(life)) {
            if (!low && life <= 10) onFilterLow?.(life)
            low = life <= 10
        }
    }

    function current(key) {
        return !closed && key === version && key === store.version()
    }

    async function reload() {
        if (closed) throw waterError('disabled')
        if (loading) return loading
        const key = store.version()
        if (key === version) return
        loading = (async () => {
            active?.abort.abort()
            grant = null
            device = null
            failures = next = 0
            low = false
            let data
            try { data = key ? await store.load() : null }
            catch {
                if (closed || store.version() !== key) throw waterError('changed')
                version = key
                publish(null, 'storage')
                return
            }
            if (closed || store.version() !== key) throw waterError('changed')
            version = key
            grant = data
            publish(null, !grant ? 'login' : !grant.fingerprint ? 'select' : !grant.enabled ? 'disabled' : 'pending')
        })().finally(() => { loading = null })
        return loading
    }

    function remember(key, sample) {
        if (!current(key)) return
        const code = sample.code
        if (code === 'unconfirmed') {
            // A write without a matching report is not a failed polling cycle.
            // Keep the real report and run a fresh read once the writer releases active.
            next = 0
        } else if (code === 'credentials' || code === 'missing') next = Infinity
        else {
            failures = sample.count ? 0 : Math.min(4, failures + 1)
            next = Date.now() + Math.min(intervalMs * 2 ** failures, 3_600_000)
        }
        publish(sample, code)
        if (code !== 'unconfirmed') void store.record(grant.revision, sample).catch(() => {})
    }

    async function refresh(force) {
        await reload()
        if (!grant?.enabled || !grant.fingerprint || (next > Date.now() && !force) || next === Infinity) return
        if (active) return active.promise
        const key = version
        const abort = new AbortController()
        const job = { abort }
        active = job
        job.promise = invoke({ op: 'read', token: grant.token, fingerprint: grant.fingerprint }, { signal: abort.signal })
            .then(result => sampleFrom(result))
            .catch(error => ({ code: error.status && error.code !== 'unconfirmed' ? error.code : 'unavailable', at: Date.now() }))
            .then(sample => { if (!abort.signal.aborted) remember(key, sample) })
            .finally(() => { if (active === job) active = null })
        return job.promise
    }

    function canReadDevice(id, access) {
        return Boolean(id && id === device?.id && current(version) && grant?.fingerprint &&
            access.allows('philips', grant.fingerprint, 'visible'))
    }

    function visible(session, capability = 'visible') {
        if (!session || !accessFor) return true
        const access = accessFor(session)
        if (!grant?.fingerprint) return !access.restricted
        return access.allows('philips', grant.fingerprint, capability)
    }

    function displayedDevice(session) {
        if (!visible(session)) return null
        const name = device && grant?.fingerprint && lookupName?.('philips', grant.fingerprint)
        const item = name ? { ...device, name, originalName: device.name } : device
        if (!item || visible(session, 'control')) return item
        return { ...item, controlBlocked: true, controlNote: '当前账号只能查看净水器。',
            entities: item.entities.map(entity => ({ ...entity, controls: [] })) }
    }

    async function read(session, { force = false } = {}) {
        requireSession(session)
        if (!waterAccess(session)) return null
        await reload()
        if (!visible(session)) return null
        await refresh(force)
        requireSession(session)
        if (!current(version)) throw waterError('changed')
        return displayedDevice(session)
    }

    async function write(session, id, preset, { signal } = {}) {
        requireSession(session)
        if (!waterAccess(session) || !isWaterId(id) || !visible(session, 'control')) denied()
        const stamp = session.sessionStamp
        const key = version
        return store.exclusive(async () => {
            if (!current(key) || !grant?.enabled || device?.id !== id || device.controlBlocked) throw waterError('changed')
            if (active) await active.promise
            requireSession(session)
            if (stamp !== session.sessionStamp || !visible(session, 'control')) denied()
            if (!current(key) || signal?.aborted || device?.id !== id || device.controlBlocked) throw waterError('changed')
            const abort = new AbortController()
            const clock = setTimeout(() => abort.abort(), session.mustEndAt - Date.now()).unref()
            const cancel = () => abort.abort()
            signal?.addEventListener('abort', cancel, { once: true })
            jobs.set(session, abort)
            const job = { abort }
            active = job
            let reply
            job.promise = (async () => {
                try {
                    const result = await invoke({ op: 'write', token: grant.token, fingerprint: grant.fingerprint, preset },
                        { signal: abort.signal })
                    const sample = sampleFrom(result)
                    reply = outcome(result, sample, preset)
                    remember(key, reply.status === 'unconfirmed' ? { ...sample, code: 'unconfirmed' } : sample)
                } catch (error) {
                    const code = error.status ? error.code : 'unconfirmed'
                    if (['credentials', 'missing', 'offline', 'unavailable', 'unconfirmed'].includes(code)) {
                        remember(key, { code, at: Date.now() })
                    }
                    reply = { status: ['busy', 'rejected', 'unsupported', 'credentials', 'unconfirmed'].includes(code)
                        ? code : 'unavailable' }
                } finally {
                    clearTimeout(clock)
                    signal?.removeEventListener('abort', cancel)
                    jobs.delete(session)
                }
            })().finally(() => { if (active === job) active = null })
            await job.promise
            if (current(key) && reply.status === 'unconfirmed') void refresh(false).catch(() => {})
            requireSession(session)
            if (stamp !== session.sessionStamp || !visible(session, 'control')) denied()
            return current(key) ? reply : { status: 'unconfirmed' }
        })
    }

    function start() {
        if (timer || closed) return
        const tick = () => { void refresh(false).catch(() => {}) }
        timer = setInterval(tick, watchMs).unref()
        tick()
    }
    return {
        read, write, start, cancel: session => jobs.get(session)?.abort(),
        visible, canReadDevice, cached: session => current(version) ? displayedDevice(session) : null,
        async close() {
            closed = true
            clearInterval(timer)
            active?.abort.abort()
            await Promise.allSettled([loading, active?.promise])
        },
    }
}
