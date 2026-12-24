import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { executeDeviceControl } from '../dashboard-control.mjs'
import { normalizeDevices } from '../home-assistant.mjs'
import { confirmationText, reviewControl } from '../proactive-butler.mjs'
import { createRemotePolicy } from '../remote-policy.mjs'
import { createCommands } from './commands.mjs'
import { createProvider } from './provider.mjs'

const deviceId = 'a'.repeat(32)
const denied = { status: 403 }
const command = (entityId, service, data = {}) => ({
    entityId, domain: entityId.split('.')[0], service, data, readbackDelayMs: 0,
})

function snapshot(...rows) {
    return normalizeDevices([
        rows.map(([entity_id, state, attributes = {}]) => ({ entity_id, state, attributes })),
        [{ id: deviceId, name: '测试设备', area_id: 'room' }],
        rows.map(([entity_id, , , entry]) => ({ entity_id, device_id: deviceId, ...entry })),
        [{ area_id: 'room', name: '客厅' }],
    ])
}

function fixture(t, home, { remote, status = 200, accessFor } = {}) {
    class Identity extends EventTarget {
        constructor() {
            super()
            this.receive({ type: 'auth_required' })
        }
        receive(value) {
            queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(value) })))
        }
        send(text) {
            const { type, id } = JSON.parse(text)
            this.receive(type === 'auth' ? { type: 'auth_ok' } :
                { type: 'result', id, success: true, result: { id: 'test-member' } })
        }
        close() {}
    }
    t.mock.property(globalThis, 'WebSocket', Identity)
    const posts = []
    t.mock.method(globalThis, 'fetch', async (url, options) => {
        if (options.method === 'POST') {
            posts.push({ path: new URL(url).pathname, body: JSON.parse(options.body) })
            return Response.json({ service_response: { status: 'updated' } }, { status })
        }
        return Response.json({})
    })
    const db = new DatabaseSync(':memory:')
    t.after(() => db.close())
    const commands = createCommands(db)
    const session = {
        site: { remote: Boolean(remote) }, isBound: () => true, idleUntil: Date.now() + 60_000,
        mustEndAt: Date.now() + 60_000, accessToken: 'test', accessExpiresAt: Date.now() + 100_000,
    }
    const invalidate = t.mock.fn()
    const readFresh = t.mock.fn(async () => home)
    const forSession = createProvider({
        commands, invalidate, readFresh, accessFor, noteCommand() {}, isApproved: () => true,
        remotePolicy: () => createRemotePolicy({ HOUSEHOLD_REMOTE_CONTROLS: remote }),
    })
    return { session, posts, invalidate, readFresh, commands, runtime: forSession(session), approve: a => forSession(session, a) }
}

const temperature = ['sensor.water_temp', '45', { available_temperature_c: [45, 65], available_temperature_modes: ['ice'] },
    { platform: 'household_philips_water', translation_key: 'preset_temperature' }]
const volume = ['sensor.water_volume', '200', { available_volume_ml: [200, 300] },
    { platform: 'household_philips_water', translation_key: 'preset_volume' }]

test('combined Philips presets use one fresh snapshot and one write, preserving modes and numbers', async t => {
    const { runtime, posts, invalidate, readFresh } = fixture(t, snapshot(temperature, volume))
    for (const preset of [{ temperatureC: 65, volumeMl: 300 }, { volumeMl: 300, temperatureMode: 'ice' }, { volumeMl: 200 }]) {
        assert.equal((await runtime.setWaterPreset(deviceId, preset)).status, 'updated')
    }
    assert.equal(readFresh.mock.callCount(), 3)
    assert.equal(invalidate.mock.callCount(), 3)
    assert.ok(posts.every(post => post.path === '/api/services/household_philips_water/set_preset'))
    assert.deepEqual(posts.map(post => post.body), [
        { device_id: deviceId, temperature_c: 65, volume_ml: 300 },
        { device_id: deviceId, temperature_mode: 'ice', volume_ml: 300 },
        { device_id: deviceId, volume_ml: 200 },
    ])
})

test('one missing, invalid or ambiguous preset prevents the entire write', async t => {
    const home = snapshot(temperature, volume)
    const { runtime, posts, invalidate } = fixture(t, home)
    for (const data of [{}, { temperatureC: 65, temperatureMode: 'ice' }, { temperatureC: 65, volumeMl: 250 },
        { temperatureMode: 'ambient', volumeMl: 200 }, { temperatureC: 'ice' }, { temperatureMode: 45 },
        { temperatureC: 65, dispense: true }]) {
        await assert.rejects(runtime.setWaterPreset(deviceId, data), error => [400, 403].includes(error.status))
    }
    const preset = { temperatureC: 65, volumeMl: 300 }
    home.devices = snapshot(temperature).devices
    await assert.rejects(runtime.setWaterPreset(deviceId, preset), denied)
    home.devices = snapshot(temperature, volume, ['sensor.volume_copy', ...volume.slice(1)]).devices
    await assert.rejects(runtime.setWaterPreset(deviceId, preset), denied)
    assert.equal(posts.length, 0)
    assert.equal(invalidate.mock.callCount(), 0)
})

