import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import http from 'node:http'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'

const local = new URL('http://127.0.0.1:28765')
const control = '/api/devices/control'
const waterOnly = '/api/devices?philips=1'
const legacy = { entity_id: 'sensor.legacy_water', device_id: 'legacy', platform: 'household_philips_water',
    translation_key: 'preset_volume' }
const registry = {
    'auth/current_user': { id: 'test-member', is_admin: true },
    get_states: [{ entity_id: legacy.entity_id, state: 'unavailable' }, { entity_id: 'light.desk', state: 'off' }],
    'config/device_registry/list': [{ id: legacy.device_id, name: '旧水设备' }, { id: 'light', name: '台灯' }],
    'config/entity_registry/list': [legacy, { device_id: 'light', entity_id: 'light.desk' }],
    'config/area_registry/list': [], get_config: {},
}

function fakeHA(t) {
    const ha = { online: true, connections: 0 }
    ha.fetch = t.mock.method(globalThis, 'fetch', async (url, options) => {
        if (url === 'http://127.0.0.1:8123/auth/revoke') return new Response()
        assert.equal(url, 'http://127.0.0.1:8123/auth/token')
        assert.ok(ha.online)
        const code = options.body.get('code')
        return Response.json({ access_token: 'access-' + code, refresh_token: 'refresh-' + code, expires_in: 3600 })
    })
    class MockSocket extends EventTarget {
        constructor() {
            super()
            ha.connections++
            if (ha.online) this.reply({ type: 'auth_required' })
            else queueMicrotask(() => this.dispatchEvent(new Event('error')))
        }
        reply(message) {
            queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(message) })))
        }
        send(text) {
            const { type, id } = JSON.parse(text)
            if (type === 'auth') return this.reply({ type: 'auth_ok' })
            this.reply({ type: 'result', id, success: true, result: registry[type] })
        }
        close() {}
    }
    t.mock.method(globalThis, 'WebSocket', function () { return new MockSocket() })
    return ha
}

function fakeWater(t) {
    const fingerprint = 'b'.repeat(64)
    const grant = { enabled: true, revision: 'grant-A', token: 'mock-water-secret', fingerprint,
        devices: [{ fingerprint, name: '厨房', model: 'ADD-test' }] }
    const store = {
        load: async () => ({ ...grant }), version: () => grant.revision,
        exclusive: fn => fn(), record: async () => {},
    }
    const readings = {
        preset_temperature: { value: '常温', options: ['常温', 45, 55] },
        preset_volume: { value: 150, options: [150, 200] },
        purified_tds: { value: 0 }, filter_life: { value: 75 },
        total_water: { value: 120 }, average_tds: { value: 8 },
    }
    const invoke = t.mock.fn(async ({ op, token, fingerprint: id, preset }) => {
        assert.equal(token, grant.token)
        assert.equal(id, fingerprint)
        if (op === 'write') {
            if (preset.volumeMl) readings.preset_volume.value = preset.volumeMl
            if (preset.temperatureC) readings.preset_temperature.value = preset.temperatureC
        } else assert.equal(op, 'read')
        return { online: true, readings, status: 'updated' }
    })
    const calls = op => invoke.mock.calls.map(call => call.arguments[0]).filter(request => request.op === op)
    return { store, invoke, readings, grant, calls }
}

async function dashboard(t, water) {
    const dir = await mkdtemp(join(tmpdir(), 'household-water-dashboard-'))
    t.mock.property(process, 'env', {
        HOUSEHOLD_PAGE_PORT: local.port, HOUSEHOLD_RUNTIME_MODE: 'hybrid', HOUSEHOLD_DEVICE_SYNC: 'poll',
        HOUSEHOLD_STATE_DB: join(dir, 'test.sqlite'), HOUSEHOLD_PLUGINS_DIR: join(dir, 'plugins'),
        HOUSEHOLD_SKILLS_DIR: join(dir, 'skills'), HOUSEHOLD_PERSONA_DIR: join(dir, 'persona'),
    })
    let server
    t.mock.method(http.Server.prototype, 'listen', function () { server = this; return this })
    // Use the actual server, device service and command ledger. Replace only the
    // external water credentials/worker and unrelated camera in this server import.
    const target = new URL('./server.mjs?philips-dashboard', import.meta.url).href
    const service = new URL('./devices/philips-water.mjs', import.meta.url).href
    const url = 'data:text/javascript,' + encodeURIComponent(`
        export * from '${service}'
        import { createPhilipsWater as create } from '${service}'
        export const deps = {}
        export const createPhilipsWater = options => create({ ...options, ...deps })
        export const createTplinkCamera = () => ({ describe: () => ({}), authorization: () => null, cancel() {}, close() {} })
    `)
    Object.assign((await import(url)).deps, { store: water.store, invoke: water.invoke })
    const hook = registerHooks({
        resolve(specifier, context, next) {
            if (context.parentURL === target && ['./devices/philips-water.mjs', './devices/tplink-camera.mjs'].includes(specifier)) {
                return { url, shortCircuit: true }
            }
            return next(specifier, context)
        },
    })
    const listeners = ['SIGINT', 'SIGTERM'].map(name => [name, process.listeners(name)])
    let stop
    t.after(async () => {
        if (stop) {
            const exited = Promise.withResolvers()
            t.mock.method(process, 'exit', exited.resolve)
            stop()
            assert.equal(await exited.promise, 0)
        }
        await rm(dir, { recursive: true, force: true })
    })
    try { await import(target) }
    finally {
        hook.deregister()
        for (const [name, before] of listeners) {
            for (const fn of process.listeners(name)) if (!before.includes(fn)) {
                process.off(name, fn)
                if (name === 'SIGTERM') stop = fn
            }
        }
    }
    assert.ok(stop)
    return async (path, cookie, body, headers = {}) => {
        const request = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : [])
        Object.assign(request, { url: path, method: body ? 'POST' : 'GET',
            headers: { host: local.host, origin: local.origin, cookie, 'content-type': 'application/json', ...headers } })
        const response = new http.ServerResponse(request)
        const done = Promise.withResolvers()
        response.end = done.resolve
        server.emit('request', request, response)
        const raw = await done.promise
        assert.doesNotMatch(raw ?? '', /mock-water-secret|b{64}|access-mock|refresh-mock/)
        return { status: response.statusCode, headers: response.getHeaders(), data: raw && JSON.parse(raw) }
    }
}

