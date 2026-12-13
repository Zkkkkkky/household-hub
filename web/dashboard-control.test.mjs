import assert from 'node:assert/strict'
import test from 'node:test'
import { executeDeviceControl, prepareDeviceControl } from './dashboard-control.mjs'
import { HomeAssistantError, normalizeDevices } from './home-assistant.mjs'

const deviceId = 'a'.repeat(32)
const secondId = 'b'.repeat(32)

// Build the same HA state and registry inputs used for a fresh dashboard request.
function snapshot(...rows) {
    return normalizeDevices([
        rows.map(([entity_id, state, attributes = {}]) => ({ entity_id, state, attributes })),
        [{ id: deviceId, name: '测试设备', area_id: 'room' }, { id: secondId, name: '其他设备' }],
        rows.map(([entity_id, , , entry]) => ({ entity_id, device_id: deviceId, ...entry })),
        [{ area_id: 'room', name: '客厅' }],
    ])
}

const device = (home) => home.devices.find((item) => item.id === deviceId)
const entity = (home, id) => device(home).entities.find((item) => item.id === id)
const actions = (home, id) => (entity(home, id).controls ?? []).map((item) => item.action)
const input = (entityId, action, params = {}) => ({ deviceId, entityId, action, params })
const prepare = (home, ...args) => prepareDeviceControl(home, input(...args)).request

test('manual requests can only use fields and actions offered by the current entity', () => {
    const home = snapshot(['light.main', 'off', { supported_color_modes: ['brightness'] }])
    const request = input('light.main', 'turn_on', { brightness_pct: 55 })
    assert.deepEqual(prepareDeviceControl(home, request).request, {
        deviceId, deviceName: '测试设备', room: '客厅', entityId: 'light.main',
        domain: 'light', service: 'turn_on', data: { brightness_pct: 55 },
    })
    for (const patch of [
        { approved: true }, { domain: 'switch' }, { service: 'toggle' }, { entityId: 'light.main,switch.other' },
        { params: null }, { params: [] }, { params: { ...request.params, entity_id: 'light.other' } },
        ...['55', 0, 101, 1.5, true, null, [20]].map((brightness_pct) => ({ params: { brightness_pct } })),
    ]) {
        assert.throws(() => prepareDeviceControl(home, { ...request, ...patch }), { status: 400 })
    }
    assert.throws(() => prepare(home, 'light.main', 'toggle'), { status: 403 })
    assert.throws(() => prepare(home, 'light.main', 'turn_on', { effect: 'flash' }), { status: 403 })
    assert.throws(() => prepareDeviceControl(snapshot(['light.main', 'off']), request), { status: 403 })
    assert.throws(() => prepareDeviceControl(snapshot(['light.main', 'unavailable']), request), { status: 409 })
})

test('sensitive switch requires approval and is rechecked against its original device', async (t) => {
    const row = ['switch.plug', 'on', {}, { name: '电源', original_name: '路由器供电' }]
    const home = snapshot(row)
    const command = input(row[0], 'turn_off')
    const runtime = {
        callService: t.mock.fn(async () => ({ observed: { state: 'off' } })),
        recordAudit: t.mock.fn(), createPendingAction: t.mock.fn((record) => record),
    }
    const pending = await executeDeviceControl(home, command, runtime)
    assert.equal(pending.status, 'pending_confirmation')
    assert.equal(pending.action.riskLevel, 'sensitive')
    assert.equal(pending.action.actions[0].deviceId, deviceId)
    const moved = snapshot([row[0], 'on', {}, { ...row[3], device_id: secondId }])
    await assert.rejects(executeDeviceControl(moved, command, runtime, { approved: true }), { status: 404 })
    assert.equal(runtime.callService.mock.callCount(), 0)
    const approved = await executeDeviceControl(home, command, runtime, { approved: true })
    assert.equal(approved.status, 'updated')
    assert.equal(runtime.callService.mock.callCount(), 1)
    assert.equal(runtime.recordAudit.mock.calls[0].arguments[0].source, 'dashboard_approved')
})

test('protected devices cannot be controlled through sibling switches or disabled primary entities', () => {
    for (const id of ['camera.front', 'lock.front', 'alarm_control_panel.home', 'sensor.onvif']) {
        const home = snapshot(['switch.aux', 'off'], [id, 'unknown', {}, {
            disabled_by: 'user', platform: id === 'sensor.onvif' ? 'onvif' : 'test',
        }])
        assert.deepEqual(actions(home, 'switch.aux'), [])
        assert.throws(() => prepare(home, 'switch.aux', 'turn_on'), { status: 403 })
    }
    const garage = snapshot(['switch.a', 'on'], ['cover.garage', 'closed', { device_class: 'garage', supported_features: 15 }])
    const offline = snapshot(['switch.a', 'on', { restored: true }], ['switch.b', 'unknown'])
    for (const home of [garage, offline]) for (const item of device(home).entities) assert.equal(item.controls, undefined)
})

