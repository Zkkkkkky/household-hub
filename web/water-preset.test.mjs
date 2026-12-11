import assert from 'node:assert/strict'
import test from 'node:test'
import { agentStatus, chat, requestedWaterPreset, waterPresetCandidates } from './agent.mjs'

const toolName = 'set_water_dispenser_preset'
const endpoint = 'http://127.0.0.1:19091'
const kitchen = { id: 'kitchen-dispenser', room: '厨房', name: '飞利浦饮水机', model: 'ADD6866', philipsWater: true }
const livingRoom = { ...kitchen, id: 'living-room-dispenser', room: '客厅' }
const unverified = { ...kitchen, id: 'unverified-device', philipsWater: 'true' }

test('water presets require a direct command with exact units', () => {
    assert.deepEqual(requestedWaterPreset('请把厨房的飞利浦饮水机的水温设为５５度、水量设为200毫升。'), {
        target: '厨房的飞利浦饮水机', temperatureC: 55, volumeMl: 200,
    })
    assert.deepEqual(requestedWaterPreset('麻烦把饮水机水量调成200mL'), { target: '饮水机', volumeMl: 200 })
    assert.deepEqual(requestedWaterPreset('把厨房飞利浦饮水机水温设为常温、水量设为200毫升'), {
        target: '厨房飞利浦饮水机', temperatureMode: 'ambient', volumeMl: 200,
    })
    assert.deepEqual(requestedWaterPreset('把饮水机设为冰水'), { target: '饮水机', temperatureMode: 'ice' })
    for (const message of [
        '不要把饮水机调到55度',
        '如果在家，把饮水机调到55度',
        '解释「把饮水机设为55度」',
        '给我出200毫升水',
        '给我冰水',
        '把饮水机设为55度并放水',
        '把饮水机水量设为55度',
        '把饮水机水温设为55度、水温设为60度',
        '把饮水机水温设为55度、水温设为常温',
        '把饮水机水温设为常温、水温设为冰水',
        '把饮水机设为55度或60度',
    ]) {
        assert.equal(requestedWaterPreset(message), null, message)
    }
})

test('a verified integration and the room in the current message determine eligibility', () => {
    const snapshot = { devices: [kitchen, livingRoom, unverified] }
    const matches = waterPresetCandidates(snapshot, '厨房的饮水机', '客厅', '饮水机')
    assert.deepEqual(matches, [{ item: kitchen, matchesArguments: false }])
    assert.deepEqual(waterPresetCandidates({ devices: [unverified] }, '饮水机'), [])

    const ambiguous = waterPresetCandidates(snapshot, '饮水机', '厨房', '饮水机')
    assert.deepEqual(ambiguous.map(({ item }) => item.id), [kitchen.id, livingRoom.id])
})

