import { randomUUID } from 'node:crypto'
import { HomeAssistantError } from './home-assistant.mjs'

function plainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function validateValue(control, value) {
    if (control.options) return control.options.some((option) => option.value === value)
    if (!Number.isFinite(value) || value < control.min || value > control.max) return false
    const steps = (value - control.min) / control.step
    return Math.abs(steps - Math.round(steps)) < 1e-7
}

// Only the current server-side snapshot decides which service and fields are allowed.
export function prepareDeviceControl(snapshot, input) {
    if (!plainObject(input) || Object.keys(input).some((key) => !['deviceId', 'entityId', 'action', 'params'].includes(key)) ||
        typeof input.deviceId !== 'string' || !input.deviceId || typeof input.entityId !== 'string' ||
        !/^[a-z0-9_]+\.[a-z0-9_]+$/.test(input.entityId) || typeof input.action !== 'string' ||
        !plainObject(input.params) || Object.keys(input.params).length > 1) {
        throw new HomeAssistantError('请选择一台设备及一项明确的操作。', 400)
    }
    const device = snapshot.devices.find((item) => item.id === input.deviceId)
    const entity = device?.entities.find((item) => item.id === input.entityId)
    if (!entity) throw new HomeAssistantError('找不到此设备或实体，请刷新设备列表。', 404)
    if (entity.state === 'unavailable') throw new HomeAssistantError('设备暂不可用，请刷新后再试。', 409)
    const [field] = Object.keys(input.params)
    const control = entity.controls?.find((item) => item.action === input.action && item.field === field)
    if (device.controlBlocked || !control) throw new HomeAssistantError('当前设备不支持这项操作，请刷新设备状态。', 403)
    const value = input.params[field]
    if (field && !validateValue(control, value)) throw new HomeAssistantError('设置值超出设备范围或不在当前选项中。', 400)

    const request = {
        deviceId: device.id, deviceName: device.name, room: entity.room || device.room, entityId: entity.id,
        domain: entity.domain, service: control.action, data: field ? { [field]: value } : {},
    }
    if (control.action === 'set_preset') {
        request.domain = 'household_philips_water'
        const key = field === 'volumeMl' ? field : typeof value === 'number' ? 'temperatureC' : 'temperatureMode'
        request.data = { [key]: value }
    } else if (control.action === 'volume_set') {
        request.data = { volume_level: value / 100 }
    } else if (control.action === 'resume') {
        request.service = 'start'
    }
    return { request, entity, control }
}

export function matchesReadback(request, observed) {
    if (!observed || ['unavailable', 'unknown', null, undefined].includes(observed.state)) return false
    const { service, data = {}, domain } = request
    const a = observed.attributes ?? {}
    const state = observed.state
    switch (service) {
        case 'turn_on':
            if (domain === 'media_player' && ['playing', 'paused', 'idle', 'buffering'].includes(state)) return true
            if (state !== 'on' && !(domain === 'climate' && ['auto', 'heat', 'cool', 'heat_cool', 'dry', 'fan_only'].includes(state))) return false
            if (data.brightness_pct !== undefined && Math.round(a.brightness / 2.55) !== data.brightness_pct) return false
            if (data.effect !== undefined && a.effect !== data.effect) return false
            if (data.percentage !== undefined && a.percentage !== data.percentage) return false
            if ((data.color_temp_kelvin ?? data.kelvin) !== undefined && a.color_temp_kelvin !== (data.color_temp_kelvin ?? data.kelvin)) return false
            return true
        case 'turn_off': return state === 'off'
        case 'set_humidity': return a.humidity === data.humidity
        case 'set_mode': return a.mode === data.mode
        case 'set_temperature': return a.temperature === data.temperature
        case 'set_hvac_mode': return state === data.hvac_mode
        case 'set_fan_mode': return a.fan_mode === data.fan_mode
        case 'set_preset_mode': return a.preset_mode === data.preset_mode
        case 'set_percentage': return a.percentage === data.percentage
        case 'set_cover_position': return a.current_position === data.position
        case 'open_cover': return state === 'open'
        case 'close_cover': return state === 'closed'
        case 'media_play': return state === 'playing'
        case 'media_pause':
        case 'pause': return state === 'paused'
        case 'media_stop':
        case 'stop': return state === 'idle'
        case 'volume_set': return Number.isFinite(a.volume_level) && Math.abs(a.volume_level - data.volume_level) < 0.005
        case 'volume_mute': return a.is_volume_muted === data.is_volume_muted
        case 'select_source': return a.source === data.source
        case 'set_value': return Number(state) === data.value
        case 'start': return state === 'cleaning'
        case 'return_to_base': return ['returning', 'docked'].includes(state)
        default: return false
    }
}

