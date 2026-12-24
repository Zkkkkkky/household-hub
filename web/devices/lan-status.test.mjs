import assert from 'node:assert/strict'
import test from 'node:test'
import { createHouseholdTools } from '../agent.mjs'
import { prepareDeviceControl } from '../dashboard-control.mjs'
import { readLanSettings } from '../lan-settings.mjs'
import { createVoiceAgent } from '../voice-agent.mjs'
import { createLanStatus, withLanStatus } from './lan-status.mjs'

const config = { ps5: true, uuSsid: 'private-test-ssid', gateways: ['192.168.50.1', '192.168.50.2'] }
const rows = [
    { kind: 'ps5', index: 0, status: '待机中', detail: '待机响应', reachable: true, title: 'private-title' },
    { kind: 'uu', index: 0, status: '热点可见', detail: '加速状态未知', reachable: true, signalPct: 68 },
    { kind: 'gateway', index: 0, status: '局域网可达', detail: '宽带状态未知', reachable: true, latencyMs: 1.2 },
]
const current = () => ({ owner: 'member', site: { secure: true }, sessionStamp: 'page', mustEndAt: Date.now() + 60_000 })
const base = async () => ({ devices: [{ id: 'ha', name: '空调', entities: [] }], scenes: [], scripts: [] })
const service = overrides => createLanStatus({ config, member: s => s.owner, probe: async () => rows, ...overrides })

test('a second account can read just its own LAN devices and cannot inherit PS5 controls or pending reads', async () => {
    const actor = current()
    let revision = 0
    const calls = []
    const monitor = service({
        accessFor: () => ({ revision, allows(source, identity, key) {
            return source === 'lan' && identity === 'ps5:discovery' && (revision === 0 || revision === 1 && key === 'visible')
        } }),
        ps5: { current: () => binding, wake: () => calls.push('wake') },
        dispatchPower: (session, id, options, run) => run(),
    })
    const binding = { revision: 'example' }
    const before = monitor.reader(actor)
    assert.equal(typeof before.wake, 'function')
    revision++
    await assert.rejects(before.wake({}), { status: 403 })
    const reader = monitor.reader(actor)
    assert.equal(reader.wake, undefined)
    assert.deepEqual((await reader()).map(d => d.lanStatus.kind), ['ps5'])
    const pending = reader()
    revision++
    await assert.rejects(pending, { status: 403 })
    assert.equal(monitor.reader(actor), undefined)
    assert.deepEqual(calls, [])
})

test('LAN checks opt in per device and accept only bounded SSIDs and distinct private IPv4 targets', () => {
    const defaults = { gameMonitor: false, gamePsn: false }
    assert.deepEqual(readLanSettings({}), { ps5: false, uuSsid: '', gateways: [], ...defaults })
    for (const key of ['HOUSEHOLD_GAME_MONITOR', 'HOUSEHOLD_GAME_PSN']) {
        assert.throws(() => readLanSettings({ [key]: 'yes' }))
    }
    assert.equal(service({ config: readLanSettings({}) }).reader(current()), undefined)
    assert.deepEqual(readLanSettings({ HOUSEHOLD_LAN_PS5: '1', HOUSEHOLD_LAN_UU_SSID: config.uuSsid,
        HOUSEHOLD_LAN_GATEWAYS: config.gateways.join(', ') }), { ...config, ...defaults })
    assert.throws(() => readLanSettings({ HOUSEHOLD_LAN_PS5: 'on' }))
    for (const ssid of ['中'.repeat(11), 'secret\nline', 'abc\0']) {
        assert.throws(() => readLanSettings({ HOUSEHOLD_LAN_UU_SSID: ssid }))
    }
    for (const address of ['1.1.1.1', '127.0.0.1', '169.254.1.1', '::1', '10.1.2.3,10.1.2.3', '172.32.0.1',
        '10.0.0.1 -t', '10.0.0.1,', Array.from({ length: 9 }, (_, i) => '10.0.0.' + (i + 1)).join(',')]) {
        assert.throws(() => readLanSettings({ HOUSEHOLD_LAN_GATEWAYS: address }))
    }
})

