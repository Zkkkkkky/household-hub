import { isDeepStrictEqual } from 'node:util'
import { classifyControlTargets, sanitizeControlParams } from '../agent.mjs'
import { matchesReadback, prepareDeviceControl } from '../dashboard-control.mjs'
import { confirmationText, reviewControl } from '../proactive-butler.mjs'
import { HomeAssistantError, callHomeAssistantService, setTargetHumidity, setWaterDispenserPreset } from '../home-assistant.mjs'
import { accessToken, requireSession } from '../auth/sessions.mjs'
import { verifyMember } from '../auth/remote.mjs'
import { isWaterId, waterAccess } from './philips-water.mjs'

function denied() {
    throw new HomeAssistantError('设备、能力或授权已变化，请刷新后重新核对。', 403)
}

function checkPreset(snapshot, device, data) {
    const keys = Object.keys(data)
    if (!device.philipsWater || !keys.length || (keys.includes('temperatureC') && keys.includes('temperatureMode'))) denied()
    // Temperature and volume have separate sensors but must be submitted together.
    for (const key of keys) {
        if (!['temperatureC', 'temperatureMode', 'volumeMl'].includes(key)) denied()
        const field = key === 'volumeMl' ? key : 'temperature'
        const candidates = device.entities.filter(e => e.controls?.some(c => c.action === 'set_preset' && c.field === field))
        if (candidates.length !== 1) denied()
        const current = prepareDeviceControl(snapshot, {
            deviceId: device.id, entityId: candidates[0].id, action: 'set_preset', params: { [field]: data[key] },
        })
        if (current.control.confirm || !isDeepStrictEqual(current.request.data, { [key]: data[key] })) denied()
    }
}

function checkApproval(snapshot, approval, request, device, entity, target, control) {
    const { domain, entityId, service, data = {} } = request
    if (!Array.isArray(approval.actions)) denied()
    const matches = approval.actions.filter(item => item?.entityId === entityId)
    const [item] = matches
    if (matches.length !== 1 || item.domain !== domain || item.service !== service ||
        !isDeepStrictEqual(item.data, data) || item.deviceName !== target.deviceName || item.room !== target.room ||
        (item.deviceId !== undefined && item.deviceId !== device.id)) denied()
    if (approval.source === 'schedule' || approval.source === 'dashboard') {
        if (approval.actions.length !== 1 || item.deviceId !== device.id) denied()
        if (approval.source === 'schedule') {
            if (item.via !== 'dashboard') denied()
            const { label } = reviewControl(snapshot, { deviceId: device.id, entityId, action: service, params: data }, true)
            if (approval.summary !== confirmationText(label)) denied()
        } else if (!control.confirm ||
            approval.summary !== `请确认是否${control.label}「${target.room} · ${target.deviceName} · ${entity.name}」`) denied()
    }
}

function checkLocal(snapshot, request, approval) {
    const { domain, entityId, deviceId, service, data = {} } = request
    if (!data || typeof data !== 'object' || Array.isArray(data)) denied()
    if (domain === 'script' || domain === 'scene') {
        const choices = domain === 'script' ? snapshot.scripts : snapshot.scenes
        if (approval || service !== 'turn_on' || Object.keys(data).length ||
            !choices?.some(item => item.id === entityId && item.state !== 'unavailable')) denied()
        return {}
    }
    const devices = snapshot.devices.filter(item => deviceId ? item.id === deviceId :
        item.entities.some(entity => entity.id === entityId))
    const [device] = devices
    if (devices.length !== 1 || device.controlBlocked) denied()
    if (domain === 'household_philips_water') {
        if (approval || !deviceId || service !== 'set_preset') denied()
        checkPreset(snapshot, device, data)
        return { device }
    }
    const entity = device.entities.find(item => item.id === entityId)
    if (!entity || entity.domain !== domain || entity.state === 'unavailable') denied()
    let target
    if (!deviceId && service !== 'set_humidity') {
        const result = classifyControlTargets(snapshot, { entityId, domain, action: service })
        if (result.status !== 'ready' || (!approval && result.tier !== 'tier1_direct')) denied()
        target = result.targets[0]
        let sanitized
        try { sanitized = sanitizeControlParams(domain, service, data) } catch { denied() }
        if (!isDeepStrictEqual(data, sanitized)) denied()
    }
    function validate(action, params, expected = params, expectedService = action) {
        const current = prepareDeviceControl(snapshot, { deviceId: device.id, entityId, action, params })
        if ((current.control.confirm && !approval) || current.request.domain !== domain ||
            current.request.service !== expectedService || !isDeepStrictEqual(current.request.data, expected)) denied()
        return current
    }
    let current
    // Chat can combine several capabilities in one service call. Validate each
    // against the same fresh snapshot, including the entity's own ranges and modes.
    if (target && service === 'turn_on' && (domain === 'light' || domain === 'fan')) {
        current = validate(service, {})
        for (const [field, value] of Object.entries(data)) {
            validate(domain === 'fan' ? 'set_percentage' : service, { [field === 'kelvin' ? 'color_temp_kelvin' : field]: value })
        }
    } else {
        const action = domain === 'vacuum' && service === 'start' && entity.state === 'paused' ? 'resume' : service
        const params = service === 'volume_set' ? { volume_pct: Math.round(data.volume_level * 100) } : data
        current = validate(action, params, data, service)
    }
    if ((request.deviceName !== undefined && request.deviceName !== device.name) ||
        (request.room !== undefined && request.room !== current.request.room)) denied()
    if (approval) checkApproval(snapshot, approval, request, device, entity, target ?? current.request, current.control)
    return { device, entity }
}

