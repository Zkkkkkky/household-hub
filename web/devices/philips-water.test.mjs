import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createCatalog } from './catalog.mjs'
import { createCommands } from './commands.mjs'
import { createProvider } from './provider.mjs'
import { createPhilipsWater, readInventory, withoutHAWater } from './philips-water.mjs'
import { waterError } from './philips-cloud.mjs'
import { executeDeviceControl } from '../dashboard-control.mjs'

const fingerprint = 'e'.repeat(64)
const time = '2026-10-10T10:30:40.000Z'
const grant = {
    revision: 'one', token: 'fake-token', enabled: true, fingerprint,
    devices: [{ fingerprint, name: '测试厨房', model: 'test' }],
}
function sample() {
    return { online: true, readings: {
        total_water: { value: 1.25 }, average_tds: { value: 0 },
        preset_temperature: { value: '常温', options: [45, 55, '常温', '冰水'], reportedAt: time },
        preset_volume: { value: 200, options: [200, 300], reportedAt: time },
        purified_tds: { value: 0, reportedAt: null }, filter_life: { value: 10, reportedAt: time },
    } }
}
function setup(t, options = {}) {
    const session = { site: { secure: true }, mustEndAt: Date.now() + 120_000,
        owner: 'test', sessionStamp: 'session', trusted: { state: () => 'unavailable' }, isBound: () => true }
    const state = { grant: structuredClone(grant) }
    const store = {
        version: () => state.grant?.revision ?? '',
        load: async () => structuredClone(state.grant),
        exclusive: run => run(), record: t.mock.fn(async () => {}),
    }
    const invoke = t.mock.fn(async request => {
        const response = sample()
        if (request.op === 'write') {
            const { volumeMl, temperatureC, temperatureMode } = request.preset
            if (volumeMl) response.readings.preset_volume.value = volumeMl
            if (temperatureC) response.readings.preset_temperature.value = temperatureC
            if (temperatureMode) response.readings.preset_temperature.value = temperatureMode === 'ice' ? '冰水' : '常温'
            response.status = 'updated'
        }
        return response
    })
    const onFilterLow = t.mock.fn()
    const db = new DatabaseSync(':memory:')
    const catalog = createCatalog(db)
    const commands = createCommands(db, catalog.routeTag)
    const water = createPhilipsWater({ store, invoke, onFilterLow, ...options })
    const readHA = t.mock.fn(async () => { throw Object.assign(new Error('HA offline'), { status: 502 }) })
    const provider = createProvider({ commands, catalog, water, readFresh: readHA })
    t.after(async () => { await water.close(); await commands.stop(); db.close() })
    return { session, store, invoke, onFilterLow, water, readHA, provider, state }
}

test('a water permission is checked on fresh and cached readings and before preset dispatch', async t => {
    const modules = new Set()
    const accessFor = () => ({ restricted: true, allows: (source, id, key) =>
        source === 'philips' && id === fingerprint && modules.has(key) })
    const { session, water, readHA, invoke } = setup(t, { accessFor })
    assert.equal(await water.read(session), null)
    assert.equal(invoke.mock.callCount(), 0)
    modules.add('visible')
    const [device] = (await readInventory(session, water, readHA, { philipsOnly: true })).devices
    assert.equal(device.controlBlocked, true)
    assert.match(device.controlNote, /只能查看/)
    assert.equal(device.entities.some(e => e.controls.length), false)
    assert.equal(water.canReadDevice(device.id, accessFor()), true)
    await assert.rejects(water.write(session, device.id, { volumeMl: 300 }), { status: 403 })
    modules.add('control')
    assert.equal(water.cached(session).controlBlocked, false)
    const pending = Promise.withResolvers()
    const slow = readInventory(session, water, () => pending.promise)
    modules.clear()
    pending.resolve({ devices: [] })
    assert.deepEqual((await slow).devices, [])
    assert.equal(water.canReadDevice(device.id, accessFor()), false)
    assert.equal(water.cached(session), null)
    assert.equal(invoke.mock.callCount(), 1)
})

