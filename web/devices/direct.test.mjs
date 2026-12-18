import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createMemoryStore } from '../memory-store.mjs'
import { normalizeDevices } from '../home-assistant.mjs'
import { memberKey } from '../habit-events.mjs'
import { createDirectService } from './direct.mjs'
import { createProvider } from './provider.mjs'

const ha = 'f'.repeat(32)
const sensor = 'sensor.fake_ml'
const platform = 'household_philips_water'
const origin = 'https://home.invalid'
const options = [200, 300]
const fingerprint = createHash('sha256').update('vendor-private').digest('hex')
const preset = { deviceId: ha, service: 'set_preset', domain: platform, data: { volumeMl: 300 } }
const blocked = { status: 403 }
const changed = { status: 409 }

function registers() {
    return [
        [{ entity_id: sensor, state: '200', attributes: { available_volume_ml: options, unit_of_measurement: 'mL' } },
            { entity_id: 'sensor.temp', state: '45', attributes: { available_temperature_c: [45, 50] } },
            { entity_id: 'light.other', state: 'on', attributes: {} }],
        [{ id: ha, name: 'Test', area_id: 'a', identifiers: [[platform, 'vendor-private']] },
            { id: 'other', name: 'Test', area_id: 'a' }],
        [{ id: 'r1', entity_id: sensor, translation_key: 'preset_volume', platform, device_id: ha },
            { id: 'r2', entity_id: 'sensor.temp', translation_key: 'preset_temperature', platform, device_id: ha },
            { id: 'r3', entity_id: 'light.other', platform: 'light', device_id: 'other' }],
        [{ area_id: 'a', name: 'Test' }], {},
    ]
}

function session() {
    return { owner: memberKey('local'), memberId: 'member', credentialId: 'secret-credential', site: { secure: true, origin },
        sessionStamp: 'active', isBound: () => true, mustEndAt: Date.now() + 600_000,
        trusted: { state: () => 'unavailable', expiresAt: Date.now() + 8 * 86_400_000 } }
}

function setup(t, { realAdmin = false } = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'pilot-'))
    const path = join(dir, 'pilot.sqlite')
    const calls = { ha: 0, reads: 0, writes: 0 }
    const actor = session()
    const raw = registers()
    const reading = { volumeMl: 200, options, reportedAt: null }
    const vendor = {
        configured: true,
        read: async key => {
            calls.reads++
            assert.equal(key, fingerprint)
            return { ...reading }
        },
        write: async (key, value, opts) => {
            calls.writes++
            assert.equal(key, fingerprint)
            assert.deepEqual(opts.expectedOptions, options)
            reading.volumeMl = value
            return { ...reading, reportedAt: new Date().toISOString() }
        },
        close() {},
    }
    const fixture = { actor, raw, vendor, calls, reading, path }
    function open() {
        const store = fixture.store = createMemoryStore(path)
        fixture.service = createDirectService({ catalog: store.catalog, commands: store.commands,
            history: store.indexDeviceHistory, recordAudit: store.recordActionAudit, provider: vendor,
            ...(!realAdmin && { readInventory: async () => {
                calls.ha++
                assert.ok(!fixture.offline, 'HA must not be called by local grants')
                return structuredClone(raw)
            } }),
        })
    }
    async function close() {
        await fixture.service.close()
        await fixture.store.commands.stop()
        fixture.store.close()
    }
    open()
    t.after(async () => { await close(); rmSync(dir, { recursive: true }) })
    fixture.restart = async () => { await close(); open() }
    fixture.report = () => fixture.service.report(actor)
    fixture.row = async () => (await fixture.report()).devices.find(d => d.haDeviceId === ha).pilot
    fixture.manage = async (action, pilot, who = actor) => {
        const { id, version } = pilot ?? await fixture.row()
        return fixture.service.manage(who, { id, version, action, confirmed: true })
    }
    fixture.activate = async () => {
        await fixture.manage('compare')
        await fixture.manage('activate')
        await fixture.manage('grant')
        const { id, version } = await fixture.row()
        return { id, version, confirmed: true, volumeMl: 300, operationId: randomUUID() }
    }
    return fixture
}

