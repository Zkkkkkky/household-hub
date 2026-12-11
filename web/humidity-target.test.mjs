import assert from 'node:assert/strict'
import test from 'node:test'
import { humidityCandidates, requestedHumidity } from './agent.mjs'

const rooms = ['主卧', '客厅']
const snapshot = {
    devices: rooms.map((room) => ({
        name: '米家除湿机',
        room,
        entities: [{ name: '除湿机', domain: 'humidifier', attributes: { device_class: 'dehumidifier' } }],
    })),
}

test('humidity commands require an explicit setting in the current message', () => {
    assert.deepEqual(requestedHumidity('请把主卧的除湿机设为 ５５％。'), { target: '主卧的除湿机', humidity: 55 })
    for (const message of [
        '别把主卧除湿机调到 55%',
        '主卧除湿机的目标湿度是 55% 吗？',
        '我刚才把主卧除湿机调到 55% 了',
        '请解释「把主卧除湿机调到 55%」是什么意思',
        '把主卧除湿机调到 55% 或者 60%',
    ]) {
        assert.equal(requestedHumidity(message), null, message)
    }
})

test('model arguments cannot replace the room named by the user', () => {
    const { target } = requestedHumidity('把主卧除湿机调到 55%')
    const candidates = humidityCandidates(snapshot, target, '客厅', '除湿机')
    assert.equal(candidates.length, 1)
    assert.equal(candidates[0].room, '主卧')
    assert.equal(candidates[0].matchesArguments, false)
})

test('a room supplied only by the model cannot disambiguate two devices', () => {
    const { target } = requestedHumidity('把除湿机调到 55%')
    const candidates = humidityCandidates(snapshot, target, '主卧', '除湿机')
    assert.deepEqual(candidates.map(({ room }) => room), rooms)
})