function streamCompletion(delta, finishReason) {
    const event = { choices: [{ index: 0, delta, finish_reason: finishReason }] }
    return new Response(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`, {
        headers: { 'Content-Type': 'text/event-stream' },
    })
}

async function runStubbedTurn(t, { message, argumentsList, devices = [kitchen], vendorResult }) {
    const writes = []
    let outcomes
    t.mock.method(globalThis, 'fetch', async (url, options) => {
        assert.equal(url, `${endpoint}/chat/completions`)
        const body = JSON.parse(options.body)
        assert.ok(body.tools.some(({ function: tool }) => tool.name === toolName))
        const toolMessages = body.messages.filter(({ role }) => role === 'tool')
        if (toolMessages.length) {
            outcomes = toolMessages.map(({ content }) => content)
            return streamCompletion({ content: '处理完成。' }, 'stop')
        }
        return streamCompletion({
            tool_calls: argumentsList.map((args, index) => ({
                index,
                id: `call-${index}`,
                type: 'function',
                function: { name: toolName, arguments: JSON.stringify(args) },
            })),
        }, 'tool_calls')
    })

    const reply = await chat({
        message,
        getDevices: async () => ({ devices }),
        setWaterDispenserPreset: async (target, preset) => {
            writes.push({ id: target.id, ...preset })
            return vendorResult
        },
    })
    assert.deepEqual(reply.tools, [toolName])
    return { writes, outcomes: outcomes.map((content) => JSON.parse(content)) }
}

test('DSH executes the exact preset once and only for a unique authorized target', async (t) => {
    const original = {}
    for (const [key, value] of Object.entries({
        HOUSEHOLD_AGENT_BASE_URL: endpoint,
        HOUSEHOLD_AGENT_API_KEY: 'sk-offline-regression',
    })) {
        original[key] = process.env[key]
        process.env[key] = value
    }
    t.after(() => {
        for (const [key, value] of Object.entries(original)) {
            if (value === undefined) delete process.env[key]
            else process.env[key] = value
        }
    })
    if (!agentStatus().agentConfigured) return t.skip('Optional DSH runtime is not installed')

    const temperatureCommand = '把厨房饮水机的水温设为55度'
    const ambientCommand = '把厨房飞利浦饮水机的水温设为常温、水量设为200毫升'
    for (const [label, scenario, expected] of [
        ['negation', { message: '别把厨房饮水机水温设为55度', argumentsList: [{ temperatureC: 55 }] }, 'not_requested'],
        ['physical dispense', { message: '给我出200毫升水', argumentsList: [{ volumeMl: 200 }] }, 'not_requested'],
        ['invented volume', { message: temperatureCommand, argumentsList: [{ temperatureC: 55, volumeMl: 200 }] }, 'not_requested'],
        ['different temperature', { message: temperatureCommand, argumentsList: [{ temperatureC: 60 }] }, 'not_requested'],
        ['invented mode', { message: temperatureCommand, argumentsList: [{ temperatureC: 55, temperatureMode: 'ambient' }] }, 'not_requested'],
        ['different mode', { message: ambientCommand, argumentsList: [{ temperatureMode: 'ice', volumeMl: 200 }] }, 'not_requested'],
        ['different room', { message: temperatureCommand, argumentsList: [{ room: '客厅', temperatureC: 55 }] }, 'target_mismatch'],
        ['unverified device', { message: temperatureCommand, argumentsList: [{ temperatureC: 55 }], devices: [unverified] }, 'not_found'],
        ['ambiguous room', { message: '把饮水机的水温设为55度', argumentsList: [{ room: '厨房', temperatureC: 55 }], devices: [kitchen, livingRoom] }, 'ambiguous'],
    ]) {
        await t.test(label, async (subtest) => {
            const { writes, outcomes } = await runStubbedTurn(subtest, scenario)
            assert.deepEqual(writes, [])
            assert.equal(outcomes[0].status, expected)
        })
    }

    await t.test('one write with device readback preserved as valid JSON', async (subtest) => {
        const request = { room: '厨房', temperatureC: 55 }
        const { writes, outcomes } = await runStubbedTurn(subtest, {
            message: temperatureCommand,
            argumentsList: [request, request],
            vendorResult: { status: 'updated', observedTemperatureC: 55 },
        })
        assert.deepEqual(writes, [{ id: kitchen.id, temperatureC: 55 }])
        assert.equal(outcomes[0].status, 'updated')
        assert.equal(outcomes[0].observedTemperatureC, 55)
        assert.equal(outcomes[1].status, 'already_requested')
    })

    await t.test('a named temperature mode can accompany a volume preset', async (subtest) => {
        const request = { temperatureMode: 'ambient', volumeMl: 200 }
        const { writes, outcomes } = await runStubbedTurn(subtest, {
            message: ambientCommand,
            argumentsList: [request],
            vendorResult: { status: 'updated', observedTemperatureMode: 'ambient', observedVolumeMl: 200 },
        })
        assert.deepEqual(writes, [{ id: kitchen.id, ...request }])
        assert.equal(outcomes[0].status, 'updated')
        assert.equal(outcomes[0].observedTemperatureMode, 'ambient')
        assert.equal(outcomes[0].observedVolumeMl, 200)
    })
})