test('chat and Omni check current HA ranges, steps, options and capabilities, even before skipping a matching state', async t => {
    const { runtime, posts } = fixture(t, snapshot(
        ['climate.ac', 'cool', { supported_features: 1, min_temp: 18, max_temp: 28, target_temp_step: 1, hvac_modes: ['cool'] }],
        ['humidifier.main', 'on', { supported_features: 1, available_modes: ['auto'] }],
        ['light.basic', 'on', { brightness: 255 }], ['light.old', 'off', { restored: true }],
        ['fan.main', 'off', { supported_features: 32 }], ['media_player.tv', 'playing'],
    ))
    for (const input of [
        command('climate.ac', 'set_temperature', { temperature: 30 }),
        command('climate.ac', 'set_temperature', { temperature: 20.5 }),
        command('climate.ac', 'set_hvac_mode', { hvac_mode: 'heat' }),
        command('humidifier.main', 'set_mode', { mode: 'eco' }),
        command('light.basic', 'turn_on', { brightness_pct: 100 }),
        command('light.old', 'turn_on'), command('media_player.tv', 'media_play'),
        command('fan.main', 'turn_on', { percentage: 30 }), command('fan.main', 'set_percentage'),
    ]) await assert.rejects(runtime.callService(input), error => [400, 403].includes(error.status))
    assert.equal(posts.length, 0)
    await runtime.callService(command('climate.ac', 'set_temperature', { temperature: 21 }))
    assert.deepEqual(posts[0].body, { entity_id: 'climate.ac', temperature: 21 })
})

test('supported compound and translated tool commands still dispatch once per call', async t => {
    const { runtime, posts } = fixture(t, snapshot(
        ['light.desk', 'off', { supported_color_modes: ['color_temp'], min_color_temp_kelvin: 3000, max_color_temp_kelvin: 5000 }],
        ['fan.main', 'off', { supported_features: 33 }], ['media_player.tv', 'playing', { supported_features: 4 }],
        ['vacuum.bot', 'paused', { supported_features: 8192 }],
    ))
    await assert.rejects(runtime.callService(command('light.desk', 'turn_on', { brightness_pct: 30, kelvin: 2200 })), { status: 400 })
    await runtime.callService(command('light.desk', 'turn_on', { brightness_pct: 30, kelvin: 4000 }))
    await runtime.callService(command('fan.main', 'turn_on', { percentage: 30 }))
    await runtime.callService(command('media_player.tv', 'volume_set', { volume_level: 0.29 }))
    await runtime.callService(command('vacuum.bot', 'start'))
    assert.deepEqual(posts.map(post => post.body), [
        { entity_id: 'light.desk', brightness_pct: 30, kelvin: 4000 },
        { entity_id: 'fan.main', percentage: 30 },
        { entity_id: 'media_player.tv', volume_level: 0.29 },
        { entity_id: 'vacuum.bot' },
    ])
    assert.equal(posts[3].path, '/api/services/vacuum/start')
})

test('queued chat and Omni approvals must still name the same entity, room, device, service and parameters', async t => {
    const home = snapshot(['switch.router', 'on'])
    const { runtime, approve, posts } = fixture(t, home)
    const input = command('switch.router', 'turn_off')
    const action = { ...input, deviceName: '测试设备', room: '客厅' }
    await assert.rejects(runtime.callService(input), denied)
    for (const patch of [{ entityId: 'switch.other' }, { deviceName: '旧名称' }, { room: '旧房间' },
        { deviceId: 'other' }, { domain: 'light' }, { service: 'turn_on' }, { data: { other: 1 } }]) {
        await assert.rejects(approve({ id: 'p', source: 'chat', actions: [{ ...action, ...patch }] }).callService(input), denied)
    }
    await assert.rejects(approve({ id: 'p', source: 'chat', actions: [action, action] }).callService(input), denied)
    assert.equal(posts.length, 0)
    await approve({ id: 'p', source: 'omni', actions: [action] }).callService(input)
    assert.equal(posts.length, 1)
})

test('sensitive dashboard approvals are rechecked after the actuator lock is acquired', async t => {
    const home = snapshot(['switch.router', 'on', {}, { name: '电源' }])
    const { approve, posts, commands } = fixture(t, home)
    const { action } = await executeDeviceControl(home, {
        deviceId, entityId: 'switch.router', action: 'turn_off', params: {},
    }, { createPendingAction: item => item })
    const input = { ...action.actions[0], readbackDelayMs: 0 }
    const lock = Promise.withResolvers()
    const busy = commands.serial(input.entityId, () => lock.promise)
    const pending = approve(action).callService(input)
    home.devices[0].entities[0].name = '更名'
    lock.resolve()
    await busy
    await assert.rejects(pending, denied)
    assert.equal(posts.length, 0)
    home.devices[0].entities[0].name = '电源'
    await approve(action).callService(input)
    assert.equal(posts.length, 1)
})