test('the six direct readings survive a HA outage, retain zero, timestamps and exact model options', async t => {
    const { session, invoke, onFilterLow, water, readHA } = setup(t)
    const [a, b] = await Promise.all([readInventory(session, water, readHA, { philipsOnly: true }),
        readInventory(session, water, readHA, { philipsOnly: true })])
    assert.equal(readHA.mock.callCount(), 0)
    assert.equal(invoke.mock.callCount(), 1)
    assert.equal(onFilterLow.mock.callCount(), 1)
    assert.deepEqual(a.devices, b.devices)
    const full = await readInventory(session, water, readHA)
    assert.equal(full.haUnavailable, true)
    assert.deepEqual(full.devices, a.devices)
    assert.deepEqual(full.scripts, [])
    const [device] = full.devices
    const [temp, volume, tds, filter, total, avg] = device.entities
    assert.equal(device.entities.length, 6)
    assert.equal(temp.unit, null)
    assert.equal(temp.state, '常温')
    assert.equal(temp.reportedAt, time)
    assert.equal(temp.controls[0].value, 'ambient')
    assert.deepEqual(temp.controls[0].options.map(item => item.value), ['ambient', 'ice', 45, 55])
    assert.equal(volume.unit, 'mL')
    assert.equal(filter.unit, '%')
    assert.equal(tds.reportedAt, null)
    assert.equal(tds.state, '0')
    assert.equal(avg.state, '0')
    assert.equal(total.reportedAt, device.waterSyncedAt)
    assert.equal(total.unit, 'L')
    assert.ok(!JSON.stringify(full).includes(grant.token))
    assert.ok(!JSON.stringify(full).includes(fingerprint))
    const mixed = withoutHAWater({ devices: [{ id: 'old', philipsWater: true }, { id: 'keep' }] })
    assert.deepEqual(mixed.devices, [{ id: 'keep' }])
})

test('renaming a direct purifier follows the selected device across logins but never a replacement', async t => {
    let label = '小水滴'
    const lookupName = (source, id) => source === 'philips' && id === fingerprint ? label : undefined
    const { state, session, water, readHA, invoke } = setup(t, { lookupName })
    const first = await water.read(session)
    assert.equal(first.name, label)
    assert.equal(first.originalName, '飞利浦净水器')
    label = '水吧'
    const [renamed] = (await readInventory(session, water, readHA, { philipsOnly: true })).devices
    assert.equal(renamed.name, label)
    assert.equal(renamed.id, first.id)
    assert.equal(invoke.mock.callCount(), 1)
    state.grant.revision = 'reconnected'
    const current = await water.read(session)
    assert.notEqual(current.id, first.id)
    assert.equal(current.name, label)
    state.grant.revision = 'changed'
    state.grant.fingerprint = state.grant.devices[0].fingerprint = 'a'.repeat(64)
    assert.equal((await water.read(session)).name, '飞利浦净水器')
    assert.equal(water.cached().originalName, undefined)
})

test('dashboard and combined conversational writes use only the vendor and verify both requested values', async t => {
    const { session, water, readHA, provider, invoke, onFilterLow } = setup(t)
    const snapshot = await readInventory(session, water, readHA, { philipsOnly: true })
    const [device] = snapshot.devices
    const runtime = { ...provider(session), recordAudit: t.mock.fn() }
    const result = await executeDeviceControl(snapshot, { deviceId: device.id, entityId: device.entities[0].id,
        action: 'set_preset', params: { temperature: 'ice' } }, runtime)
    assert.equal(result.status, 'updated')
    assert.equal(result.observed.observedTemperatureMode, 'ice')
    const preset = { temperatureC: 45, volumeMl: 300 }
    assert.equal((await runtime.setWaterPreset(device.id, preset)).status, 'updated')
    assert.deepEqual(invoke.mock.calls.at(-1).arguments[0], { op: 'write', token: grant.token, fingerprint, preset })
    assert.equal((await water.read(session)).entities[0].state, '45')
    assert.equal(invoke.mock.callCount(), 3)
    assert.equal(onFilterLow.mock.callCount(), 1)
    for (const data of [{}, { temperatureMode: 'ice', temperatureC: 45 }, { volumeMl: 250 }, { dispense: true }]) {
        await assert.rejects(runtime.setWaterPreset(device.id, data), e => [400, 403].includes(e.status))
    }
    await assert.rejects(runtime.callService({ domain: 'household_philips_water', service: 'set_preset',
        deviceId: 'legacy', data: preset }), { status: 403 })
    assert.equal(invoke.mock.callCount(), 3)
    invoke.mock.mockImplementationOnce(async () => ({ status: 'updated', ...sample() }))
    assert.equal((await runtime.setWaterPreset(device.id, preset)).status, 'unconfirmed')
    assert.deepEqual(invoke.mock.calls.map(c => c.arguments[0].op), ['read', 'write', 'write', 'write', 'read'])
    assert.equal(readHA.mock.callCount(), 0)
})

