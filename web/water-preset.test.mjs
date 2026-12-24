import assert from 'node:assert/strict'
import test from 'node:test'
import { agentStatus, buildHomeOverview, chat, createHouseholdTools, requestedWaterPreset, waterPresetCandidates } from './agent.mjs'
import { controlMessage, executeVoiceControl } from './omni-control.mjs'

const toolName = 'set_water_dispenser_preset'
const endpoint = 'http://127.0.0.1:19091'
const kitchen = { id: 'kitchen-dispenser', room: '厨房', name: '飞利浦饮水机', model: 'ADD6866', philipsWater: true }
const livingRoom = { ...kitchen, id: 'living-room-dispenser', room: '客厅' }
const unverified = { ...kitchen, id: 'unverified-device', philipsWater: 'true' }
const synced = '2026-12-18T10:30:00Z'
const direct = {
    ...kitchen, id: 'direct-water', philipsDirect: true, waterStatus: '已直连', waterSyncedAt: synced,
    entities: ['累计用水量', '平均 TDS', '预设水温', '预设水量', '净水 TDS', '滤芯寿命'].map((name, i) => ({
        name, domain: 'sensor', state: ['101', '14', '常温', '250', '0', '90'][i],
        attributes: { secret: 'hidden-field' },
        ...(i === 2 && { controls: [{ action: 'set_preset', options: [{ value: 'ambient' }, { value: 55 }] }] }),
    })),
}

function waterTools(t, devices, write) {
    const runtime = {
        state: {}, recordTool() {}, currentMessage: () => '把净水器水温设为常温、水量设为200毫升',
        getDiagnostics: t.mock.fn(() => assert.fail('A direct device must never query HA logs')),
        getDevices: t.mock.fn(async ({ philipsOnly }) => {
            assert.equal(philipsOnly, true)
            return { updatedAt: synced, devices }
        }),
        setWaterDispenserPreset: t.mock.fn(write),
        recordPresetAudit: t.mock.fn(),
    }
    const tools = createHouseholdTools(runtime)
    async function run(name, args = {}) {
        const response = await tools.find(tool => tool.name === name).execute('test', { device: '净水器', ...args })
        return JSON.parse(response.content[0].text)
    }
    return { runtime, run }
}

test('direct reads and diagnostics retain modes, zero and missing timestamps without HA diagnostics or duplicated entities', async t => {
    const devices = [{ ...kitchen, entities: [] }, direct]
    const { runtime, run } = waterTools(t, devices)
    const read = await run('read_home_device')
    assert.equal(read.status, 'ok')
    assert.equal(read.devices.length, 1)
    const [device] = read.devices
    assert.equal(device.philipsDirect, true)
    assert.equal(device.waterStatus, '已直连')
    assert.equal(device.waterSyncedAt, synced)
    assert.deepEqual(device.entities.map(item => item.state), [101, 14, '常温', 250, 0, 90])
    assert.equal(device.entities[2].reportedAt, null)
    assert.deepEqual(device.entities[2].attributes.options, ['ambient', 55])
    assert.doesNotMatch(JSON.stringify(read), /hidden-field/)
    assert.deepEqual((await run('diagnose_home_device')).device, device)
    assert.equal(runtime.getDiagnostics.mock.callCount(), 0)
    const overview = buildHomeOverview({ devices })
    assert.equal(overview.summary.deviceCount, 1)
    assert.equal(overview.rooms[0].devices[0].waterStatus, '已直连')
})

test('unconfigured and expired direct logins point to the local settings and never retry a write', async t => {
    const missing = waterTools(t, [])
    for (const tool of ['read_home_device', 'diagnose_home_device']) {
        const result = await missing.run(tool)
        assert.equal(result.status, 'not_found')
        assert.match(result.message, /管家配置/)
    }
    const { runtime, run } = waterTools(t, [kitchen, direct], async () => ({ status: 'credentials', token: 'hidden-field' }))
    const args = { temperatureMode: 'ambient', volumeMl: 200 }
    const blocked = waterTools(t, [{ ...direct, controlBlocked: true, waterStatus: '授权已失效，请在管家配置中重新登录。' }])
    const disabled = await blocked.run(toolName, args)
    assert.equal(disabled.status, 'unavailable')
    assert.match(controlMessage(disabled), /重新登录/)
    assert.equal(blocked.runtime.setWaterDispenserPreset.mock.callCount(), 0)
    const result = await run(toolName, args)
    assert.equal(result.status, 'credentials')
    assert.match(result.message, /管家配置/)
    assert.doesNotMatch(JSON.stringify(result), /hidden-field/)
    assert.equal((await run(toolName, args)).status, 'already_requested')
    assert.equal(runtime.setWaterDispenserPreset.mock.callCount(), 1)
    assert.deepEqual(runtime.setWaterDispenserPreset.mock.calls[0].arguments.slice(0, 2), [direct, args])
    const audit = runtime.recordPresetAudit.mock.calls[0].arguments[0]
    assert.equal(audit.entityId, direct.id)
    assert.equal(audit.outcomeStatus, 'credentials')
    assert.doesNotMatch(JSON.stringify(audit), /hidden-field/)
})

test('voice selects only the direct water source and reports actual preset readback', async t => {
    const controls = {
        recordAudit: t.mock.fn(),
        setWaterDispenserPreset: t.mock.fn(async () => ({ status: 'updated', observedTemperatureC: 55 })),
    }
    const result = await executeVoiceControl({
        call: { name: toolName, id: 'voice' }, args: { device: '净水器', temperatureC: 55 },
        transcript: '把净水器水温调到五十五度。', controls, signal: new AbortController().signal,
        async getDevices({ philipsOnly }) {
            assert.equal(philipsOnly, true)
            return { devices: [direct] }
        },
    })
    assert.equal(result.status, 'updated')
    assert.equal(result.observedTemperatureC, 55)
    assert.equal(controls.setWaterDispenserPreset.mock.callCount(), 1)
    assert.equal(controls.recordAudit.mock.callCount(), 1)
    assert.match(controlMessage(result), /净水器回读/)
    assert.doesNotMatch(controlMessage(result), /Home Assistant/)
    assert.match(controlMessage({ status: 'credentials', philipsDirect: true }), /管家配置/)
})

test('offline water errors remain distinct from busy and leave one redacted audit record', async t => {
    const { runtime, run } = waterTools(t, [direct], async () => {
        throw Object.assign(new Error('private-vendor-details'), { status: 409, code: 'offline' })
    })
    const result = await run(toolName, { temperatureMode: 'ambient', volumeMl: 200 })
    assert.equal(result.status, 'offline')
    assert.match(result.message, /离线/)
    assert.equal(runtime.recordPresetAudit.mock.callCount(), 1)
    const audit = runtime.recordPresetAudit.mock.calls[0].arguments[0]
    assert.equal(audit.outcomeStatus, 'offline')
    assert.doesNotMatch(JSON.stringify([result, audit]), /private-vendor-details/)
})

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

test('Agent executes the exact preset once and only for a unique authorized target', async (t) => {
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
    assert.equal(agentStatus().agentConfigured, true)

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