test('probes are merged and rate limited, with per-read names, no identifiers and no writes', async t => {
    let now = 0
    let alias
    const probe = t.mock.fn(async () => rows)
    const monitor = service({ now: () => now, probe, lookupName: key => key === 'ps5:discovery' && alias })
    const read = monitor.reader(current())
    const [snapshot, devices] = await Promise.all([withLanStatus(base, read), monitor.reader(current())()])
    assert.equal(probe.mock.callCount(), 1)
    assert.equal(snapshot.devices.length, 5)
    assert.equal(devices.length, 4)
    assert.deepEqual(devices.map(d => d.lanStatus.status), ['待机中', '热点可见', '局域网可达', '暂未确认'])
    assert.equal(devices.at(-1).lanStatus.reachable, null)
    assert.equal(devices[1].lanStatus.signalPct, 68)
    assert.equal(devices[2].lanStatus.latencyMs, 1.2)
    assert.doesNotMatch(JSON.stringify(devices), /private-|192\.168|identity/)
    for (const device of devices) {
        assert.ok(device.controlBlocked && device.entities.every(e => !e.controls.length && e.domain === 'sensor'))
        assert.throws(() => prepareDeviceControl(snapshot, { deviceId: device.id, entityId: device.entities[0].id,
            action: 'turn_on', params: {} }))
    }
    alias = '客厅游戏机'
    now += 2000
    const [renamed] = await read({ force: true })
    assert.equal(renamed.name, alias)
    assert.equal(renamed.originalName, 'PS5')
    assert.equal(probe.mock.callCount(), 1)
    now += 1200
    await read({ force: true })
    now += 16_000
    await read()
    assert.equal(probe.mock.callCount(), 3)
})

test('local and app reads check member, origin, stamp, expiry and permissions again after asynchronous work', async () => {
    const monitor = service()
    for (const site of [{}, { secure: true, remote: true }]) {
        assert.equal(monitor.reader({ ...current(), site }), undefined)
    }
    assert.equal(monitor.reader({ ...current(), owner: null }), undefined)
    assert.ok(monitor.reader({ ...current(), site: { setup: true } }))
    assert.ok(monitor.reader({ ...current(), appSession: true, trusted: {}, isBound: () => true }))
    for (const change of [{ sessionStamp: 'next' }, { permissionVersion: 1 }, { owner: 'other' },
        { site: { remote: true } }, { ended: true }, { memberAllowed: () => false }]) {
        const session = current()
        const gate = Promise.withResolvers()
        const pending = withLanStatus(() => gate.promise, monitor.reader(session))
        await new Promise(resolve => setImmediate(resolve))
        Object.assign(session, change)
        gate.resolve(await base())
        await assert.rejects(pending, e => [401, 403].includes(e.status))
    }
    await assert.rejects(monitor.reader(current())({ signal: AbortSignal.abort() }), { status: 408 })
})

test('HA offline keeps only direct readings, denied inventory cannot fall back and water-only refresh stays isolated', async t => {
    const probe = t.mock.fn(async () => rows)
    const read = service({ probe }).reader(current())
    await withLanStatus(base, read, { philipsOnly: true })
    assert.equal(probe.mock.callCount(), 0)
    const fail = status => async () => { throw Object.assign(new Error(), { status }) }
    const partial = await withLanStatus(fail(503), read)
    assert.ok(partial.haUnavailable && partial.devices.every(d => d.lanStatus))
    const tools = createHouseholdTools({ getDevices: fail(503), readLanStatus: read, recordTool() {} })
    const query = async (name, device) => JSON.parse((await tools.find(tool => tool.name === name)
        .execute('partial', { device })).content[0].text)
    assert.equal((await query('list_home_overview')).haUnavailable, true)
    assert.equal((await query('read_home_device', '加速器')).devices[0].lanStatus.signalPct, 68)
    assert.equal((await query('read_home_device', '空调')).status, 'unavailable')
    assert.equal((await query('diagnose_home_device', '空调')).haUnavailable, true)
    await assert.rejects(withLanStatus(fail(403), read), { status: 403 })
    const failed = await withLanStatus(base, service({ probe: fail(502) }).reader(current()))
    assert.equal(failed.devices[0].id, 'ha')
    assert.ok(failed.devices.slice(1).every(d => d.lanStatus.reachable === null))
})

test('read and diagnostic tools share the same read-only LAN directory without accepting custom probes', async () => {
    const session = current()
    const monitor = service()
    const tools = () => createHouseholdTools({ readLanStatus: monitor.reader(session), getDevices: base, recordTool() {} })
    const find = name => tools().find(t => t.name === name)
    const call = async (name, args = {}) => JSON.parse((await find(name).execute('check', args)).content[0].text)
    assert.equal((await call('read_lan_status', { host: 'other' })).status, 'invalid_params')
    assert.equal((await call('read_home_device', { device: '网关' })).devices.length, 2)
    assert.equal((await call('diagnose_home_device', { device: 'PS5' })).device.lanStatus.status, '待机中')
    assert.equal((await call('list_home_overview')).rooms.find(r => r.room === '游戏与网络').devices.length, 4)
    const retained = find('read_lan_status')
    session.ended = true
    assert.equal(find('read_lan_status'), undefined)
    assert.equal(JSON.parse((await retained.execute('late', {})).content[0].text).status, 'unavailable')
})

