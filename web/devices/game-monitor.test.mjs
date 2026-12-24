import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createGameMonitor, gameSamples } from './game-monitor.mjs'

function setup(t) {
    const db = new DatabaseSync(':memory:')
    t.after(() => db.close())
    const samples = gameSamples(db)
    const target = { revision: 'a', host: 'private', id: 'secret' }
    const ps5 = { current: () => target, refresh: async () => target }
    return { db, samples, target, ps5 }
}

test('today uses local midnight, excludes unknown, sleep and PC suspension, and isolates each binding', t => {
    const { db, samples, target, ps5 } = setup(t)
    const origin = new Date(2026, 1, 10, 0, 0, 0).getTime()
    const now = () => origin + 61 * 60_000
    const monitor = createGameMonitor({ enabled: true, ps5, samples, now })
    for (const offset of [-60, -30, 0, 30, 60, 90]) {
        samples.append(origin + offset * 1000, target.revision, { state: 'on', latencyMs: 2, lossPct: 0 })
    }
    for (const [offset, state] of [[120, 'unknown'], [150, 'on'], [180, 'on'], [210, 'standby'], [240, 'standby']]) {
        samples.append(origin + offset * 1000, target.revision, { state, title: 'private' })
    }
    samples.append(now(), target.revision, { state: 'on', lossPct: 100 })
    const snap = monitor.snapshot(target)
    assert.equal(snap.uptimeMinutes, 2)
    assert.equal(snap.coverageMinutes, 3)
    assert.equal(snap.history.length, 8)
    assert.deepEqual(snap.lastHour, { samples: 3, unknown: 1, lossPct: 33.3, peakMs: 2 })
    assert.doesNotMatch(JSON.stringify(db.prepare('SELECT * FROM ps5_samples').all()), /private|secret/)
    assert.deepEqual(monitor.snapshot({ revision: 'next' }).history, [])
    assert.equal(monitor.snapshot(null).paired, false)
    const later = createGameMonitor({ enabled: true, ps5, samples: gameSamples(db), now })
    assert.deepEqual(later.snapshot(target), snap)
    samples.append(now() + 86400_000, 'other', { state: 'unknown' })
    assert.equal(db.prepare('SELECT count(*) AS n FROM ps5_samples').get().n, 1)
})

test('an overlap, abort, unpair or changed binding cannot attribute readings to a new console', async t => {
    const { samples, target, ps5 } = setup(t)
    const wait = Promise.withResolvers()
    const probe = t.mock.fn(async () => wait.promise)
    const monitor = createGameMonitor({ enabled: true, samples, ps5, probe })
    const first = monitor.sample()
    await monitor.sample()
    assert.equal(probe.mock.callCount(), 1)
    ps5.current = () => ({ revision: 'changed' })
    wait.resolve({ state: 'on' })
    await first
    assert.deepEqual(monitor.snapshot(target).history, [])
    ps5.current = () => target
    await monitor.sample()
    assert.equal(monitor.snapshot(target).history.length, 1)
    assert.equal(monitor.snapshot(target).uptimeMinutes, null)
    ps5.refresh = async () => null
    await monitor.sample()
    assert.equal(monitor.snapshot(target).history.length, 0)
    monitor.stop()
    await monitor.sample()
    const off = createGameMonitor({ enabled: false, samples, ps5, probe })
    off.start()
    await off.sample()
    assert.equal(probe.mock.callCount(), 2)
})