test('a queued temperature change keeps all six values, shares one readback and clears the warning on a real report', async t => {
    const { session, water, invoke, store, provider, readHA } = setup(t)
    const ice = sample()
    ice.readings.preset_temperature.value = '冰水'
    invoke.mock.mockImplementationOnce(async () => ice)
    const original = await water.read(session)
    const queued = structuredClone(ice)
    queued.readings.preset_temperature.pending = 55
    queued.readings.purified_tds.value = 3
    queued.status = 'unconfirmed'
    const retry = Promise.withResolvers()
    invoke.mock.mockImplementationOnce(async () => queued)
    invoke.mock.mockImplementationOnce(async () => retry.promise, 2)
    const runtime = { ...provider(session), recordAudit: t.mock.fn() }
    const result = await executeDeviceControl({ devices: [original] }, { deviceId: original.id,
        entityId: original.entities[0].id, action: 'set_preset', params: { temperature: 55 } }, runtime)
    assert.equal(result.status, 'unconfirmed')
    assert.equal(result.observed.observedTemperatureMode, 'ice')
    assert.equal(result.observed.observedTemperatureC, undefined)
    assert.deepEqual(invoke.mock.calls[1].arguments[0].preset, { temperatureC: 55 })
    assert.equal(water.cached().controlBlocked, true)
    assert.equal(water.cached().entities[2].state, '3')
    assert.ok(water.cached().entities.every(e => e.state !== 'unavailable' && !e.controls.length))
    assert.equal(invoke.mock.callCount(), 3)
    const a = water.read(session)
    const b = water.read(session, { force: true })
    retry.resolve(queued)
    const [after, shared] = await Promise.all([a, b])
    assert.deepEqual(after, shared)
    assert.equal(after.entities[0].state, '冰水')
    assert.equal(after.entities[0].reportedAt, time)
    assert.equal(after.entities[0].controls[0].value, 'ice')
    assert.match(after.waterStatus, /云端目标55 °C，设备上报冰水/)
    assert.equal(store.record.mock.calls.at(-1).arguments[1].code, 'unsynced')
    assert.deepEqual(invoke.mock.calls.map(c => c.arguments[0].op), ['read', 'write', 'read'])
    const fresh = sample()
    fresh.readings.preset_temperature.value = 55
    fresh.readings.preset_temperature.reportedAt = '2026-10-10T10:35:40.000Z'
    invoke.mock.mockImplementationOnce(async () => fresh)
    const synced = await water.read(session, { force: true })
    assert.equal(synced.entities[0].state, '55')
    assert.equal(synced.entities[0].unit, '°C')
    assert.equal(synced.entities[0].reportedAt, fresh.readings.preset_temperature.reportedAt)
    assert.equal(synced.waterStatus, '直连正常')
    assert.equal(readHA.mock.callCount(), 0)
})

test('a lost response and failed recovery retain the last real values and times, never a writable cached preset', async t => {
    const { session, water, invoke, state } = setup(t)
    const first = await water.read(session)
    invoke.mock.mockImplementationOnce(async () => { throw waterError('unconfirmed') })
    invoke.mock.mockImplementationOnce(async () => { throw waterError('unavailable') }, 2)
    const reply = await water.write(session, first.id, { temperatureC: 55 })
    assert.equal(reply.status, 'unconfirmed')
    const stale = await water.read(session)
    assert.equal(stale.controlBlocked, true)
    assert.match(stale.waterStatus, /上次读数/)
    assert.equal(stale.waterSyncedAt, first.waterSyncedAt)
    const values = device => device.entities.map(e => [e.state, e.unit, e.reportedAt])
    assert.deepEqual(values(stale), values(first))
    assert.ok(stale.entities.every(e => e.stale && !e.controls.length))
    await assert.rejects(water.write(session, first.id, { temperatureC: 55 }), { code: 'changed' })
    assert.deepEqual(invoke.mock.calls.map(c => c.arguments[0].op), ['read', 'write', 'read'])
    invoke.mock.mockImplementationOnce(async () => ({ online: true, readings: { total_water: { value: 7 } } }))
    const partial = await water.read(session, { force: true })
    assert.equal(partial.entities[4].state, '7')
    assert.equal(partial.entities[0].state, '常温')
    assert.equal(partial.entities[0].reportedAt, time)
    assert.equal(partial.entities[0].controls.length, 0)
    assert.match(partial.waterStatus, /上次读数/)
    state.grant = { ...grant, revision: 'another-login' }
    invoke.mock.mockImplementationOnce(async () => { throw waterError('unavailable') })
    const replaced = await water.read(session)
    assert.ok(replaced.entities.every(e => e.state === 'unavailable'))
    assert.equal(replaced.waterSyncedAt, null)
})

test('failed authorization during independent verification clears cached readings and stops all retries', async t => {
    const { session, water, invoke } = setup(t)
    const before = await water.read(session)
    invoke.mock.mockImplementationOnce(async () => { throw new Error('lost reply') })
    invoke.mock.mockImplementationOnce(async () => { throw waterError('credentials') }, 2)
    assert.equal((await water.write(session, before.id, { volumeMl: 300 })).status, 'unconfirmed')
    const failed = await water.read(session, { force: true })
    assert.ok(failed.entities.every(e => e.state === 'unavailable'))
    assert.match(failed.waterStatus, /重新登录/)
    assert.equal(failed.waterSyncedAt, null)
    await water.read(session, { force: true })
    assert.deepEqual(invoke.mock.calls.map(c => c.arguments[0].op), ['read', 'write', 'read'])
})

