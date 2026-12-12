import assert from 'node:assert/strict'
import test from 'node:test'
import { robotVideoBindings } from './robot-video-binding.mjs'

const targets = {
    vacuumId: 'vacuum.bot', cameraId: 'camera.renamed', startId: 'button.begin',
    stopId: 'button.end', sensorId: 'sensor.video',
}
const serial = 'SN-001'
const robot = { id: 'cleaner', name: 'Bot', model: serial }
const camera = { id: 'video', name: 'Other name', serial_number: serial, identifiers: [['ecovacs_live', 'DID']] }
const vacuum = { entity_id: targets.vacuumId, platform: 'household_ecovacs', device_id: robot.id }
const live = [
    [targets.cameraId, 'live_view_camera', 'idle'],
    [targets.startId, 'start_live_view', 'unknown'],
    [targets.stopId, 'stop_live_view', 'unknown'],
    [targets.sensorId, 'live_view_status', 'idle'],
]

function fixture() {
    const states = [{ entity_id: targets.vacuumId, state: 'docked' },
        ...live.map(([entity_id, , state]) => ({ entity_id, state }))]
    const entries = [{ ...vacuum }, ...live.map(([entity_id, suffix]) => ({
        entity_id, device_id: camera.id, config_entry_id: 'account', platform: 'ecovacs_live', unique_id: 'DID_' + suffix,
    }))]
    const devices = [{ ...robot }, { ...camera }]
    return { states, entries, devices, read: () => robotVideoBindings([states, devices, entries, []]).get(robot.id) }
}

test('only a household Ecovacs vacuum can request video setup', () => {
    const setup = robotVideoBindings([[], [robot], [vacuum], []])
    assert.deepEqual(setup.get(robot.id), { vacuumId: targets.vacuumId, status: 'setup' })
    for (const change of [{ platform: 'ecovacs' }, { entity_id: 'vacuum.a,b' }, { disabled_by: 'user' }]) {
        assert.equal(robotVideoBindings([[], [robot], [{ ...vacuum, ...change }], []]).size, 0)
    }
})

test('exact serial match allows renamed entities and never returns serial, DID or credentials', () => {
    const { devices, states, read } = fixture()
    assert.deepEqual(read(), { ...targets, status: 'ready' })
    devices[0] = { ...robot, model: 'model name', serial_number: serial }
    states[0].state = 'idle'
    states[2].state = '2026-12-12T20:30:00+08:00'
    states[4].attributes = { streaming: false, last_error: 'private' }
    for (const state of ['stopped', 'auto_stopped', 'error', 'failed', 'timeout_waiting_video']) {
        states[4].state = state
        assert.deepEqual(read(), { ...targets, status: 'ready' })
    }
})

test('matching never falls back to nicknames, partial serials, duplicate devices or a single camera', () => {
    for (const change of [
        ({ devices }) => { devices[1] = { ...camera, name: robot.name, serial_number: 'sn-001' } },
        ({ devices }) => { devices[1] = { ...camera, name: robot.name, model: serial, serial_number: null } },
        ({ devices }) => { devices[0].serial_number = serial + '2' },
        ({ devices }) => { devices.push({ ...camera, id: 'other' }) },
        ({ devices }) => { devices[1].config_entries = ['another-account'] },
        ({ devices }) => { devices[1].identifiers = [['ecovacs_live', 'another-device']] },
        ({ devices, entries }) => {
            devices.push({ ...robot, id: 'other' })
            entries.push({ ...vacuum, entity_id: 'vacuum.other', device_id: 'other' })
        },
        ({ entries }) => { entries.push({ ...vacuum, entity_id: 'vacuum.other' }) },
    ]) {
        const data = fixture()
        change(data)
        assert.deepEqual(data.read(), { vacuumId: targets.vacuumId, status: 'unmatched' })
    }
})

test('every video role must belong to the same camera, account, device and integration', () => {
    for (const change of [
        { device_id: 'other' }, { config_entry_id: 'other' }, { platform: 'onvif' }, { config_entry_id: null },
        { disabled_by: 'user' }, { unique_id: 'OTHER_start_live_view' }, { unique_id: 'DID_reset' },
        { entity_id: 'switch.begin' }, { entity_id: 'button.begin,button.reset' }, { entity_id: 'button.end' },
    ]) {
        const { entries, read } = fixture()
        Object.assign(entries[2], change)
        assert.deepEqual(read(), { vacuumId: targets.vacuumId, status: 'unmatched' })
    }
    const { entries, read } = fixture()
    const sensor = entries.pop()
    assert.equal(read().status, 'unmatched')
    entries.push(sensor, { ...sensor, entity_id: 'sensor.duplicate' })
    assert.equal(read().status, 'unmatched')
})

test('missing, stale or unavailable state blocks video even for start and stop buttons', () => {
    for (let i = 0; i < 5; i++) {
        const { states, read } = fixture()
        const original = states[i]
        states[i] = { ...original, attributes: { restored: true } }
        assert.equal(read().status, 'unavailable')
        states[i] = { ...original, state: 'unavailable' }
        assert.equal(read().status, 'unavailable')
        states.splice(i, 1)
        assert.equal(read().status, 'unavailable')
    }
    for (const [index, state] of [[0, 'unknown'], [0, 'error'], [1, 'off'], [1, 'unknown'], [4, 'unknown'], [4, 'future']]) {
        const { states, read } = fixture()
        states[index].state = state
        assert.equal(read().status, 'unavailable')
    }
})

test('another session or active cleaning blocks start and retains the matched targets', () => {
    for (const [index, state] of [
        [0, 'cleaning'], [0, 'paused'], [0, 'returning'], [1, 'streaming'],
        [4, 'requesting_session'], [4, 'connecting'], [4, 'video_received'],
    ]) {
        const { states, read } = fixture()
        states[index].state = state
        assert.deepEqual(read(), { ...targets, status: 'busy' })
    }
    const { states, read } = fixture()
    states[4].attributes = { streaming: true }
    assert.equal(read().status, 'busy')
    states[4].state = 'video_received'
    assert.equal(read().status, 'busy')
})
