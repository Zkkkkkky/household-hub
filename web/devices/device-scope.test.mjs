import assert from 'node:assert/strict'
import test from 'node:test'
import { scopeDevices } from './device-scope.mjs'
import { createRemotePolicy } from '../remote-policy.mjs'

const camera = id => ({ id, domain: 'camera', state: 'idle', compatibleVideo: true, visionCamera: true })
const sensor = { id: 'sensor.signal', domain: 'sensor', state: 'ok' }
const lamp = { id: 'light.main', domain: 'light', state: 'off', controls: [{ action: 'turn_on' }] }
const snapshot = {
    updatedAt: 'sample', revision: 8,
    devices: [
        { id: 'light', entities: [lamp] },
        { id: 'protected', controlBlocked: true, controlNote: '仅供查看', entities: [sensor] },
        { id: 'video', entities: [camera('camera.one'), camera('camera.two'), sensor],
            cameraSourceGroups: [['camera.one', 'camera.two']], controlBlocked: true },
        { id: 'standalone', entities: [camera('camera.three')] },
        { id: 'robot', robotVideo: { vacuumId: 'vacuum.bot', status: 'ready' },
            entities: [{ id: 'vacuum.bot', domain: 'vacuum', state: 'idle', controls: [{ action: 'start' }] }] },
    ],
    scenes: [{ id: 'scene.home' }], scripts: [{ id: 'script.all' }],
}

function except(...denied) {
    return {
        restricted: denied.length > 0,
        allows(source, id, module) {
            assert.equal(source, 'ha')
            return !denied.includes(id + '.' + module)
        },
    }
}

test('scope excludes hidden devices, removes write controls and closes indirect HA actions without changing the input', () => {
    const original = structuredClone(snapshot)
    const view = scopeDevices(snapshot, except('light.control', 'robot.visible', 'video.visible', 'protected.control'))
    assert.equal(view.revision, 8)
    assert.deepEqual(view.devices.map(device => device.id), ['light', 'protected', 'standalone'])
    assert.equal(view.devices[0].controlBlocked, true)
    assert.deepEqual(view.devices[0].entities[0].controls, [])
    assert.equal(view.devices[0].entities[0].state, 'off')
    assert.equal(view.devices[1].controlNote, '仅供查看')
    assert.deepEqual(view.scenes, [])
    assert.deepEqual(view.scripts, [])
    assert.deepEqual(snapshot, original)
    assert.deepEqual(scopeDevices(snapshot, except()), original)
})

test('preview denial drops camera profiles and robot video, while retaining other visible sensors and permitted motion controls', () => {
    const view = scopeDevices(snapshot, except('standalone.preview', 'video.preview', 'robot.preview'))
    const video = view.devices.find(device => device.id === 'video')
    assert.deepEqual(video.entities, [sensor])
    assert.equal(video.controlBlocked, true)
    assert.doesNotMatch(JSON.stringify(view), /camera\.|cameraSourceGroups|compatibleVideo|visionCamera|robotVideo|standalone/)
    const robot = view.devices.find(device => device.id === 'robot')
    assert.equal(robot.entities[0].controls[0].action, 'start')
})

test('a preview can remain playable without allowing visual analysis or robot commands', () => {
    const view = scopeDevices(snapshot, except('video.vision', 'robot.control'))
    const video = view.devices.find(device => device.id === 'video')
    assert.equal(video.entities[0].compatibleVideo, true)
    assert.ok(video.entities.every(entity => !entity.visionCamera))
    assert.deepEqual(video.cameraSourceGroups, [['camera.one', 'camera.two']])
    const robot = view.devices.find(device => device.id === 'robot')
    assert.equal(robot.robotVideo.vacuumId, 'vacuum.bot')
    assert.deepEqual(robot.entities[0].controls, [])
})

test('account and gateway restrictions only narrow HA visibility, for either projection order', () => {
    const policy = createRemotePolicy({ HOUSEHOLD_REMOTE_MEDIA: 'camera.one,camera.three,vacuum.bot' })
    const grants = except('video.vision', 'standalone.visible', 'robot.preview')
    // When the gateway runs last the camera grouping happens after both
    // projections. Existing groups from a cached view must also be narrowed.
    const ungrouped = structuredClone(snapshot)
    delete ungrouped.devices[2].cameraSourceGroups
    for (const result of [scopeDevices(policy.restrict(snapshot), grants), policy.restrict(scopeDevices(ungrouped, grants))]) {
        assert.equal(result.devices[0].controlBlocked, true)
        assert.doesNotMatch(JSON.stringify(result), /camera\.two|camera\.three|robotVideo|visionCamera|turn_on|scene\.home/)
        assert.equal(result.devices.find(device => device.id === 'video').entities[0].id, 'camera.one')
    }
})