function waterResult(result) {
    const failures = {
        credentials: [503, '飞利浦授权已失效，请到管家配置 → 基础设置 → 飞利浦净水器重新登录。'],
        busy: [409, '饮水机正在工作，请稍后再设置。'],
        permission_denied: [403, '当前账号无权修改饮水机预设。'],
        unsupported: [400, '饮水机不支持该档位，请刷新后重新选择。'],
        unavailable: [409, '无法读取饮水机当前设置，请检查设备连接。'],
        rejected: [409, '饮水机拒绝了这次预设。'],
    }
    if (Object.hasOwn(failures, result.status)) {
        const [status, message] = failures[result.status]
        throw new HomeAssistantError(message, status)
    }
    const { observedTemperatureC, observedTemperatureMode, observedVolumeMl } = result
    return {
        status: ['updated', 'already_set', 'submitted'].includes(result.status) ? result.status : 'unconfirmed',
        observed: { observedTemperatureC, observedTemperatureMode, observedVolumeMl },
    }
}

async function submit(request, runtime) {
    if (request.domain === 'household_philips_water') {
        return waterResult(await runtime.setWaterPreset(request.deviceId, request.data))
    }
    if (request.service === 'set_humidity') {
        const actual = await runtime.setHumidity(request.entityId, request.data.humidity)
        return { status: actual === request.data.humidity ? 'updated' : 'submitted', observed: { humidity: actual } }
    }
    const { observed, alreadySet } = await runtime.callService(request)
    return { status: alreadySet ? 'already_set' : matchesReadback(request, observed) ? 'updated' : 'submitted', observed }
}

export async function executeDeviceControl(snapshot, input, runtime, { approved = false } = {}) {
    const { request, entity, control } = prepareDeviceControl(snapshot, input)
    const audit = {
        source: approved ? 'dashboard_approved' : 'dashboard',
        deviceName: request.deviceName, room: request.room, entityId: request.entityId,
        domain: request.domain, service: request.service, params: request.data,
    }
    if (matchesReadback(request, entity)) {
        runtime.recordAudit({ ...audit, outcomeStatus: 'already_set' })
        return { status: 'already_set', message: '当前已是该设置，未重复发送。' }
    }
    if (control.confirm && !approved) {
        const action = runtime.createPendingAction({
            id: randomUUID(), source: 'dashboard', riskLevel: 'sensitive',
            summary: `请确认是否${control.label}「${request.room} · ${request.deviceName} · ${entity.name}」`,
            actions: [request],
        })
        return { status: 'pending_confirmation', message: '敏感开关需要再次确认。', action }
    }
    let outcome
    try {
        outcome = await submit(request, runtime)
    } catch (error) {
        if (error.status !== 504) {
            runtime.recordAudit({ ...audit, outcomeStatus: error.status === 403 ? 'permission_denied' : 'failed' })
            throw error
        }
        outcome = { status: 'unconfirmed' }
    }
    const messages = {
        already_set: '已核对，当前就是该设置。',
        updated: '已回读到目标状态。',
        submitted: '指令已提交，尚未回读到目标状态，请稍后刷新。',
        unconfirmed: '暂时无法确认结果，请先刷新核对。没有自动重试。',
    }
    if (request.service === 'press') messages.submitted = '按键指令已提交，请在电视上确认。'
    if (request.service === 'set_preset' && snapshot.devices.find(d => d.id === request.deviceId)?.philipsDirect) {
        messages.unconfirmed = '设备尚未确认预设，管家会自动复查，不会重复发送。请核对机器面板。'
    }
    runtime.recordAudit({ ...audit, outcomeStatus: outcome.status, observed: outcome.observed })
    return { ...outcome, message: messages[outcome.status] }
}
