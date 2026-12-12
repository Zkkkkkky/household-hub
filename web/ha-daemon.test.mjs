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