export function createProvider({ commands, catalog, water, readFresh, remotePolicy, noteCommand, isApproved, invalidate, accessFor }) {
    return function forSession(session, approval) {
        const stamp = session.sessionStamp
        function checkLogin() {
            requireSession(session)
            if (accessFor && session.sessionStamp !== stamp) denied()
        }
        async function write(key, request, options, execute) {
            if (water && (request.domain === 'household_philips_water' || isWaterId(request.deviceId))) denied()
            const route = catalog?.routeTag(request)
            return commands.serial(key, async () => {
                checkLogin()
                await verifyMember(session)
                const snapshot = await readFresh(session, { signal: options?.signal })
                const approved = Boolean(approval)
                const { device, entity } = checkLocal(snapshot, request, approval)
                if (session.site.remote) remotePolicy().checkWrite(snapshot, request, approved)
                // A queued action must not inherit a new login. Use the device
                // resolved from HA even for tools that pass only an entity ID.
                function checkAccess() {
                    checkLogin()
                    if (!accessFor) return
                    const access = accessFor(session)
                    if (!access) denied()
                    if (!device) {
                        if (access.restricted) denied()
                    } else if (!access.allows('ha', device.id, 'visible') || !access.allows('ha', device.id, 'control')) denied()
                }
                const token = await accessToken(session)
                checkAccess()
                if (approved && !isApproved(session, approval)) denied()
                if (options?.signal?.aborted) throw new HomeAssistantError('设备操作已取消。', 408)
                if (entity && matchesReadback(request, entity)) {
                    if (request.service === 'set_humidity') return request.data.humidity
                    return { observed: entity, alreadySet: true }
                }
                // Only reads may be retried by withHomeAssistant. A rejected
                // write can already have taken effect before a transport error.
                return commands.dispatch(session.owner, request, approval?.id, async () => {
                    checkLogin()
                    catalog?.assertHA(request, route)
                    const run = () => {
                        checkAccess()
                        noteCommand(key)
                        return execute(token)
                    }
                    try {
                        return await (catalog ? catalog.executeHA(request, session.owner, run) : run())
                    }
                    catch (error) {
                        if (session.trusted && error instanceof HomeAssistantError && error.status === 401) {
                            requireSession(session)
                            session.accessExpiresAt = 0
                            throw session.trusted.unavailable()
                        }
                        throw error
                    } finally { invalidate?.(session) }
                })
            })
        }
        function directPreset(deviceId, data, options) {
            if (approval || !waterAccess(session) || !isWaterId(deviceId)) denied()
            const request = { domain: 'household_philips_water', service: 'set_preset', deviceId, data }
            return commands.serial('water:' + deviceId, async () => {
                checkLogin()
                const device = await water.read(session)
                if (!device || !device.philipsDirect || device.id !== deviceId) denied()
                checkLocal({ devices: [device] }, request)
                return commands.dispatch(session.owner ?? session.sessionStamp, request, undefined, () => {
                    checkLogin()
                    return water.write(session, deviceId, data, options)
                })
            }, true)
        }
        return {
            callService: (request, options) => write(request.entityId, request, options,
                token => callHomeAssistantService(token, request, options)),
            setHumidity: (entityId, humidity, options) => write(entityId,
                { domain: 'humidifier', service: 'set_humidity', entityId, data: { humidity } }, options,
                token => setTargetHumidity(token, entityId, humidity, options)),
            setWaterPreset: (deviceId, data, options) => water ? directPreset(deviceId, data, options) : write('water:' + deviceId,
                { domain: 'household_philips_water', service: 'set_preset', deviceId, data }, options,
                token => setWaterDispenserPreset(token, deviceId, data, options)),
        }
    }
}
