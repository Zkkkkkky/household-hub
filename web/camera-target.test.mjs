import assert from 'node:assert/strict'
import test from 'node:test'
import { selectCameraTarget } from './camera-target.mjs'

function camera(id, name, room, override = {}) {
    return {
        id, name, room, entities: [0, 1].map(index => ({
            id: 'camera.' + id + index, name: 'PROFILE_00' + index, domain: 'camera',
            state: 'idle', visionCamera: true, ...override,
        })),
    }
}

const living = camera('living', '窗边摄像头', '客厅')
const door = camera('door', '玄关摄像头', '玄关')

test('a single device needs no room or stream choice, even with several profiles', () => {
    const unnamed = camera('test', '测试机', '未分配房间')
    for (const message of ['看看家里', '帮我看看摄像头', '查看一下当前的摄像头画面']) {
        assert.deepEqual(selectCameraTarget([unnamed], message), { entityId: 'camera.test0', label: '测试机' })
    }
    for (const message of ['看看视频源 2', '用第二路看看家里', '看摄像头的视频源二']) {
        assert.equal(selectCameraTarget([unnamed], message).entityId, 'camera.test1')
    }
    assert.ok(selectCameraTarget([unnamed], '看看视频源3').answer)
})

test('a camera used as the means of looking is not an extra target', () => {
    const unnamed = camera('test', '测试机', '未分配房间')
    for (const message of [
        '帮我从摄像头看看猫在干嘛', '帮我看看监控画面，猫在哪儿', '帮我看看家里的摄像头',
        '帮我看下现在的监控', '帮我通过摄像头看看猫', '看看从摄像头里能看到什么',
        '看看通过摄像头能看到什么', '看一看用摄像头能拍到猫吗',
    ]) {
        assert.equal(selectCameraTarget([unnamed], message).entityId, 'camera.test0', message)
    }
    for (const message of ['用摄像头看看客厅有没有人', '帮我看看从客厅的摄像头里能看到什么']) {
        assert.equal(selectCameraTarget([living, door], message).entityId, 'camera.living0', message)
    }
    assert.ok(selectCameraTarget([unnamed], '从画室的摄像头看看').answer)
})

test('an ambiguous request yields short, reusable camera choices', () => {
    const devices = [living, door]
    const { entityId, answer, choices } = selectCameraTarget(devices, '帮我看看摄像头')
    assert.equal(entityId, undefined)
    assert.match(answer, /客厅 · 窗边摄像头.*玄关摄像头/)
    assert.ok(choices.includes('客厅') && choices.includes('窗边摄像头') && choices.includes('玄关'))
    for (const choice of choices) assert.ok(selectCameraTarget(devices, choice).entityId)
    for (const message of ['看看客厅有人吗', '看窗边的摄像头', '客厅', '看客厅的']) {
        assert.deepEqual(selectCameraTarget(devices, message), { entityId: 'camera.living0', label: '客厅 · 窗边摄像头' })
    }
    assert.equal(selectCameraTarget(devices, '看看玄关').label, '玄关摄像头')
    const sameRoom = [living, camera('couch', '沙发摄像头', '客厅')]
    assert.ok(!selectCameraTarget(sameRoom, '看客厅').choices.includes('客厅'))
    assert.equal(selectCameraTarget(sameRoom, '用沙发摄像头看看').entityId, 'camera.couch0')
})

test('an unavailable or unknown target never switches to an unrelated camera', () => {
    for (const override of [
        { visionCamera: false }, { state: 'unknown' }, { state: 'off' }, { state: 'unavailable' },
        { state: 'unexpected' }, { id: 'sensor.invalid' },
    ]) {
        const other = camera('other', '花园摄像头', '花园', override)
        assert.ok(selectCameraTarget([other], '看看家里').answer)
        assert.ok(selectCameraTarget([living, other], '看花园的摄像头').answer)
    }
    for (const message of ['看看卧室', '看看画室的摄像头', '查看厨房摄像头', '看客厅沙发摄像头']) {
        assert.ok(selectCameraTarget([living], message).answer)
    }
    const partial = camera('test', '小白', '客厅', { state: 'streaming' })
    partial.entities[0].state = 'unavailable'
    assert.equal(selectCameraTarget([partial], '看看客厅').entityId, 'camera.test1')
    assert.ok(selectCameraTarget([partial], '看视频源1').answer)
})

test('a room with two cameras still needs disambiguation when one is offline', () => {
    const devices = [living, camera('couch', '沙发摄像头', '客厅', { state: 'unavailable' })]
    const { answer, entityId, choices } = selectCameraTarget(devices, '用摄像头看看客厅有没有人')
    assert.equal(entityId, undefined)
    assert.match(answer, /窗边摄像头/)
    assert.ok(!choices.includes('客厅') && !choices.includes('沙发摄像头'))
    assert.ok(choices.includes('窗边摄像头'))
    assert.equal(selectCameraTarget(devices, '窗边摄像头').entityId, 'camera.living0')
    assert.equal(selectCameraTarget(devices, '从沙发摄像头看看').entityId, undefined)
})