test('humidity uses the dedicated setter and distinguishes target from measured humidity', async (t) => {
    const id = 'humidifier.unit'
    const home = snapshot([id, 'on', { humidity: 60, current_humidity: 55, min_humidity: 40, max_humidity: 70,
        supported_features: 1, available_modes: ['auto', 'dry'] }])
    const runtime = { recordAudit: t.mock.fn(), setHumidity: t.mock.fn(async () => 55) }
    const set = (humidity) => executeDeviceControl(home, input(id, 'set_humidity', { humidity }), runtime)
    assert.equal((await set(60)).status, 'already_set')
    await assert.rejects(set(71), { status: 400 })
    assert.equal((await set(55)).status, 'updated')
    assert.equal((await set(50)).status, 'submitted')
    assert.deepEqual(runtime.setHumidity.mock.calls.map((call) => call.arguments), [[id, 55], [id, 50]])
    assert.equal(prepare(home, id, 'set_mode', { mode: 'dry' }).data.mode, 'dry')
    assert.throws(() => prepare(home, id, 'set_mode', { mode: 'boost' }), { status: 400 })
})

test('Philips presets use only model-supplied values and preserve number vs mode types', async (t) => {
    const temp = 'sensor.water_temp'
    const volume = 'sensor.water_volume'
    const entry = (translation_key) => ({ platform: 'household_philips_water', translation_key })
    const legacy = snapshot([temp, '45 °C', {}, entry('preset_temperature')])
    assert.deepEqual(actions(legacy, temp), [])
    assert.match(device(legacy).controlNote, /档位|版本/)
    const home = snapshot(
        [temp, '常温', { available_temperature_c: [45, 55, '60', 120], available_temperature_modes: ['ambient', 'ice', 'boil'] }, entry('preset_temperature')],
        [volume, '200', { available_volume_ml: [200, 300] }, entry('preset_volume')],
    )
    assert.match(device(home).controlNote, /出水/)
    assert.equal(entity(home, temp).controls[0].value, 'ambient')
    assert.equal(entity(home, volume).controls[0].value, 200)
    assert.deepEqual(prepare(home, temp, 'set_preset', { temperature: 'ice' }).data, { temperatureMode: 'ice' })
    assert.deepEqual(prepare(home, volume, 'set_preset', { volumeMl: 300 }).data, { volumeMl: 300 })
    for (const temperature of ['55', 60, 120, 'boil']) {
        assert.throws(() => prepare(home, temp, 'set_preset', { temperature }), { status: 400 })
    }
    assert.throws(() => prepare(home, temp, 'set_preset', { volumeMl: 200 }), { status: 403 })
    const runtime = { recordAudit: t.mock.fn(), setWaterPreset: t.mock.fn(async () => ({ status: 'updated', observedTemperatureC: 55 })) }
    const outcome = await executeDeviceControl(home, input(temp, 'set_preset', { temperature: 55 }), runtime)
    assert.deepEqual(runtime.setWaterPreset.mock.calls[0].arguments, [deviceId, { temperatureC: 55 }])
    assert.equal(outcome.observed.observedTemperatureC, 55)
})

test('Ecovacs controls follow the installed integration features and current activity', () => {
    const id = 'vacuum.robot'
    const robot = (state, supported_features = 4096 | 8192 | 4 | 8 | 16) =>
        snapshot([id, state, { supported_features }, { platform: 'household_ecovacs' }])
    const legacy = robot('docked', 4096)
    assert.deepEqual(actions(legacy, id), [])
    assert.match(device(legacy).controlNote, /更新.*集成/)
    const unknown = snapshot([id, 'unknown', {
        supported_features: 12316, vendor_api_errors: [{ operation: 'GetWorkState', code: 4200, detail: 'private' }],
    }, { platform: 'household_ecovacs' }])
    assert.deepEqual(actions(unknown, id), [])
    assert.match(device(unknown).controlNote, /4200/)
    assert.doesNotMatch(JSON.stringify(unknown), /private/)
    assert.deepEqual(actions(robot('docked'), id), ['start'])
    assert.deepEqual(actions(robot('cleaning'), id), ['pause', 'stop', 'return_to_base'])
    assert.equal(prepare(robot('paused'), id, 'resume').service, 'start')
    assert.throws(() => prepare(robot('cleaning'), id, 'start'), { status: 403 })
    assert.throws(() => prepare(robot('idle'), id, 'locate'), { status: 403 })
})

