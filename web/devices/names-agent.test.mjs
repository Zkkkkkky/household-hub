import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { prepareDeviceControl } from '../dashboard-control.mjs'
import { normalizeDevices } from '../home-assistant.mjs'
import { executeVoiceControl } from '../omni-control.mjs'
import { createResidentButler } from '../resident-butler.mjs'
import { createDeviceNames, deviceNameKey } from './names.mjs'

const kitchen = 'a'.repeat(32)
const study = 'b'.repeat(32)

function fixture(t) {
    const db = new DatabaseSync(':memory:')
    t.after(() => db.close())
    const names = createDeviceNames(db)
    const states = [{ entity_id: 'switch.one', state: 'on' }, { entity_id: 'switch.two', state: 'off' }]
    const raw = [
        states,
        [{ id: kitchen, area_id: 'a', name: '冰箱' }, { id: study, area_id: 'b', name: '排插' }],
        [{ entity_id: 'switch.one', device_id: kitchen, name: '电源' },
            { entity_id: 'switch.two', device_id: study, name: '电源' }],
        [{ area_id: 'a', name: '厨房' }, { area_id: 'b', name: '书房' }],
    ]
    for (const id of [kitchen, study]) names.set(deviceNameKey('ha', id), '小方块')
    return { names, states, getDevices: async () => names.project(normalizeDevices(raw, false, true)) }
}

test('the resident agent clarifies duplicate display names and reads the selected room on a follow-up', async t => {
    const { getDevices } = fixture(t)
    t.mock.property(process, 'env', {
        HOUSEHOLD_AGENT_BASE_URL: 'http://127.0.0.1:19191', HOUSEHOLD_AGENT_API_KEY: 'offline-test',
    })
    const results = []
    t.mock.method(globalThis, 'fetch', async (_, { body }) => {
        const { messages, tools } = JSON.parse(body)
        const last = messages.at(-1)
        let delta
        if (last.role === 'tool') {
            const result = JSON.parse(last.content)
            results.push(result)
            if (result.status === 'ambiguous') {
                delta = { content: '你问的是' + result.candidates.map(item => item.room).join('还是') + '的小方块？' }
            } else {
                const [item] = result.devices
                delta = { content: item.room + '的' + item.name + (item.entities[0].state === 'on' ? '开着。' : '关着。') }
            }
        } else {
            const name = 'read_home_device'
            assert.ok(tools.some(tool => tool.function.name === name))
            const previous = messages.find(message => message.role === 'tool')
            const target = previous && JSON.parse(previous.content).candidates.find(item => JSON.stringify(last.content).includes(item.room))
            const args = target ? { room: target.room, device: target.name } : { device: '小方块' }
            delta = { tool_calls: [{ index: 0, id: 'read_' + results.length, type: 'function',
                function: { name, arguments: JSON.stringify(args) } }] }
        }
        const event = { choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? 'tool_calls' : 'stop' }] }
        return new Response('data: ' + JSON.stringify(event) + '\n\ndata: [DONE]\n\n',
            { headers: { 'Content-Type': 'text/event-stream' } })
    })
    const agent = createResidentButler()
    await agent.send({ message: '小方块还开着吗？', getDevices })
    assert.equal(results[0].status, 'ambiguous')
    assert.deepEqual(results[0].candidates.map(item => item.room).sort(), ['书房', '厨房'])
    const reply = await agent.send({ message: '书房那个。', getDevices })
    assert.deepEqual(reply.tools, ['read_home_device'])
    assert.equal(results[1].devices.length, 1)
    assert.equal(reply.answer, '书房的小方块关着。')
})

test('voice and dashboard keep switch confirmations for both source and display names and honor revoked access', async t => {
    const { getDevices, states, names } = fixture(t)
    const controls = { callService: t.mock.fn(), createPendingAction: t.mock.fn(input => input) }
    const turnOff = (room = '') => executeVoiceControl({
        call: { name: 'control_home_device', id: 'switch' }, args: { device: '小方块', room, action: 'turn_off' },
        transcript: '帮我把' + room + '小方块关掉', getDevices, controls, signal: new AbortController().signal,
    })
    assert.equal((await turnOff()).status, 'ambiguous')
    assert.equal(controls.createPendingAction.mock.callCount(), 0)
    const result = await turnOff('厨房')
    assert.equal(result.status, 'pending_confirmation')
    const [action] = controls.createPendingAction.mock.calls[0].arguments[0].actions
    assert.deepEqual([action.deviceId, action.entityId, action.deviceName], [kitchen, 'switch.one', '小方块'])

    names.set(deviceNameKey('ha', study), '路由器')
    const snapshot = await getDevices()
    for (const [deviceId, entityId] of [[kitchen, 'switch.one'], [study, 'switch.two']]) {
        const { control } = prepareDeviceControl(snapshot, { deviceId, entityId, action: 'turn_off', params: {} })
        assert.equal(control.confirm, true)
    }
    states.shift()
    assert.equal((await turnOff('厨房')).status, 'not_found')
    assert.equal(controls.createPendingAction.mock.callCount(), 1)
    assert.equal(controls.callService.mock.callCount(), 0)
})