test('scheduled humidity rechecks the original device and label even when the setter has no device ID', async t => {
    const home = snapshot(['humidifier.unit', 'on', { min_humidity: 40, max_humidity: 80, humidity: 50 }])
    const { approve, posts } = fixture(t, home)
    const { request, label } = reviewControl(home, {
        deviceId, entityId: 'humidifier.unit', action: 'set_humidity', params: { humidity: 50 },
    }, true)
    const approval = { id: 'p', source: 'schedule', actions: [{ ...request, via: 'dashboard' }], summary: confirmationText(label) }
    assert.equal(await approve(approval).setHumidity(request.entityId, 50), 50)
    await assert.rejects(approve({ ...approval, summary: 'changed' }).setHumidity(request.entityId, 50), denied)
    home.devices[0].id = 'other-device'
    await assert.rejects(approve(approval).setHumidity(request.entityId, 50), denied)
    assert.equal(posts.length, 0)
})

test('remote controls still require their own allowlist after capability checks', async t => {
    const { runtime, posts } = fixture(t, snapshot(['light.desk', 'off'], ['light.other', 'off']), { remote: 'light.desk' })
    await assert.rejects(runtime.callService(command('light.other', 'turn_on')), denied)
    await runtime.callService(command('light.desk', 'turn_on'))
    assert.deepEqual(posts.map(item => item.body), [{ entity_id: 'light.desk' }])
})

test('a visible HA device can lose control permission between dispatch and execution', async t => {
    let allowed = true
    const accessFor = () => ({
        restricted: true,
        allows(source, id, module) {
            assert.equal(source, 'ha')
            assert.equal(id, deviceId)
            return module === 'visible' || (module === 'control' && allowed)
        },
    })
    const { commands, runtime, posts } = fixture(t, snapshot(['light.desk', 'off']), { remote: 'light.desk', accessFor })
    const dispatch = commands.dispatch
    commands.dispatch = (...args) => {
        allowed = false
        return dispatch(...args)
    }
    await assert.rejects(runtime.callService(command('light.desk', 'turn_on')), denied)
    await assert.rejects(runtime.callService(command('light.desk', 'turn_off')), denied)
    assert.equal(posts.length, 0)
    commands.dispatch = dispatch
    allowed = true
    await runtime.callService(command('light.desk', 'turn_on'))
    assert.equal(posts.length, 1)
})

test('HA water presets need visibility and control, and a previous account cannot inherit a new grant', async t => {
    let withheld = 'visible'
    const accessFor = () => ({ restricted: true, allows: (source, id, module) => module !== withheld })
    const { session, runtime, posts } = fixture(t, snapshot(temperature, volume), { accessFor })
    const send = () => runtime.setWaterPreset(deviceId, { temperatureC: 65 })
    await assert.rejects(send(), denied)
    withheld = 'control'
    await assert.rejects(send(), denied)
    withheld = null
    await send()
    session.sessionStamp = 'replacement'
    await assert.rejects(send(), denied)
    assert.equal(posts.length, 1)
})

test('a direct water preset cannot follow an account switch while reading the appliance', async t => {
    const home = snapshot(temperature, volume)
    const { session, commands } = fixture(t, home)
    session.site.setup = true
    const device = { ...home.devices[0], philipsDirect: true, id: 'philips_water_sample' }
    const water = {
        async read() {
            session.sessionStamp = 'replacement'
            return device
        },
        write: t.mock.fn(),
    }
    const runtime = createProvider({ commands, water, accessFor: () => ({ allows: () => true }) })(session)
    await assert.rejects(runtime.setWaterPreset(device.id, { temperatureC: 65 }), denied)
    assert.equal(water.write.mock.callCount(), 0)
})

test('restricted accounts cannot trigger indirect HA actions even from a stale scene or script list', async t => {
    const home = snapshot(['scene.home', 'off'], ['script.all', 'off'])
    const access = { restricted: true, allows: () => true }
    const { runtime, posts } = fixture(t, home, { accessFor: () => access })
    for (const id of ['scene.home', 'script.all']) await assert.rejects(runtime.callService(command(id, 'turn_on')), denied)
    assert.equal(posts.length, 0)
    access.restricted = false
    await runtime.callService(command('scene.home', 'turn_on'))
    assert.equal(posts[0].path, '/api/services/scene/turn_on')
})

test('a trusted 401 invalidates the access token and snapshot without retrying the POST', async t => {
    const { session, runtime, invalidate, posts } = fixture(t, snapshot(['light.desk', 'off']), { status: 401 })
    const unavailable = new Error('trusted unavailable')
    session.trusted = { authorize: getToken => getToken(), unavailable: () => unavailable }
    await assert.rejects(runtime.callService(command('light.desk', 'turn_on')), error => error === unavailable)
    assert.equal(session.accessExpiresAt, 0)
    assert.equal(posts.length, 1)
    assert.equal(invalidate.mock.callCount(), 1)
})