async function login(send, code) {
    const attempt = await send('/auth/login')
    const state = new URL(attempt.headers.location).searchParams.get('state')
    const callback = await send('/auth/callback?state=' + state + '&code=' + code, attempt.headers['set-cookie'][0].split(';')[0])
    const cookie = callback.headers['set-cookie'].find(value => value.startsWith('household_session=')).split(';')[0]
    const { status, data } = await send('/api/session', cookie)
    assert.equal(status, 200)
    assert.equal(data.philipsDirect, true)
    return { cookie, sessionStamp: data.sessionStamp }
}

test('Windows dashboard keeps direct Philips reads and idempotent presets independent of HA', {
    skip: process.platform !== 'win32', timeout: 15_000,
}, async t => {
    const ha = fakeHA(t)
    const water = fakeWater(t)
    const send = await dashboard(t, water)
    const { cookie, sessionStamp } = await login(send, 'mock-one')
    const other = await login(send, 'mock-two')
    const initial = await send('/api/devices', cookie)
    assert.equal(initial.status, 200)
    assert.equal(initial.data.devices.length, 2)
    assert.ok(initial.data.devices.some(d => d.id === 'light'))
    assert.ok(!initial.data.devices.some(d => d.id === legacy.device_id))
    ha.online = false
    const fallback = await send('/api/devices?refresh=1', cookie)
    assert.equal(fallback.status, 200)
    assert.equal(fallback.data.haUnavailable, true)
    assert.equal(fallback.data.devices.length, 1)
    const [device] = fallback.data.devices
    assert.ok(device.philipsDirect)
    assert.equal(device.entities.length, 6)
    const sensor = (item, key) => item.entities.find(e => e.id.endsWith('_' + key))
    assert.equal(sensor(device, 'purified_tds').state, '0')
    const connections = ha.connections
    const reads = water.calls('read').length
    water.readings.total_water.value = 123
    const get = async path => (await send(path, cookie)).data.devices[0]
    assert.equal(sensor(await get(waterOnly), 'total_water').state, '120')
    assert.equal(sensor(await get(waterOnly + '&refresh=1'), 'total_water').state, '123')
    assert.equal(water.calls('read').length, reads + 1)
    const input = { sessionStamp, operationId: 'test-water-volume-one', action: 'set_preset',
        deviceId: device.id, entityId: sensor(device, 'preset_volume').id, params: { volumeMl: 200 } }
    assert.equal((await send(waterOnly)).status, 401)
    assert.equal((await send(control, undefined, input)).status, 401)
    assert.equal((await send(control, other.cookie, input)).status, 403)
    assert.equal((await send(control, cookie, { ...input, sessionStamp: undefined })).status, 403)
    assert.equal((await send(control, cookie, { ...input, deviceId: legacy.device_id, entityId: legacy.entity_id })).status, 403)
    assert.equal((await send('/api/direct', cookie, input, { 'x-dashboard-session': sessionStamp })).status, 403)
    assert.equal((await send(control, cookie, { ...input, params: { volumeMl: 999 } })).status, 400)
    assert.equal(water.calls('write').length, 0)
    const result = await send(control, cookie, input)
    assert.equal(result.status, 200)
    assert.equal(result.data.status, 'updated')
    assert.equal(result.data.observed.observedVolumeMl, 200)
    assert.equal((await send(control, cookie, input)).data.replayed, true)
    assert.equal((await send(control, other.cookie, { ...input, sessionStamp: other.sessionStamp })).status, 409)
    const temperature = { ...input, operationId: 'test-water-temperature-one',
        entityId: sensor(device, 'preset_temperature').id, params: { temperature: 55 } }
    assert.equal((await send(control, cookie, temperature)).data.observed.observedTemperatureC, 55)
    assert.equal(sensor(await get(waterOnly), 'preset_volume').state, '200')
    water.grant.revision = 'grant-B'
    const stale = await send(control, cookie, { ...input, operationId: 'test-water-volume-two' })
    assert.ok([403, 404, 409].includes(stale.status))
    assert.notEqual((await get(waterOnly)).id, device.id)
    assert.deepEqual(water.calls('write').map(request => request.preset), [{ volumeMl: 200 }, { temperatureC: 55 }])
    await setImmediate()
    assert.equal(ha.connections, connections)
    assert.equal(ha.fetch.mock.callCount(), 2)
})