test('read-only parallel comparison, no HA after restart, exact once, versioned receipt and rollback', async t => {
    const f = setup(t)
    const initial = await f.report()
    assert.equal(initial.devices.length, 2)
    assert.equal(initial.devices[0].capabilities.length, 5)
    assert.doesNotMatch(JSON.stringify(initial), /vendor-private|secret-credential|fingerprint.*vendor/)
    assert.notEqual(initial.devices[0].id, initial.devices[1].id)
    const pilot = await f.row()
    assert.equal(pilot.canActivate, false)
    await assert.rejects(f.manage('activate'), changed)
    const old = f.store.catalog.routeTag(preset)
    const input = await f.activate()
    assert.equal(f.calls.writes, 0)
    assert.equal(f.calls.reads, 1)
    assert.throws(() => f.store.catalog.assertHA(preset, old), changed)
    const masked = f.store.catalog.project(normalizeDevices(f.raw), f.raw)
    assert.deepEqual(masked.devices.find(d => d.id === ha).entities.map(e => e.id), ['sensor.temp'])
    assert.equal(masked.devices.find(d => d.id === 'other').entities.length, 1)
    assert.equal((await f.row()).matched, 1)
    const before = f.calls.ha
    f.offline = true
    await f.restart()
    const s = session()
    const run = () => f.service.write(s, input)
    assert.equal(f.service.list(s).devices.length, 1)
    assert.equal((await f.service.read(s, input.id)).volumeMl, 200)
    const results = await Promise.all(Array.from({ length: 8 }, run))
    assert.ok(results.every(r => r.status === 'updated'))
    assert.equal((await f.service.read(s, input.id)).volumeMl, 300)
    await f.restart()
    assert.equal((await run()).replayed, true)
    await assert.rejects(f.service.write(s, { ...input, volumeMl: 200 }), changed)
    assert.equal((await f.service.write(s, { ...input, operationId: randomUUID() })).status, 'already_set')
    assert.equal(f.calls.ha, before)
    assert.equal(f.calls.writes, 1)
    const db = new DatabaseSync(f.path, { readOnly: true })
    try {
        const receipt = db.prepare("SELECT * FROM command_receipts WHERE status='updated'").get()
        assert.equal(receipt.route, 'philips-volume:' + input.id + ':' + input.version)
        assert.equal(db.prepare("SELECT COUNT(*) n FROM action_audit_log WHERE source='direct'").get().n, 1)
        const grants = db.prepare('SELECT * FROM catalog_grants').all()
        assert.ok(grants[0].expires <= Date.now() + 7 * 86_400_000)
        assert.doesNotMatch(JSON.stringify([grants, receipt]), /secret-credential|vendor-private/)
    } finally { db.close() }
    f.offline = false
    f.raw[0][0].state = '300'
    await assert.rejects(f.manage('rollback'), changed)
    await f.manage('freeze')
    await assert.rejects(run(), blocked)
    await f.manage('rollback')
    assert.equal((await f.row()).mode, 'ha')
    assert.throws(() => f.store.catalog.assertHA(preset, old), changed)
    f.store.catalog.assertHA(preset, f.store.catalog.routeTag(preset))
    assert.equal(f.calls.writes, 1)
})

test('comparison fails on unit, clock, choice or value mismatch and requires a fresh sample', async t => {
    const f = setup(t)
    f.reading.volumeMl = 300
    await f.manage('compare')
    f.reading.volumeMl = 200
    f.reading.options = [200, 400]
    await f.manage('compare')
    f.reading.options = options
    f.reading.reportedAt = '2026-12-16T12:00:00Z'
    f.raw[0][0].attributes.device_reported_at = '2026-12-16T10:00:00Z'
    await f.manage('compare')
    assert.equal((await f.row()).mismatched, 3)
    assert.equal((await f.row()).last.outcome, 'time')
    await assert.rejects(f.manage('activate'), changed)
    f.raw[0][0].attributes.unit_of_measurement = 'L'
    assert.equal(await f.row(), undefined)
    f.raw[0][0].attributes.unit_of_measurement = 'mL'
    f.reading.reportedAt = null
    await f.manage('compare')
    f.raw[0][0].state = '300'
    await assert.rejects(f.manage('activate'), changed)
    assert.equal(f.calls.writes, 0)
})