test('voice tool consumes measured signal and omits the tool when not authorized', async () => {
    const session = current()
    const monitor = service()
    const agent = createVoiceAgent({
        env: { HOUSEHOLD_AGENT_API_KEY: 'offline' },
        async *stream(model, { messages }) {
            const hasTool = messages[0].toolsAdded.some(tool => tool.name === 'read_lan_status')
            assert.equal(hasTool, !session.ended)
            const last = messages.at(-1)
            if (hasTool && last.role === 'user') {
                yield { type: 'done', message: { role: 'assistant', stopReason: 'toolUse',
                    content: [{ type: 'toolCall', id: 'read', name: 'read_lan_status', arguments: {} }] } }
            } else {
                const text = hasTool ? String(JSON.parse(last.content[0].text).devices[1].signalPct) : '不可用'
                yield { type: 'done', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text }] } }
            }
        },
    })
    const ask = () => agent.answer({ text: '加速器信号怎么样？', history: [], check() {}, send() {},
        readLanStatus: monitor.reader(session) })
    assert.equal(await ask(), '68')
    session.ended = true
    assert.equal(await ask(), '不可用')
})

test('remote opt-in is per binding, only exposes PS5, never probes the main LAN and drains stale calls on revoke', async t => {
    const session = { ...current(), site: { secure: true, remote: true }, isBound: () => true, idleUntil: Date.now() + 60_000 }
    let binding = { remote: false, revision: 'private' }
    const probe = t.mock.fn(async () => [{ ...rows[0], canWake: true }, ...rows.slice(1)])
    const wake = t.mock.fn(async () => ({ status: 'updated' }))
    const monitor = service({ probe, ps5: { current: () => binding, wake },
        dispatchPower: async (user, id, args, run) => run() })
    assert.equal(monitor.reader(session), undefined)
    assert.ok(monitor.reader(current()).wake)
    binding = { remote: true, revision: 'public' }
    const reader = monitor.reader(session)
    assert.equal((await reader()).length, 1)
    assert.equal((await reader())[0].lanStatus.canWake, true)
    assert.deepEqual(probe.mock.calls[0].arguments[0], { ps5: true, uuSsid: '', gateways: [] })
    const tools = createHouseholdTools({ readLanStatus: reader, recordTool() {}, currentMessage: () => '打开主机', state: {} })
    assert.ok(!tools.some(tool => tool.name === 'read_lan_status'))
    const call = async args => JSON.parse((await tools.find(tool => tool.name === 'wake_ps5').execute('wake', args)).content[0].text)
    assert.equal((await call({ host: 'arbitrary' })).status, 'invalid_params')
    assert.equal((await call({})).status, 'updated')
    assert.equal((await call({})).status, 'already_requested')
    await reader()
    assert.equal(probe.mock.callCount(), 2)
    binding = null
    await assert.rejects(reader.wake(), { status: 403 })
    assert.equal(monitor.reader(session), undefined)
    assert.equal(wake.mock.callCount(), 1)
})

test('voice uses the shared PS5 operation only for a single control request with a matching grant', async t => {
    const wake = t.mock.fn(async () => ({ status: 'updated', message: '已核对开机' }))
    const reader = Object.assign(async () => [], { wake })
    const agent = createVoiceAgent({
        env: { HOUSEHOLD_AGENT_API_KEY: 'offline' },
        async *stream(model, { messages }) {
            const last = messages.at(-1)
            const call = { type: 'toolCall', id: 'ps5', name: 'wake_ps5', arguments: {} }
            const query = last.role === 'user'
            yield { type: 'done', message: { role: 'assistant', stopReason: query ? 'toolUse' : 'stop',
                content: query ? [call] : [{ type: 'text', text: JSON.parse(last.content[0].text).status }] } }
        },
    })
    const ask = (text, toolPolicy) => agent.answer({ text, history: [], check() {}, send() {},
        signal: new AbortController().signal, readLanStatus: reader, toolPolicy })
    assert.equal(await ask('唤醒一下游戏机', new Set()), 'unsupported')
    assert.equal(await ask('先不要打开游戏机'), 'not_requested')
    assert.equal(await ask('帮我唤醒客厅的游戏机'), 'updated')
    assert.equal(wake.mock.callCount(), 1)
    assert.equal(wake.mock.calls[0].arguments[0].source, 'omni')
})