test('credentials trigger re-login guidance and suppress retries, new grants invalidate old forms', async t => {
    const { session, state, water, provider, invoke, store } = setup(t)
    const previous = await water.read(session)
    invoke.mock.mockImplementationOnce(async () => { throw waterError('credentials') })
    const expired = await water.read(session, { force: true })
    assert.equal(expired.controlBlocked, true)
    assert.match(expired.waterStatus, /重新登录/)
    assert.ok(expired.entities.every(e => e.state === 'unavailable' && !e.controls.length))
    assert.equal(store.record.mock.calls.at(-1).arguments[1].code, 'credentials')
    await water.read(session, { force: true })
    assert.equal(invoke.mock.callCount(), 2)
    state.grant = { ...grant, token: 'different-token', revision: 'two' }
    const fresh = await water.read(session)
    assert.notEqual(previous.id, fresh.id)
    assert.equal(fresh.entities[0].id, previous.entities[0].id)
    assert.equal(invoke.mock.calls.at(-1).arguments[0].token, 'different-token')
    await assert.rejects(provider(session).setWaterPreset(previous.id, { volumeMl: 200 }), { status: 403 })
    state.grant = { ...grant, enabled: false, revision: 'three' }
    assert.match((await water.read(session, { force: true })).waterStatus, /暂停/)
    assert.equal(water.cached().controlBlocked, true)
    state.grant = null
    assert.equal(water.cached(), null)
    assert.equal(await water.read(session), null)
    assert.equal(invoke.mock.callCount(), 3)
})

test('partial reports and offline cloud data never enable unsupported or stale controls', async t => {
    const { session, water, invoke } = setup(t)
    invoke.mock.mockImplementationOnce(async () => ({ online: true, readings: {
        total_water: { value: 0 }, filter_life: { value: 110 }, preset_volume: { value: null, options: [100] },
    } }))
    const partial = await water.read(session)
    assert.match(partial.waterStatus, /部分/)
    assert.equal(partial.entities[4].state, '0')
    assert.equal(partial.entities[3].state, 'unavailable')
    assert.ok(partial.entities.every(e => e.controls.length === 0))
    invoke.mock.mockImplementationOnce(async () => ({ ...sample(), online: false }))
    const offline = await water.read(session, { force: true })
    assert.match(offline.waterStatus, /离线/)
    assert.equal(offline.entities[1].state, '200')
    assert.ok(offline.entities.every(e => e.controls.length === 0))
})

test('remote, untrusted HTTP and expired sessions get no direct data or control', async t => {
    const { session, water, provider, invoke } = setup(t)
    const device = await water.read(session)
    for (const site of [{ secure: true, remote: true }, { secure: false }]) {
        const foreign = { ...session, site, idleUntil: session.mustEndAt }
        assert.equal(await water.read(foreign), null)
        assert.throws(() => provider(foreign).setWaterPreset(device.id, { volumeMl: 200 }), { status: 403 })
    }
    const revoked = { ...session, isBound: () => false }
    await assert.rejects(water.read(revoked), { status: 401 })
    await assert.rejects(provider(revoked).setWaterPreset(device.id, { volumeMl: 200 }), { status: 401 })
    assert.throws(() => provider(session).setWaterPreset('old-ha-id', { volumeMl: 200 }), { status: 403 })
    assert.equal(invoke.mock.callCount(), 1)
})

test('a slow HA response cannot reintroduce data after a logout in the control panel', async t => {
    const { state, session, water } = setup(t)
    const reply = Promise.withResolvers()
    await water.read(session)
    const pending = readInventory(session, water, () => reply.promise)
    await new Promise(resolve => setImmediate(resolve))
    state.grant = null
    reply.resolve({ devices: [{ id: 'desk' }] })
    assert.deepEqual((await pending).devices, [{ id: 'desk' }])
})

test('a credential change discards an in-flight read without publishing the old readings', async t => {
    const { state, session, water, store, invoke } = setup(t)
    const entered = Promise.withResolvers()
    const result = Promise.withResolvers()
    invoke.mock.mockImplementationOnce(async () => { entered.resolve(); return result.promise })
    const old = water.read(session)
    await entered.promise
    state.grant = { ...grant, revision: 'paused', enabled: false }
    const paused = await water.read(session)
    assert.equal(paused.controlBlocked, true)
    result.resolve(sample())
    assert.equal((await old).waterStatus, paused.waterStatus)
    assert.equal(store.record.mock.callCount(), 0)
})