test('HA temporarily losing the reading does not reassign the route or revoke independent access', async t => {
    const f = setup(t)
    const input = await f.activate()
    f.raw[0][0].state = 'unavailable'
    const row = await f.row()
    assert.equal(row.unavailable, true)
    assert.equal(row.mode, 'direct')
    assert.equal((await f.service.read(f.actor, input.id)).volumeMl, 200)
    await assert.rejects(f.manage('grant'), changed)
    await f.manage('freeze')
    await assert.rejects(f.manage('rollback'), changed)
    f.raw[0][0].state = '200'
    await f.manage('rollback')
    assert.equal((await f.row()).mode, 'ha')
})

test('an uncertain HA submission blocks cutover even before the first comparison', async t => {
    const f = setup(t)
    await f.row()
    await f.store.catalog.executeHA(preset, f.actor.owner, async () => ({ status: 'unconfirmed' }))
    await f.manage('compare')
    assert.equal((await f.row()).canActivate, false)
    await assert.rejects(f.manage('activate'), changed)
    await f.manage('reconcile')
    assert.equal((await f.row()).canActivate, false)
    await f.manage('compare')
    assert.equal((await f.row()).canActivate, true)
})

test('home-only grants bind the passkey, member, origin and session and deny extra parameters', async t => {
    const f = setup(t)
    const input = await f.activate()
    for (const change of [{ memberId: 'other' }, { credentialId: 'other' }, { trusted: undefined },
        { site: { secure: true, origin: 'https://other.invalid' } }, { trusted: { state: () => 'reconnect', expiresAt: Infinity } }]) {
        const user = { ...session(), ...change }
        assert.deepEqual(f.service.list(user), { devices: [] })
        await assert.rejects(f.service.read(user, input.id), blocked)
        await assert.rejects(f.service.write(user, input), blocked)
    }
    assert.throws(() => f.service.list({ ...session(), site: { remote: true }, idleUntil: Date.now() + 1000 }), blocked)
    assert.throws(() => f.service.list({ ...session(), isBound: () => false }), { status: 401 })
    await assert.rejects(f.manage('grant', input, { ...session(), trusted: undefined }), blocked)
    for (const bad of [{ volumeMl: '300' }, { volumeMl: 9999 }, { confirmed: false }, { temperatureC: 60 },
        { operationId: '' }, { dispense: true }]) {
        await assert.rejects(f.service.write(f.actor, { ...input, ...bad }), { status: 400 })
    }
    assert.equal(f.calls.writes, 0)
    await f.manage('revoke')
    assert.equal(f.service.list(f.actor).devices.length, 0)
    await f.manage('grant')
    await assert.rejects(f.service.write(f.actor, input), blocked)
})

test('a timeout persists as read-only across restart, never falls back to HA or retries', async t => {
    const f = setup(t)
    const input = await f.activate()
    f.vendor.write = async () => { f.calls.writes++; throw Error('uncertain') }
    const run = changes => f.service.write(f.actor, { ...input, ...changes })
    assert.equal((await run()).status, 'unconfirmed')
    await f.restart()
    assert.equal(f.service.list(f.actor).devices[0].canWrite, false)
    assert.equal((await run()).replayed, true)
    await assert.rejects(run({ operationId: randomUUID() }), changed)
    await f.manage('freeze')
    await assert.rejects(f.manage('rollback'), changed)
    await f.manage('reconcile')
    await f.manage('rollback')
    assert.equal(f.calls.writes, 1)
})

