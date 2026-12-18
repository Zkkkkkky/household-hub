import assert from 'node:assert/strict'
import test from 'node:test'
import { createHomeAssistantDaemon, detectBuiltInAnomaly } from './ha-daemon.mjs'
import { createMemoryStore } from './memory-store.mjs'

class MockDaemonSocket extends EventTarget {
    sent = []
    closed = false

    constructor(url) {
        super()
        this.url = url
        MockDaemonSocket.instances.push(this)
        queueMicrotask(() => this.emit({ type: 'auth_required' }))
    }

    emit(payload) {
        this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(payload) }))
    }

    send(text) {
        const msg = JSON.parse(text)
        this.sent.push(msg)
        if (msg.type === 'auth') {
            this.emit({ type: 'auth_ok' })
        } else if (msg.type === 'subscribe_events') {
            this.emit({ type: 'result', id: msg.id, success: true, result: null })
        } else {
            this.emit({ type: 'result', id: msg.id, success: true, result: [] })
        }
    }

    close() {
        this.closed = true
        this.dispatchEvent(new Event('close'))
    }
}

test('detectBuiltInAnomaly filters noise and catches real state regressions', () => {
    assert.equal(detectBuiltInAnomaly({
        entity_id: 'light.hallway',
        old_state: { state: 'on' },
        new_state: { state: 'unavailable' },
    }), null)
    assert.equal(detectBuiltInAnomaly({
        entity_id: 'humidifier.bedroom',
        old_state: { state: 'unavailable' },
        new_state: { state: 'unavailable' },
    }), null)

    const drop = detectBuiltInAnomaly({
        entity_id: 'vacuum.living',
        old_state: { state: 'docked' },
        new_state: { state: 'unknown', attributes: { friendly_name: '客厅扫地机' } },
    })
    assert.equal(drop.severity, 'warning')
    assert.match(drop.title, /客厅扫地机/)

    const filter = detectBuiltInAnomaly({
        entity_id: 'sensor.philips_filter_life',
        old_state: { state: '15' },
        new_state: { state: '8', attributes: { friendly_name: '五合一滤芯' } },
    })
    assert.equal(filter.severity, 'warning')
    assert.match(filter.title, /8%/)
})

test('HA daemon subscribes read-only, deduplicates alerts, enriches diagnosis, and stops cleanly', async (t) => {
    MockDaemonSocket.instances = []
    t.mock.method(globalThis, 'WebSocket', function mockWs(url) {
        return new MockDaemonSocket(url)
    })

    const store = createMemoryStore(':memory:')
    t.after(() => store.close())

    const received = []
    let diagnosisCalls = 0
    const butler = {
        async runBackgroundDiagnosis({ title }) {
            diagnosisCalls += 1
            return { status: 'ok', summary: `自动排障完成：${title}`, tools: ['diagnose_home_device'] }
        },
    }

    const daemon = createHomeAssistantDaemon({
        token: 'daemon-read-only-token',
        memoryStore: store,
        butler,
        onAlert: (record) => received.push(record),
        cooldownMs: 60_000,
        patrolIntervalMs: 0,
    })
    t.after(() => daemon.stop())

    daemon.start()
    await new Promise((resolve) => setTimeout(resolve, 25))
    assert.equal(daemon.status().state, 'connected')

    const eventWs = MockDaemonSocket.instances[0]
    assert.ok(eventWs.sent.some((msg) => msg.type === 'subscribe_events' && msg.event_type === 'state_changed'))

    const stateEvent = {
        type: 'event',
        event: {
            event_type: 'state_changed',
            data: {
                entity_id: 'vacuum.living',
                old_state: { state: 'docked' },
                new_state: { state: 'unavailable', attributes: { friendly_name: '客厅扫地机器人' } },
            },
        },
    }

    // Emit the same anomaly twice inside cooldown window
    eventWs.emit(stateEvent)
    eventWs.emit(stateEvent)
    await new Promise((resolve) => setTimeout(resolve, 30))

    assert.equal(received.length, 1)
    assert.equal(diagnosisCalls, 1)
    assert.match(received[0].summary, /自动排障完成/)
    assert.equal(store.listPatrolEvents().length, 1)

    daemon.stop()
    assert.equal(daemon.status().state, 'stopped')
})

test('patrol requires both subscription acknowledgement and initial sync, and tracks confirmed updates', async t => {
    MockDaemonSocket.instances = []
    class Controlled extends MockDaemonSocket {
        send(text) {
            const command = JSON.parse(text)
            this.sent.push(command)
            if (command.type === 'auth') return this.emit({ type: 'auth_ok' })
            if (command.type === 'subscribe_events' || command.type === 'get_states') return
            const data = {
                'config/device_registry/list': [{ id: 'a', name: '测试灯' }],
                'config/entity_registry/list': [{ device_id: 'a', entity_id: 'light.test' }],
                get_config: {},
            }
            this.emit({ type: 'result', success: true, id: command.id, result: data[command.type] ?? [] })
        }
    }
    t.mock.method(globalThis, 'WebSocket', function (url) { return new Controlled(url) })
    const readings = []
    const daemon = createHomeAssistantDaemon({
        token: 'read-only', patrolIntervalMs: 0,
        onStateChange(_event, { cachedSnapshot }) { readings.push(cachedSnapshot.devices[0].entities[0].state) },
    })
    t.after(() => daemon.stop())
    daemon.start()
    await new Promise(resolve => setImmediate(resolve))
    const socket = MockDaemonSocket.instances[0]
    assert.equal(daemon.status().state, 'subscribing')
    assert.equal(daemon.status().cachedDevices, 0)
    socket.emit({ type: 'result', id: 1, success: true })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(daemon.status().state, 'syncing')
    const before = { entity_id: 'light.test', state: 'off', last_updated: '2026-01-01T00:00:01Z' }
    const after = { ...before, state: 'on', last_updated: '2026-01-01T00:00:02Z' }
    const changed = { event_type: 'state_changed', data: { entity_id: before.entity_id, old_state: before, new_state: after } }
    socket.emit({ type: 'event', id: 1, event: changed })
    socket.emit({ type: 'result', id: socket.sent.find(cmd => cmd.type === 'get_states').id, success: true, result: [before] })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(daemon.status().state, 'connected')
    assert.equal(daemon.status().cachedDevices, 1)
    assert.ok(daemon.status().lastSyncedAt)
    assert.deepEqual(readings, ['on'])
    socket.emit({ type: 'event', id: 1, event: changed })
    assert.deepEqual(readings, ['on'])
    socket.close()
    assert.equal(daemon.status().state, 'reconnecting')
    assert.equal(daemon.status().cachedDevices, 0)
})

test('denied subscription cannot be mistaken for an active patrol', async t => {
    MockDaemonSocket.instances = []
    class Denied extends MockDaemonSocket {
        send(text) {
            const command = JSON.parse(text)
            if (command.type === 'subscribe_events') return this.emit({ type: 'result', id: command.id, success: false })
            super.send(text)
        }
    }
    t.mock.method(globalThis, 'WebSocket', function (url) { return new Denied(url) })
    const daemon = createHomeAssistantDaemon({ token: 'read-only', patrolIntervalMs: 0 })
    t.after(() => daemon.stop())
    daemon.start()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(daemon.status().state, 'reconnecting')
    assert.equal(daemon.status().lastConnectedAt, null)
    assert.equal(MockDaemonSocket.instances[0].closed, true)
})