test('a charging Ecovacs stays docked for controls and ignores stale or invalid charging flags', () => {
    const id = 'vacuum.robot'
    const robot = (state, charging) => snapshot([id, state, {
        supported_features: 12316, charging, battery_level: 64,
    }, { platform: 'household_ecovacs' }])
    const charging = robot('docked', true)
    assert.equal(entity(charging, id).state, 'docked')
    assert.deepEqual(entity(charging, id).attributes, { battery_level: 64, charging: true })
    assert.deepEqual(actions(charging, id), ['start'])
    for (const flag of [undefined, false, 1, 'true']) {
        assert.deepEqual(entity(robot('docked', flag), id).attributes, { battery_level: 64 })
    }
    for (const state of ['cleaning', 'returning', 'idle', 'paused', 'unknown', 'unavailable']) {
        assert.equal(entity(robot(state, true), id).attributes.charging, undefined)
    }
})

test('only recognized Xiaomi TV keys allow a first press, without claiming playback changed', async (t) => {
    const key = (name) => ['button.tv_' + name + '_a_2_3', 'unknown', {}, { platform: 'xiaomi_home' }]
    const ok = key('press_ok')
    const reset = key('press_reset')
    const tv = ['media_player.tv', 'unknown', { device_class: 'tv', supported_features: 4 | 8 }]
    const home = snapshot(ok, reset, tv)
    assert.deepEqual(actions(snapshot(ok), ok[0]), [])
    assert.deepEqual(actions(home, reset[0]), [])
    assert.deepEqual(prepare(home, tv[0], 'volume_set', { volume_pct: 30 }).data, { volume_level: 0.3 })
    assert.throws(() => prepare(home, tv[0], 'volume_mute', { is_volume_muted: 'false' }), { status: 400 })
    const result = await executeDeviceControl(home, input(ok[0], 'press'), {
        recordAudit: t.mock.fn(), callService: async () => ({ observed: { state: '2026-01-01T00:00:00Z' } }),
    })
    assert.equal(result.status, 'submitted')
    assert.match(result.message, /电视/)
})

test('ranges and modes respect both HA capabilities and dashboard limits', () => {
    const home = snapshot(
        ['climate.ac', 'off', { supported_features: 1 | 8, min_temp: 5, max_temp: 30, target_temp_step: 0.5,
            hvac_modes: ['cool', 'dry'], fan_modes: ['auto', 'low'] }],
        ['fan.unit', 'on', { supported_features: 8, preset_modes: ['sleep'] }],
        ['light.lamp', 'on', { supported_color_modes: ['color_temp'], min_color_temp_kelvin: 2500, max_color_temp_kelvin: 4500 }],
    )
    for (const [id, action, field, accepted, rejected] of [
        ['climate.ac', 'set_temperature', 'temperature', 22.5, [9, 22.1, 31]],
        ['climate.ac', 'set_hvac_mode', 'hvac_mode', 'dry', ['heat']],
        ['climate.ac', 'set_fan_mode', 'fan_mode', 'low', ['high']],
        ['fan.unit', 'set_preset_mode', 'preset_mode', 'sleep', ['auto']],
        ['light.lamp', 'turn_on', 'color_temp_kelvin', 3000, [2000, 5000]],
    ]) {
        assert.deepEqual(prepare(home, id, action, { [field]: accepted }).data, { [field]: accepted })
        for (const value of rejected) assert.throws(() => prepare(home, id, action, { [field]: value }), { status: 400 })
    }
})

test('submitted, unconfirmed and denied results are audited once without automatic retry', async (t) => {
    const home = snapshot(['light.main', 'off', { supported_color_modes: ['brightness'] }])
    const command = input('light.main', 'turn_on', { brightness_pct: 60 })
    for (const [status, expected] of [[200, 'submitted'], [504, 'unconfirmed'], [403, 'permission_denied']]) {
        const runtime = {
            recordAudit: t.mock.fn(),
            callService: t.mock.fn(async () => {
                if (status !== 200) throw new HomeAssistantError('test', status)
                return { observed: { state: 'on', attributes: { brightness: 10 } } }
            }),
        }
        const result = executeDeviceControl(home, command, runtime)
        if (status === 403) await assert.rejects(result, { status })
        else assert.equal((await result).status, expected)
        assert.equal(runtime.callService.mock.callCount(), 1)
        assert.equal(runtime.recordAudit.mock.callCount(), 1)
        assert.equal(runtime.recordAudit.mock.calls[0].arguments[0].outcomeStatus, expected)
    }
})