test('exclusive route change waits for quiescence, revocation cancels an in-flight read', async t => {
    const f = setup(t)
    const input = await f.activate()
    const entered = Promise.withResolvers()
    const release = Promise.withResolvers()
    f.vendor.read = async (_, { signal }) => {
        entered.resolve(signal)
        await release.promise
        return f.reading
    }
    const writing = f.service.write(f.actor, input)
    const signal = await entered.promise
    await assert.rejects(f.manage('freeze'), changed)
    await f.manage('revoke')
    assert.equal(signal.aborted, true)
    release.resolve()
    await assert.rejects(writing, blocked)
    assert.equal(f.calls.writes, 0)
})

test('fresh HA approval, scheduled action, and every legacy write path lose the previous route', async t => {
    const f = setup(t)
    const { commands, catalog } = f.store
    const scope = [f.actor.owner, origin]
    const pending = { id: 'test', source: 'schedule', actions: [preset], summary: 'preset' }
    const task = { id: 123, taskType: 'action_confirm', payload: { actions: pending.actions } }
    await f.report()
    commands.saveApproval(scope, pending)
    commands.saveSchedule(scope, task)
    assert.ok(commands.ownsApproval(scope, pending) && commands.canIssueApproval(task))
    await f.activate()
    assert.ok(!commands.ownsApproval(scope, pending) && !commands.canIssueApproval(task))
    class Identity extends EventTarget {
        constructor() { super(); this.receive({ type: 'auth_required' }) }
        receive(value) { queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(value) }))) }
        send(text) {
            const { type, id } = JSON.parse(text)
            this.receive(type === 'auth' ? { type: 'auth_ok' } : { type: 'result', id, success: true, result: { id: 'local' } })
        }
        close() {}
    }
    t.mock.property(globalThis, 'WebSocket', Identity)
    const post = t.mock.method(globalThis, 'fetch', async () => { throw Error('unexpected') })
    const provider = createProvider({ commands, catalog, readFresh: async () => normalizeDevices(f.raw), noteCommand() {} })
    const user = { ...f.actor, trusted: undefined, accessToken: 'mock', accessExpiresAt: Date.now() + 90_000 }
    await assert.rejects(provider(user).setWaterPreset(ha, { volumeMl: 300 }), changed)
    assert.equal(post.mock.callCount(), 0)
    await f.manage('freeze')
    await f.manage('rollback')
    assert.ok(!commands.ownsApproval(scope, pending) && !commands.canIssueApproval(task))
})

test('API rejects stale stamps and non-admin requests before returning inventory or vendor data', async t => {
    const f = setup(t, { realAdmin: true })
    const user = { ...f.actor, trusted: undefined, accessToken: 'mock', accessExpiresAt: Date.now() + 90_000 }
    let admin = false
    class Inventory extends EventTarget {
        constructor() { super(); this.receive({ type: 'auth_required' }) }
        receive(value) { queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(value) }))) }
        send(text) {
            const { type, id } = JSON.parse(text)
            this.receive(type === 'auth' ? { type: 'auth_ok' } :
                { type: 'result', id, success: true, result: [{ id: 'local', is_admin: admin }, ...f.raw][id - 1] })
        }
        close() {}
    }
    t.mock.property(globalThis, 'WebSocket', Inventory)
    const request = (path, input, stamp = 'active') => {
        const req = Readable.from([Buffer.from(JSON.stringify(input ?? {}))])
        req.method = input ? 'POST' : 'GET'
        req.headers = { 'x-dashboard-session': stamp, 'content-type': 'application/json' }
        const response = { writeHead(status) { assert.equal(status, 200) }, end(value) { this.json = JSON.parse(value) } }
        return f.service.route(req, response, user, new URL(path, origin)).then(() => response.json)
    }
    await assert.rejects(request('/api/catalog', null, 'previous'), blocked)
    await assert.rejects(request('/api/catalog'), blocked)
    admin = true
    const result = await request('/api/catalog')
    const { id, version } = result.devices.find(d => d.pilot).pilot
    await assert.rejects(request('/api/catalog', { action: 'compare', id, version, confirmed: true }), blocked)
    await request('/api/catalog', { action: 'compare', id, version, confirmed: true, sessionStamp: 'active' })
    assert.deepEqual(await request('/api/direct'), { devices: [] })
    assert.equal(f.calls.writes, 0)
})
