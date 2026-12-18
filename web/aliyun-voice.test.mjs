import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { WebSocket } from 'ws'
import { createVoiceCall } from './aliyun-voice.mjs'
import { createMemoryStore } from './memory-store.mjs'
import { createVoiceMemory } from './voice-memory.mjs'
import { defaultPersona } from './persona.mjs'

import { cameraRequest } from './camera-inspection.mjs'

const env = { HOUSEHOLD_AGENT_API_KEY: 'mock-agent', HOUSEHOLD_AGENT_MODEL: 'deepseek-flash', DASHSCOPE_WORKSPACE_ID: 'ws-test', DASHSCOPE_API_KEY: 'offline-key' }
const snapshot = { devices: [{
    name: '湿度计', room: '客厅', entities: [{
        id: 'sensor.humidity', domain: 'sensor', state: '51', unit: '%', attributes: { secret: 'private-data' },
    }],
}] }
const call = command({ room: '客厅' }, 'read_home_device', 'check')

function device(id, name, room, state, attributes = {}) {
    const domain = id.split('.')[0]
    return { id, name, room, entities: [{ id, domain, name, room, state, attributes }] }
}

const home = { devices: [
    device('light.living', '主灯', '客厅', 'off'),
    device('light.bedroom', '主灯', '主卧', 'on'),
    device('switch.router', '路由器插座', '客厅', 'on'),
    device('lock.door', '门锁', '玄关', 'locked'),
    device('humidifier.bedroom', '除湿机', '主卧', 'on', {
        device_class: 'dehumidifier', humidity: 65, min_humidity: 40, max_humidity: 75,
    }),
    { id: 'water', name: '飞利浦饮水机', room: '厨房', philipsWater: true, entities: [] },
], scenes: [{ id: 'scene.awake', name: '起床模式' }] }

function command(args, name = 'control_home_device', callId = 'command') {
    return { type: 'toolCall', id: callId, name, arguments: args }
}

const lamp = command({ room: '客厅', device: '主灯', action: 'turn_on' })
const router = command({ room: '客厅', device: '路由器插座', action: 'turn_off' })
const allLights = command({ device: '灯', action: 'turn_off', batch: true })
const humidity = command({ room: '主卧', device: '除湿机', humidity: 55 }, 'set_home_target_humidity')
const preset = command({ room: '厨房', device: '饮水机', temperatureC: 55 }, 'set_water_dispenser_preset')

class Socket extends EventEmitter {
    readyState = WebSocket.OPEN
    bufferedAmount = 0
    sent = []
    send(data) { this.sent.push(Buffer.isBuffer(data) ? data : JSON.parse(data)) }
    receive(type, payload = {}) { this.emit('message', Buffer.from(JSON.stringify({ type, ...payload })), false) }
    close(code) {
        this.readyState = WebSocket.CLOSED
        this.emit('close', code)
    }
    ping() {}
}

function fixture(t, { config = env, read = async () => snapshot, expiresAt = Date.now() + 60_000, memory,
    cameraFrames, askFrame, inspectCamera, getPersona, voice, toolPolicy, useDriver = false } = {}) {
    const upstream = new Socket()
    const client = new Socket()
    const voices = []
    const connect = t.mock.fn(url => {
        if (url.endsWith('model=qwen3-asr-flash-realtime')) return upstream
        assert.ok(url.endsWith('model=qwen3-tts-flash-realtime'))
        const socket = new Socket()
        voices.push(socket)
        return socket
    })
    const onClose = t.mock.fn()
    const getDevices = t.mock.fn(read)
    const controls = {
        callService: t.mock.fn(async ({ entityId }) => ({
            observed: { entityId, state: 'on', attributes: { secret: 'private-data' } },
        })),
        createPendingAction: t.mock.fn(action => action),
        recordAudit: t.mock.fn(),
        setHumidity: t.mock.fn(async (_entityId, value) => value),
        setWaterDispenserPreset: t.mock.fn(async (_device, preset) => ({
            status: 'updated', observedTemperatureC: preset.temperatureC,
        })),
    }
    const requests = []
    const results = []
    let pending
    const stream = async function* (model, context, options) {
        const { messages } = context
        requests.push({ model, messages, ...options })
        for (const item of messages.slice(messages.findLastIndex(m => m.role === 'assistant') + 1)) {
            if (item.role === 'toolResult') results.push({ id: item.toolCallId, output: item.content[0].text })
        }
        const task = pending = Promise.withResolvers()
        options.signal.addEventListener('abort', () => task.resolve([]), { once: true })
        yield* await task.promise
    }
    function finish(content = [], stopReason = 'toolUse') {
        const parts = typeof content === 'string' ? [{ type: 'text', text: content }] : content
        const message = { role: 'assistant', content: parts, stopReason: typeof content === 'string' ? 'stop' : stopReason }
        assert.ok(pending, 'expected an active text request')
        pending.resolve([{ type: 'done', message }])
        pending = null
    }
    const omni = createVoiceCall({ env: config, connect, getPersona, stream: useDriver ? undefined : stream })
    const scope = {}
    const stop = omni.start(client, {
        getDevices, controls, onClose, expiresAt, memory, cameraFrames, askFrame, inspectCamera, voice, toolPolicy,
        cameraQuestion: text => cameraRequest(scope, text),
    })
    t.after(() => stop())
    function ready() {
        upstream.receive('session.created')
        upstream.receive('session.updated')
    }
    function transcript(text, id = 'u1') {
        upstream.receive('conversation.item.input_audio_transcription.completed', { item_id: id, transcript: text })
    }
    function speak(text, id = 'u1') {
        upstream.receive('input_audio_buffer.speech_started', { item_id: id })
        upstream.receive('input_audio_buffer.speech_stopped', { item_id: id })
        if (text) transcript(text, id)
    }
    async function play(socket = voices.at(-1)) {
        assert.ok(socket, 'expected speech synthesis')
        socket.receive('session.created')
        socket.receive('session.updated')
        socket.receive('response.audio.delta', { delta: 'AQI=' })
        socket.receive('session.finished')
        await setImmediate()
    }
    return { client, upstream, connect, onClose, getDevices, controls, omni, stop, ready, finish, speak, transcript,
        outputs: () => results, requests, voices, play, resolve: events => pending.resolve(events) }
}

test('three separate stages relay PCM and final speech, never commands, model internals or credentials', async t => {
    const { client, upstream, ready, omni, requests, voices, play, resolve } = fixture(t)
    assert.equal(omni.model, 'deepseek-flash')
    assert.equal(omni.defaultVoice, 'Cherry')
    ready()
    const pcm = Buffer.alloc(2560, 65)
    client.emit('message', pcm, true)
    assert.equal(upstream.sent.at(-1).audio, pcm.toString('base64'))
    const item_id = 'u1'
    upstream.receive('input_audio_buffer.speech_started', { item_id })
    upstream.receive('conversation.item.input_audio_transcription.text', { item_id, text: '你', stash: '好' })
    upstream.receive('input_audio_buffer.speech_stopped', { item_id })
    assert.equal(requests.length, 0)
    upstream.receive('conversation.item.input_audio_transcription.completed', { item_id, transcript: '你好。' })
    const { model, messages } = requests[0]
    assert.equal(model.id, 'deepseek-flash')
    assert.equal(messages.at(-1).content, '你好。')
    const tools = messages[0].toolsAdded
    assert.deepEqual(tools.map(tool => tool.name).sort(), [
        'calculate', 'control_home_device', 'get_current_time', 'get_weather', 'list_home_overview', 'read_home_device',
        'set_home_target_humidity', 'set_water_dispenser_preset',
    ])
    assert.equal(tools.find(tool => tool.name === lamp.name).parameters.properties.entityId, undefined)
    resolve([
        { type: 'thinking_delta', delta: 'private-data' },
        { type: 'text_delta', delta: '我在' },
        { type: 'done', message: { stopReason: 'stop', content: [{ type: 'text', text: '我在。' }] } },
    ])
    await setImmediate()
    await play()
    assert.equal(voices[0].sent[1].text, '我在。')
    assert.deepEqual(client.sent.slice(1), [
        { type: 'speech' }, { type: 'transcript', role: 'user', id: 'u1', text: '你好', final: false },
        { type: 'waiting' }, { type: 'transcript', role: 'user', id: 'u1', text: '你好。', final: true },
        { type: 'transcript', role: 'assistant', id: 'reply-u1', text: '我在', final: false },
        { type: 'transcript', role: 'assistant', id: 'reply-u1', text: '我在。', final: true },
        Buffer.from([1, 2]), { type: 'done' },
    ])
    assert.doesNotMatch(JSON.stringify([messages, client.sent, upstream.sent, voices[0].sent]), /private-data|offline-key|mock-agent/)
    assert.doesNotMatch(JSON.stringify(upstream.sent), /你好|小满|我在|tools/)
    assert.doesNotMatch(JSON.stringify(voices[0].sent), /你好|小满|tools/)
})

test('real bridge closes immediately on disconnect, bills no artificial hold, records only anonymous durations', t => {
    const timings = []
    const upstream = new Socket()
    const client = new Socket()
    const finish = t.mock.fn()
    const omni = createVoiceCall({
        env: { ...env, HOUSEHOLD_OMNI_HOLD_SECONDS: '60' }, connect: () => upstream,
    })
    assert.equal(omni.holdRequested, true)
    assert.equal(omni.holdSeconds, 0)
    const stop = omni.start(client, {
        getDevices: async () => snapshot, expiresAt: Date.now() + 60_000, onClose() {},
        memory: { finish }, recordTiming: (...args) => timings.push(args),
    })
    t.after(stop)
    upstream.receive('session.created')
    upstream.receive('session.updated')
    upstream.receive('session.updated')
    client.close()
    stop()
    assert.equal(upstream.readyState, WebSocket.CLOSED)
    assert.equal(finish.mock.callCount(), 1)
    assert.deepEqual(timings.map(([name]) => name), ['omni_provider', 'omni_duration'])
    for (const [, duration, outcome] of timings) {
        assert.ok(Number.isFinite(duration) && duration >= 0)
        assert.equal(outcome, 'ok')
    }
})

test('voice persona stays fixed per call, selected and default voices stay independent', async t => {
    let persona = defaultPersona
    const getPersona = () => persona
    const config = { ...env, HOUSEHOLD_OMNI_VOICE: ' Sunny ' }
    const before = fixture(t, { config, getPersona })
    persona = { ...defaultPersona, name: '团子', soul: '用温暖自然的语气。', greeting: '网页欢迎语', privateNote: 'private-data' }
    const after = fixture(t, { config, getPersona, voice: 'Cherry' })
    for (const ui of [before, after]) {
        ui.ready()
        ui.speak('你好')
        ui.finish('你好')
        await setImmediate()
        await ui.play()
    }
    assert.equal(before.voices[0].sent[0].session.voice, 'Sunny')
    assert.equal(after.voices[0].sent[0].session.voice, 'Cherry')
    assert.match(before.requests[0].messages[0].content, /小满/)
    assert.match(after.requests[0].messages[0].content, /团子/)
    assert.doesNotMatch(after.requests[0].messages[0].content, /网页欢迎语|private-data/)
})

test('missing credentials and invalid workspace or region never attempt a connection', t => {
    for (const patch of [{ HOUSEHOLD_AGENT_API_KEY: '' }, { HOUSEHOLD_AGENT_BASE_URL: 'http://example.org' }, { DASHSCOPE_API_KEY: ' ' }, { DASHSCOPE_REGION: 'other' },
        { DASHSCOPE_WORKSPACE_ID: 'ws.test' }, { DASHSCOPE_WORKSPACE_ID: 'bad/path' }]) {
        const { omni, connect, onClose } = fixture(t, { config: { ...env, ...patch } })
        assert.equal(omni.configured, false)
        assert.equal(connect.mock.callCount(), 0)
        assert.equal(onClose.mock.callCount(), 1)
    }
})

test('barge-in aborts text and synthesis, drops late results and retains only completed text', async t => {
    const { ready, speak, finish, voices, requests, client, play } = fixture(t)
    ready()
    speak('第一句')
    finish('没说完')
    await setImmediate()
    const output = voices[0]
    output.receive('session.created')
    output.receive('session.updated')
    speak('第二句', 'u2')
    assert.equal(output.readyState, WebSocket.CLOSED)
    output.receive('response.audio.delta', { delta: 'AQI=' })
    assert.equal(client.sent.filter(Buffer.isBuffer).length, 0)
    speak('第三句', 'u3')
    assert.ok(requests[1].signal.aborted)
    finish('好的')
    await setImmediate()
    await play()
    speak('第四句', 'u4')
    assert.doesNotMatch(JSON.stringify(requests[3].messages), /第二句/)
    assert.match(JSON.stringify(requests[3].messages), /第一句.*没说完/)
    assert.match(JSON.stringify(requests[3].messages), /第三句.*好的.*第四句/)
})

test('ASR mute discards partial speech and late starts until microphone audio resumes', async t => {
    const { ready, speak, transcript, requests, client, upstream } = fixture(t)
    ready()
    speak()
    client.receive('mute')
    transcript('打开客厅主灯')
    speak('打开客厅主灯', 'late')
    assert.equal(requests.length, 0)
    assert.equal(upstream.sent.at(-1).audio, Buffer.alloc(2560).toString('base64'))
    client.emit('message', Buffer.alloc(2560, 1), true)
    speak('你好', 'next')
    assert.equal(requests.length, 1)
})

test('HA projections stay private, remote tools are restricted, scene execution and malformed requests are denied', async t => {
    const { ready, speak, finish, outputs, requests, controls } = fixture(t, { toolPolicy: new Set(['read_home_device']) })
    ready()
    speak('看看客厅湿度')
    finish([call, lamp, command({}, 'run_home_scene_or_script', 'scene'), { ...call, id: 'bad', argumentsError: 'invalid' }])
    await setImmediate()
    assert.deepEqual(requests[0].messages[0].toolsAdded.map(t => t.name), [call.name])
    const [device, write, scene, invalid] = outputs().map(item => JSON.parse(item.output))
    assert.equal(device.devices[0].entities[0].state, 51)
    assert.doesNotMatch(JSON.stringify(outputs()), /private-data/)
    assert.equal(write.status, 'unsupported')
    assert.equal(scene.status, 'unsupported')
    assert.equal(invalid.status, 'invalid_params')
    assertNoAction(controls, 'remote')
})
test('voice weather validates the city against final ASR and runs with local tools without touching devices', async t => {
    const { ready, speak, finish, transcript, outputs, controls, getDevices, client } = fixture(t)
    const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ results: [] }))
    t.mock.property(process, 'env', { ...process.env, HOUSEHOLD_WEATHER_CITY: '杭州' })
    ready()
    speak()

    await setImmediate()
    assert.equal(fetch.mock.callCount(), 0)
    transcript('查一下上海的天气，告诉我世界时，再帮我算个数')
    finish([
        command({ city: '苏州' }, 'get_weather', 'wrong'),
        command({ city: '上海' }, 'get_weather', 'requested'),
        command({ timezone: 'UTC' }, 'get_current_time', 'clock'),
        command({ expression: '(1.2+3.8)*4' }, 'calculate', 'calc'),
    ])
    await setImmediate()
    assert.deepEqual(fetch.mock.calls.map(call => call.arguments[0].searchParams.get('name')), ['上海', '上海市'])
    const [wrong, requested, clock, calc] = outputs().map(item => JSON.parse(item.output))
    assert.equal(wrong.status, 'not_requested')
    assert.equal(requested.status, 'not_found')
    assert.equal(clock.timezone, 'UTC')
    assert.equal(calc.result, '20')
    assert.ok(client.sent.some(event => event.type === 'lookup' && event.tool === 'get_weather'))
    assert.equal(getDevices.mock.callCount(), 0)
    assertNoAction(controls, 'daily tools')
})

test('interrupting the default-city forecast cancels the external request and discards late results', async t => {
    const { ready, speak, finish, outputs } = fixture(t)
    t.mock.property(process, 'env', { ...process.env, HOUSEHOLD_WEATHER_CITY: '杭州' })
    const fetch = t.mock.method(globalThis, 'fetch', async (_url, { signal }) => {
        await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
        signal.throwIfAborted()
    })
    ready()
    speak('明天出门要带伞吗')
    finish([command({}, 'get_weather')])
    await setImmediate()
    const [url, { signal }] = fetch.mock.calls[0].arguments
    assert.equal(url.searchParams.get('name'), '杭州')
    speak('等一下', 'u2')
    await setImmediate()
    assert.ok(signal.aborted)
    assert.deepEqual(outputs(), [])
})

test('interruption and hangup abort lookups and discard even successful late replies', async t => {
    for (const interrupt of [true, false]) {
        const pending = Promise.withResolvers()
        const { client, upstream, ready, speak, finish, getDevices } = fixture(t, { read: () => pending.promise })
        ready()

        speak('查询客厅湿度')
        finish([call])
        await setImmediate()
        const [{ signal }] = getDevices.mock.calls[0].arguments
        assert.equal(signal.aborted, false)
        if (interrupt) upstream.receive('input_audio_buffer.speech_started', { item_id: 'next' })
        else client.close(1000)
        assert.ok(signal.aborted)
        pending.resolve(snapshot)
        await setImmediate()
        assert.deepEqual(upstream.sent.map(item => item.type), ['session.update'])
    }
})

function conversation(t, read = async () => home) {
    const session = fixture(t, { read })
    session.ready()
    return session
}

function assertNoAction(controls, scenario) {
    for (const name of ['callService', 'createPendingAction', 'setHumidity', 'setWaterDispenserPreset']) {
        assert.equal(controls[name].mock.callCount(), 0, scenario + ': ' + name)
    }
}

function humidityAppliance(id, room, deviceClass = 'dehumidifier') {
    const name = deviceClass === 'dehumidifier' ? '智能除湿机' : '智能加湿器'
    const item = device('humidifier.' + id, name, room, 'on', { device_class: deviceClass })
    item.entities.push(
        { id: 'switch.' + id + '_child_lock', name: '童锁', domain: 'switch', state: 'on', controls: [{ confirm: true }] },
        { id: 'switch.' + id + '_buzzer', name: '提示音', domain: 'switch', state: 'on' },
        { id: 'light.' + id + '_led', name: '指示灯', domain: 'light', state: 'on' },
    )
    return item
}

test('The voice agent turns off the dehumidifier itself, not the humidifier or auxiliary switches', async t => {
    const devices = [humidityAppliance('dry', '书房'), humidityAppliance('wet', '书房', 'humidifier')]
    for (const [transcript, args] of [
        ['关除湿机。', { device: '除湿机' }],
        ['帮我把除湿机关了吧。', { device: '除湿机', domain: 'humidifier' }],
        ['关闭书房的除湿机。', { room: '书房', device: '除湿机', domain: 'dehumidifier' }],
        ['关一下除湿机。', { device: '除湿机', domain: 'switch' }],
        ['把书房的除湿机给关了。', { room: '书房', domain: 'humidifier' }],
    ]) {
        const { speak, finish, controls, outputs } = conversation(t, async () => ({ devices }))
        controls.callService.mock.mockImplementation(async () => ({ observed: { state: 'off' } }))
        speak(transcript)
        finish([command({ ...args, action: 'turn_off' })])
        await setImmediate()
        assert.deepEqual(controls.callService.mock.calls.map(c => c.arguments[0]), [
            { domain: 'humidifier', service: 'turn_off', entityId: 'humidifier.dry', data: {} },
        ], transcript)
        assert.equal(controls.createPendingAction.mock.callCount(), 0)
        assert.equal(JSON.parse(outputs()[0].output).status, 'updated')
    }
})

test('two actual dehumidifiers still need a room, and reports or accessory commands never power off the machine', async t => {
    const devices = [humidityAppliance('left', '书房'), humidityAppliance('right', '卧室')]
    for (const [text, room, status] of [
        ['关除湿机。', undefined, 'ambiguous'],
        ['我把书房的除湿机关了。', '书房', 'not_requested'],
        ['书房的除湿机关了。', '书房', 'not_requested'],
        ['别把书房除湿机关了。', '书房', 'not_requested'],
        ['关掉书房除湿机的提示音。', '书房', 'target_mismatch'],
    ]) {
        const { speak, finish, controls, outputs } = conversation(t, async () => ({ devices }))
        speak(text)
        finish([command({ room, device: '除湿机', action: 'turn_off' })])
        await setImmediate()
        assertNoAction(controls, text)
        assert.equal(JSON.parse(outputs()[0].output).status, status, text)
    }
})

test('a spoken command waits for the matching final ASR result and completed response, then writes once', async t => {
    const { upstream, speak, transcript, finish, controls, outputs } = conversation(t)
    speak()
    upstream.receive('conversation.item.input_audio_transcription.text', { item_id: 'u1', text: '打开客厅主灯' })
    await setImmediate()
    assertNoAction(controls, 'partial transcript')
    transcript('打开客厅主灯', 'earlier')
    await setImmediate()
    assertNoAction(controls, 'wrong user item')
    transcript('打开客厅主灯。')
    finish([lamp])
    await setImmediate()
    assert.equal(controls.callService.mock.callCount(), 1)
    assert.deepEqual(controls.callService.mock.calls[0].arguments[0], {
        domain: 'light', service: 'turn_on', entityId: 'light.living', data: {},
    })
    assert.equal(controls.recordAudit.mock.callCount(), 1)
    assert.equal(controls.createPendingAction.mock.callCount(), 0)
    assert.equal(outputs().length, 1)
    assert.equal(JSON.parse(outputs()[0].output).observed.state, 'on')
    assert.doesNotMatch(outputs()[0].output, /private-data/)


    // A retry under a new function ID is still the same spoken command.
    transcript('打开客厅主灯。')
    finish([{ ...lamp, id: 'retry' }])
    await setImmediate()
    assert.equal(controls.callService.mock.callCount(), 1)
    assert.equal(controls.createPendingAction.mock.callCount(), 0)
})

test('unrequested, ambiguous, opposite, wrong-target and high-risk calls never write or queue', async t => {
    for (const [text, tool] of [
        ['不要打开客厅主灯。', lamp],
        ['不打开客厅主灯。', lamp],
        ['客厅主灯已经打开了。', lamp],
        ['如果有人回家，就打开客厅主灯。', lamp],
        ['客厅主灯开着吗？', lamp],
        ['客厅现在湿度多少？', lamp],
        ['关闭客厅主灯。', lamp],
        ['打开主卧主灯。', lamp],
        ['打开客厅落地灯。', command({ room: '客厅', device: '灯', action: 'turn_on' })],
        ['关闭客厅的灯。', allLights],
        ['打开客厅主灯。', command({ entityId: 'light.living', action: 'turn_on' })],
        ['打开客厅主灯。', command({ room: '客厅', device: '主灯', action: 'turn_on', params: { brightness_pct: 30 } })],
        ['打开主灯。', command({ device: '主灯', action: 'turn_on' })],
        ['打开玄关门锁。', command({ device: '门锁', domain: 'lock', action: 'unlock' })],
        ['执行起床模式。', command({ name: '起床模式' }, 'run_home_scene_or_script')],
        ['把主卧除湿机调到60%。', humidity],
        ['把厨房饮水机的水温设为60度。', preset],
    ]) {
        const { speak, finish, controls } = conversation(t)
        speak(text)
        finish([tool])
        await setImmediate()
        assertNoAction(controls, text)
    }
})


test('partial, duplicate, interrupted, muted, failed and expired speech cannot authorize a write', async t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] })
    for (const scenario of ['missing', 'speaking', 'wrong-stop', 'interrupted', 'failed', 'timeout', 'muted', 'expiry', 'hangup']) {
        const { client, upstream, ready, transcript, controls, requests } = fixture(t, {
            read: async () => home, expiresAt: Date.now() + (scenario === 'expiry' ? 500 : 60_000),
        })
        ready()
        if (scenario !== 'missing') upstream.receive('input_audio_buffer.speech_started', { item_id: 'u1' })
        if (scenario !== 'speaking') upstream.receive('input_audio_buffer.speech_stopped', { item_id: scenario === 'wrong-stop' ? 'u2' : 'u1' })
        if (scenario === 'failed') upstream.receive('conversation.item.input_audio_transcription.failed', { item_id: 'u1' })
        if (scenario === 'interrupted') upstream.receive('input_audio_buffer.speech_started', { item_id: 'u2' })
        if (scenario === 'muted') client.receive('mute')
        if (scenario === 'expiry' || scenario === 'timeout') t.mock.timers.tick(5100)
        if (scenario === 'hangup') client.close()
        transcript('打开客厅主灯。')
        transcript('打开客厅主灯。')
        await setImmediate()
        assert.equal(requests.length, 0, scenario)
        assertNoAction(controls, scenario)
    }
})

test('multiple writes, duplicate IDs and incomplete model replies never trigger writes or approvals', async t => {
    for (const [calls, reason] of [[[lamp, { ...lamp, id: 'other' }]], [[lamp, lamp]], [[lamp], 'length'], [[lamp], 'error']]) {
        const { speak, finish, controls } = conversation(t)
        speak('打开客厅主灯。')
        finish(calls, reason)
        await setImmediate()
        assertNoAction(controls, reason)
    }
})

test('sensitive switches and batch actions produce confirmation cards, never direct writes', async t => {
    for (const [text, tool, risk, ids] of [
        ['关闭客厅路由器插座。', router, 'sensitive', ['switch.router']],
        ['关闭全屋的灯。', allLights, 'batch', ['light.bedroom', 'light.living']],
    ]) {
        const { speak, finish, controls, outputs } = conversation(t)
        speak(text)
        finish([tool])
        await setImmediate()
        assert.equal(controls.callService.mock.callCount(), 0)
        assert.equal(controls.createPendingAction.mock.callCount(), 1, text)
        const [pending] = controls.createPendingAction.mock.calls[0].arguments
        assert.equal(pending.riskLevel, risk)
        assert.deepEqual(pending.actions.map(action => action.entityId).sort(), ids)
        assert.ok(pending.actions.every(action => action.service === 'turn_off'))
        const result = JSON.parse(outputs()[0].output)
        assert.equal(result.status, 'pending_confirmation')
        assert.equal(result.targetCount, ids.length)
        assert.equal(outputs()[0].output.includes(pending.id), false)
    }
})

test('specialized controls enforce the spoken values and return the observed presets on successive turns', async t => {
    const { speak, finish, controls, outputs } = conversation(t)
    speak('把主卧除湿机调到百分之五十五。')
    finish([humidity])
    await setImmediate()
    assert.equal(controls.setHumidity.mock.callCount(), 1)
    assert.deepEqual(controls.setHumidity.mock.calls[0].arguments.slice(0, 2), ['humidifier.bedroom', 55])
    assert.equal(JSON.parse(outputs()[0].output).observedHumidity, 55)
    speak('把厨房饮水机的水温设为五十五度。', 'u2')
    finish([{ ...preset, id: 'water' }])
    await setImmediate()
    assert.equal(controls.setWaterDispenserPreset.mock.callCount(), 1)
    const [target, values] = controls.setWaterDispenserPreset.mock.calls[0].arguments
    assert.equal(target.id, 'water')
    assert.deepEqual(values, { temperatureC: 55 })
    assert.equal(JSON.parse(outputs()[1].output).observedTemperatureC, 55)
    assert.equal(controls.callService.mock.callCount(), 0)
})

test('spoken temperature must match the new setpoint and an unmatched readback remains submitted', async t => {
    const climate = device('climate.study', '空调', '书房', 'cool', { temperature: 23 })
    const { speak, finish, controls, client } = conversation(t, async () => ({ devices: [climate] }))
    const adjust = temperature => command({ room: '书房', device: '空调', action: 'set_temperature', params: { temperature } })
    speak('把书房空调从23度调到26度。')
    finish([adjust(23)])
    await setImmediate()
    assertNoAction(controls, 'old temperature')
    speak('请把书房空调调到二十六度。', 'u2')
    finish([{ ...adjust(26), id: 'adjust' }])
    await setImmediate()
    assert.deepEqual(controls.callService.mock.calls[0].arguments[0], {
        domain: 'climate', entityId: 'climate.study', service: 'set_temperature', data: { temperature: 26 },
    })
    assert.equal(client.sent.at(-1).type, 'control_result')
    assert.equal(client.sent.at(-1).status, 'submitted')
})

test('specialized controls cannot operate a protected device or its auxiliary entities', async t => {
    for (const [text, tool] of [['把主卧除湿机调到55%。', humidity], ['把厨房饮水机的水温设为55度。', preset]]) {
        const { speak, finish, controls } = conversation(t, async () => ({
            devices: home.devices.map(item => ({ ...item, controlBlocked: true })),
        }))
        speak(text)
        finish([tool])
        await setImmediate()
        assertNoAction(controls, text)
    }
})

test('a delayed HA snapshot cannot execute or queue a stale command after interruption', async t => {
    for (const [text, tool] of [['打开客厅主灯', lamp], ['关闭客厅路由器插座', router]]) {
        const pending = Promise.withResolvers()
        const { upstream, speak, finish, getDevices, controls } = conversation(t, () => pending.promise)
        speak(text)
        finish([tool])
        await setImmediate()
        assert.equal(getDevices.mock.callCount(), 1)
        upstream.receive('input_audio_buffer.speech_started', { item_id: 'u2' })
        pending.resolve(home)
        await setImmediate()
        assertNoAction(controls, text)
    }
})

test('an interrupted action cannot inject its delayed readback into the next turn', async t => {
    const { client, upstream, speak, finish, controls, outputs } = conversation(t)
    const action = Promise.withResolvers()
    controls.callService.mock.mockImplementation(() => action.promise)
    speak('打开客厅主灯。')
    finish([lamp])
    await setImmediate()
    assert.equal(controls.callService.mock.callCount(), 1)
    const [, { signal }] = controls.callService.mock.calls[0].arguments
    upstream.receive('input_audio_buffer.speech_started', { item_id: 'u2' })
    assert.ok(signal.aborted)
    action.resolve({ observed: { entityId: 'light.living', state: 'on' } })
    await setImmediate()
    assert.equal(client.sent.at(-1).type, 'speech')
    assert.deepEqual(outputs(), [])
})

test('the client cannot relay text commands, early packets, malformed frames or excessive backlog', t => {
    for (const mode of ['text', 'early', 'odd', 'backlog']) {
        const { client, upstream, ready, onClose } = fixture(t)
        if (mode !== 'early') ready()
        if (mode === 'text') client.receive('response.create')
        else {
            if (mode === 'backlog') upstream.bufferedAmount = 1024 * 1024
            client.emit('message', Buffer.alloc(mode === 'odd' ? 17 : 2560), true)
        }
        assert.equal(onClose.mock.callCount(), 1)
        assert.ok(upstream.sent.every(event => event.type === 'session.update'))
    }
})

test('provider errors close both sockets once without exposing details', t => {
    for (const failure of ['transport', 'model', 'malformed']) {
        const { client, upstream, ready, stop, onClose } = fixture(t)
        ready()
        const detail = 'offline-key private-data'
        if (failure === 'transport') upstream.emit('error', new Error(detail))
        else if (failure === 'model') upstream.receive('error', { error: { message: detail } })
        else upstream.emit('message', Buffer.from(detail))
        stop()
        assert.equal(onClose.mock.callCount(), 1)
        assert.equal(client.readyState, WebSocket.CLOSED)
        assert.equal(upstream.readyState, WebSocket.CLOSED)
        assert.equal(client.sent.at(-1).type, 'error')
        assert.doesNotMatch(JSON.stringify(client.sent), /offline-key|private-data/)
    }
})

test('dashboard session expiry stops an active call with the login-expired close code', t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] })
    const { client, ready, onClose } = fixture(t, { expiresAt: Date.now() + 500 })
    const closed = t.mock.fn()
    client.on('close', closed)
    ready()
    t.mock.timers.tick(500)
    // Earlier errors cause the browser to hang up before it can see the expiry code.
    assert.deepEqual(client.sent, [{ type: 'ready' }])
    assert.equal(closed.mock.calls[0].arguments[0], 4001)
    assert.equal(onClose.mock.callCount(), 1)
})

const preference = { key: '饮水温度', value: '我喜欢喝温水' }
const spoken = '请记住，我喜欢喝温水。'
const remember = command(preference, 'remember_household_fact', 'save')
const recall = command({ query: '饮水', owner: 'member:spoof', includePending: true }, 'recall_household_memory', 'read')

function memoryFixture(t) {
    return {
        context: '从文字对话接续。已确认的偏好为温水。',
        recall: t.mock.fn(() => ({ status: 'ok', memories: [preference] })),
        remember: t.mock.fn(() => ({ status: 'saved' })),
        capture: t.mock.fn(),
        finish: t.mock.fn(),
    }
}

test('shared calls expose only shared recall and send no memory context to ASR', async t => {
    const memory = memoryFixture(t)
    const { upstream, ready, speak, finish, outputs, controls, requests } = fixture(t, {
        memory: { context: memory.context, recall: memory.recall },
    })
    ready()
    speak('我喜欢喝什么水？')
    const { toolsAdded, content } = requests[0].messages[0]
    assert.ok(content.includes(memory.context))
    assert.match(content, /只供参考/)
    assert.match(content, /只读/)
    assert.ok(toolsAdded.some(tool => tool.name === recall.name))
    assert.ok(!toolsAdded.some(tool => tool.name === remember.name))
    assert.doesNotMatch(JSON.stringify(upstream.sent), /偏好|温水/)
    finish([recall, remember])
    await setImmediate()
    assert.deepEqual(memory.recall.mock.calls[0].arguments, [{ query: '饮水' }])
    assert.deepEqual(JSON.parse(outputs()[0].output).memories, [preference])
    assert.equal(JSON.parse(outputs()[1].output).status, 'unsupported')
    assertNoAction(controls, 'recall')
})

test('a memory write requires matching final speech and happens once per utterance', async t => {
    const memory = memoryFixture(t)
    const { ready, speak, transcript, finish, outputs } = fixture(t, { memory })
    ready()
    speak()
    transcript(spoken, 'stale')
    assert.equal(memory.remember.mock.callCount(), 0)
    transcript(spoken)
    finish([remember])
    await setImmediate()
    assert.deepEqual(memory.remember.mock.calls[0].arguments, [spoken, { ...preference, category: 'preference' }])
    assert.equal(JSON.parse(outputs()[0].output).status, 'saved')
    finish([{ ...remember, id: 'retry' }])
    await setImmediate()
    assert.equal(memory.remember.mock.callCount(), 1)
    assert.equal(JSON.parse(outputs()[1].output).status, 'already_requested')
})

test('memory tools reject guesses, questions, negations, credentials and invented values', async t => {
    for (const [text, args] of [
        ['我喜欢喝温水。'], ['不要记住我喜欢喝温水。'], ['他说请记住我喜欢喝温水。'],
        ['请记住我喜欢喝温水吗？'], ['请记住我的密码是123，我喜欢喝温水。'],
        ['请记住我喜欢喝温水还是凉水'], ['记住了我喜欢喝温水'], ['请记住我的偏好', { ...preference, value: '我的偏好' }],
        ['请记住我喜欢喝温水。算了。'], ['请记住，我喜欢喝冰水。'],
        [spoken, { ...preference, key: 'token' }], [spoken, { ...preference, value: '' }],
        [spoken, { ...preference, category: 'untrusted' }],
    ]) {
        const memory = memoryFixture(t)
        const { ready, speak, finish, outputs } = fixture(t, { memory })
        ready()
        speak(text)
        finish([args ? command(args, remember.name) : remember])
        await setImmediate()
        assert.equal(memory.remember.mock.callCount(), 0, text)
        assert.equal(JSON.parse(outputs()[0].output).status, 'not_requested')
    }
})

test('remembering a setpoint cannot also authorize a device operation', async t => {
    const memory = memoryFixture(t)
    const { ready, speak, finish, controls } = fixture(t, { memory, read: async () => home })
    ready()
    speak('请记住把主卧除湿机调到55%。')
    finish([humidity])
    await setImmediate()
    assertNoAction(controls, 'stored setpoint')
    speak('把主卧除湿机调到55%。', 'u2')
    finish([remember, { ...humidity, id: 'command_2' }])
    await setImmediate()
    assertNoAction(controls, 'mixed request')
    assert.equal(memory.remember.mock.callCount(), 0)
})

test('a completed personal call saves natural preferences at hangup without a tool call or review', async t => {
    const store = createMemoryStore(':memory:')
    t.after(() => store.close())
    const { manager } = store
    const member = manager.forMember('member:alice')
    member.manage({ action: 'settings', voiceMemory: true })
    const memory = createVoiceMemory({ manager, member })
    const { ready, speak, finish, play, stop, controls } = fixture(t, { memory })
    ready()
    speak('我平时喜欢喝45度的水。')
    finish('温度刚刚好。')
    await setImmediate()
    await play()
    assert.deepEqual(member.list().memories, [])
    stop()
    assert.match(member.context('我喜欢喝几度的水'), /45度/)
    assert.ok(member.list().memories.every(item => item.status === 'confirmed'))
    assert.deepEqual(createVoiceMemory({ manager }).recall({ query: '饮水' }).memories, [])
    assertNoAction(controls, 'automatic preference')
})


test('TTS error leaves the final text in this call only, and the next spoken turn still works', async t => {
    const memory = memoryFixture(t)
    const { ready, speak, finish, play, voices, client, requests } = fixture(t, { memory })
    ready()
    speak('我平时喜欢温水')
    finish('好的，温水。')
    await setImmediate()
    voices[0].receive('error', { message: 'private-data' })
    await setImmediate()
    assert.equal(client.sent.at(-1).type, 'notice')
    assert.doesNotMatch(JSON.stringify(client.sent), /private-data/)
    assert.equal(memory.capture.mock.callCount(), 0)
    speak('再说一遍', 'u2')
    assert.match(JSON.stringify(requests[1].messages), /好的，温水/)
    finish('是温水。')
    await setImmediate()
    await play()
    assert.equal(client.sent.at(-1).type, 'done')
    assert.deepEqual(memory.capture.mock.calls.map(item => item.arguments[0].text), ['再说一遍', '是温水。'])
})

test('incomplete, sensitive and interrupted turns are never captured as memory', async t => {
    const memory = memoryFixture(t)
    const { ready, speak, finish, play, stop } = fixture(t, { memory })
    ready()
    speak('我喜欢咖啡。')
    finish('收到')
    await setImmediate()
    speak('我的密码是123456。', 'password')
    finish('请勿分享密码。')
    await setImmediate()
    await play()
    speak('没说完', 'partial')
    stop()
    assert.equal(memory.capture.mock.callCount(), 0)
    assert.equal(memory.finish.mock.callCount(), 1)
})

test('lost memory authorization blocks all late text, audio and microphone events', async t => {
    for (const stage of ['handshake', 'audio', 'subtitle', 'microphone', 'verifier-error']) {
        let valid = true
        const memory = memoryFixture(t)
        memory.valid = () => {
            if (!valid && stage === 'verifier-error') throw new Error('private-data')
            return valid
        }
        const { ready, speak, client, upstream, onClose, stop, finish, voices } = fixture(t, { memory })
        if (stage !== 'handshake') {
            ready()
            speak('我的饮水偏好是什么？')
            if (stage === 'audio') {
                finish('温水。')
                await setImmediate()
                voices[0].receive('session.created')
                voices[0].receive('session.updated')
            }
        }
        const received = client.sent.length
        valid = false
        if (stage === 'handshake') ready()
        else if (stage === 'microphone') client.emit('message', Buffer.alloc(2560), true)
        else if (stage === 'audio') voices[0].receive('response.audio.delta', { delta: 'AAAAAA==' })
        else finish('private-data')
        await setImmediate()
        assert.deepEqual(client.sent.slice(received).map(event => event.type), ['error'], stage)
        assert.doesNotMatch(client.sent.at(-1).message, /private-data/)
        assert.equal(upstream.readyState, WebSocket.CLOSED, stage)
        assert.equal(client.readyState, WebSocket.CLOSED, stage)
        stop()
        assert.equal(memory.capture.mock.callCount(), 0, stage)
        assert.equal(memory.finish.mock.callCount(), 1, stage)
        assert.equal(onClose.mock.callCount(), 1, stage)
    }
})

test('authorization lost during ASR, recall or a device read prevents delayed effects and tool results', async t => {
    for (const stage of ['transcript', 'recall', 'control']) {
        let valid = true
        const pending = Promise.withResolvers()
        const memory = memoryFixture(t)
        memory.valid = () => valid
        memory.recall.mock.mockImplementation(() => pending.promise)
        const { ready, speak, finish, transcript, controls, upstream, onClose, getDevices } = fixture(t, {
            memory, read: () => pending.promise,
        })
        ready()
        speak(stage === 'transcript' ? '' : stage === 'recall' ? '我的饮水偏好是什么？' : '打开客厅主灯。')

        if (stage !== 'transcript') finish([stage === 'recall' ? recall : lamp])
        await setImmediate()
        if (stage === 'recall') assert.equal(memory.recall.mock.callCount(), 1)
        if (stage === 'control') assert.equal(getDevices.mock.callCount(), 1)
        const sent = upstream.sent.length
        valid = false
        if (stage === 'transcript') transcript(spoken)
        else pending.resolve(stage === 'recall' ? { memories: [preference] } : home)
        await setImmediate()
        assert.equal(upstream.sent.length, sent, stage)
        assert.equal(memory.remember.mock.callCount(), 0, stage)
        assert.equal(memory.capture.mock.callCount(), 0, stage)
        assert.equal(onClose.mock.callCount(), 1, stage)
        assertNoAction(controls, stage)
    }
})

test('storage failures stay isolated from call playback and cleanup, without disclosing diagnostics', async t => {
    const fail = () => { throw new Error('private-data') }
    const memory = { recall: fail, remember: fail, capture: fail, finish: fail }
    const { ready, speak, finish, upstream, client, outputs, onClose, stop, play } = fixture(t, { memory })
    ready()
    speak(spoken)
    finish([remember, recall])
    await setImmediate()
    assert.deepEqual(outputs().map(entry => JSON.parse(entry.output).status), ['unavailable', 'unavailable'])
    finish('暂时无法操作记忆。')
    await setImmediate()
    await play()
    assert.equal(client.sent.at(-1).type, 'done')
    assert.equal(client.readyState, WebSocket.OPEN)
    assert.doesNotMatch(JSON.stringify([...upstream.sent, ...client.sent]), /private-data/)
    stop()
    assert.equal(onClose.mock.callCount(), 1)
})


test('a stalled model turn is aborted, redacted and recoverable without redialing', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const { client, ready, speak, requests, finish, play } = fixture(t)
    ready()
    speak('你好')
    t.mock.timers.tick(45_000)
    assert.equal(requests[0].signal.aborted, true)
    assert.equal(client.sent.at(-1).type, 'notice')
    speak('重试', 'u2')
    finish('我在')
    await setImmediate()
    await play()
    assert.equal(client.sent.at(-1).type, 'done')
})

function visionFixture(t, options = {}) {
    const cameraFrames = t.mock.fn(() => new PassThrough({ objectMode: true }))
    const askFrame = t.mock.fn(async () => '共享画面里有猫。')
    const session = fixture(t, { cameraFrames, askFrame, ...options })
    t.after(() => {
        for (const source of cameraFrames.mock.calls) source.result.end()
    })
    session.ready()
    function select(entityId = 'camera.entry') {
        session.client.receive('vision', { entityId })
        return cameraFrames.mock.calls.at(-1)?.result
    }
    return { ...session, cameraFrames, askFrame, select }
}

const jpeg = Buffer.from([255, 216, 1, 255, 217])
const cameraQuestion = '帮我看看客厅摄像头，猫在沙发上吗？'
const inspect = command({}, 'inspect_camera', 'look')

test('a direct inspection waits for final ASR and sends only its answer to TTS, never to the text model or memory', async t => {
    const memory = { capture: t.mock.fn() }
    const inspectCamera = t.mock.fn(async () => ({ answer: '沙发上有只猫。', label: 'private-data' }))
    const { speak, transcript, upstream, requests, cameraFrames, voices, play, finish, client } =
        visionFixture(t, { memory, inspectCamera })
    speak()
    upstream.receive('conversation.item.input_audio_transcription.text', { item_id: 'u1', text: cameraQuestion })
    transcript(cameraQuestion, 'other')
    assert.equal(inspectCamera.mock.callCount(), 0)
    transcript(cameraQuestion)
    await setImmediate()
    await play()
    assert.deepEqual(inspectCamera.mock.calls[0].arguments[0], { intent: 'direct', message: cameraQuestion, target: cameraQuestion })
    assert.equal(voices[0].sent[1].text, '沙发上有只猫。')
    assert.equal(cameraFrames.mock.callCount(), 0)
    assert.equal(requests.length, 0)
    speak('你好。', 'u2')
    assert.doesNotMatch(JSON.stringify(requests[0].messages), /沙发上/)
    assert.doesNotMatch(JSON.stringify([upstream.sent, voices[0].sent, client.sent]), /private-data/)
    finish('你好。')
    await setImmediate()
    await play()
    assert.equal(memory.capture.mock.callCount(), 0)
})

test('an ambiguous scene question allows only an isolated inspection with no model-supplied target', async t => {
    const inspectCamera = t.mock.fn(async () => ({ answer: '画面中没有人。' }))
    const { speak, finish, requests, voices, play, controls, getDevices } = visionFixture(t, { inspectCamera })
    for (const [id, text, tools] of [
        ['mixed', '门口有人吗？', [lamp, inspect]], ['forged', '门口有人吗？', [command({ entityId: 'camera.fake' }, inspect.name)]],
        ['negative', '别看摄像头。', [inspect]], ['valid', '门口有人吗？', [inspect]],
    ]) {
        speak(text, id)
        finish(tools)
        await setImmediate()
        await play()
        assert.equal(inspectCamera.mock.callCount(), Number(id === 'valid'), id)
    }
    assert.equal(inspectCamera.mock.calls[0].arguments[0].target, '门口有人吗？')
    assert.equal(voices.at(-1).sent[1].text, '画面中没有人。')
    assert.equal(requests.length, 4)
    assert.equal(controls.callService.mock.callCount(), 0)
    assert.equal(getDevices.mock.callCount(), 0)
})

test('barge-in and hangup abort inspections, and camera errors stay private without ending the call', async t => {
    for (const cause of ['speech', 'hangup', 'failure']) {
        const pending = Promise.withResolvers()
        const inspectCamera = t.mock.fn(() => pending.promise)
        const { speak, stop, client, voices } = visionFixture(t, { inspectCamera })
        speak(cameraQuestion)
        const [, signal] = inspectCamera.mock.calls[0].arguments
        if (cause === 'failure') pending.reject(new Error('private-data'))
        else {
            if (cause === 'speech') speak(null, 'interrupt')
            else stop()
            assert.ok(signal.aborted)
            pending.resolve({ answer: '迟到的画面' })
        }
        await setImmediate()
        assert.equal(voices.length, 0)
        assert.doesNotMatch(JSON.stringify(client.sent), /private-data|迟到的画面/)
        if (cause === 'failure') {
            assert.equal(client.sent.at(-1).type, 'notice')
            assert.equal(client.readyState, WebSocket.OPEN)
        }
    }
})

test('sharing consumes only the latest fresh frame per completed utterance and never enables controls', async t => {
    t.mock.timers.enable({ apis: ['Date'] })
    const { select, cameraFrames, askFrame, speak, transcript, upstream, client, controls, requests, play } = visionFixture(t)
    const first = select()
    const current = select('camera.other')
    assert.ok(cameraFrames.mock.calls[0].arguments[1].aborted)
    current.write(jpeg)
    await setImmediate()
    assert.deepEqual(client.sent.at(-1), { type: 'vision', state: 'active' })
    speak(null, 'u1')
    const next = Buffer.from([255, 216, 2, 255, 217])
    current.write(next)
    first.write(jpeg)
    await setImmediate()
    assert.equal(askFrame.mock.callCount(), 0)
    transcript('打开客厅主灯。')
    await setImmediate()
    await play()
    assert.deepEqual(askFrame.mock.calls[0].arguments.slice(0, 2), ['打开客厅主灯。', next])
    speak('再看一下。', 'reuse')
    await setImmediate()
    await play()
    current.write(jpeg)
    await setImmediate()
    t.mock.timers.tick(1600)
    speak('还有吗？', 'stale')
    await setImmediate()
    await play()
    speak(null, 'stopped')
    select(null)
    transcript('打开客厅主灯。', 'stopped')
    await setImmediate()
    assert.ok(cameraFrames.mock.calls[1].arguments[1].aborted)
    assert.equal(askFrame.mock.callCount(), 1)
    assert.equal(requests.length, 0)
    assert.equal(controls.callService.mock.callCount(), 0)
    assert.doesNotMatch(JSON.stringify(upstream.sent), /image|camera\./)
})

test('forged or premature requests cannot upload images or select an arbitrary source', t => {
    for (const data of [null, {}, { entityId: 'camera../entry' }, { entityId: ['camera.entry'] },
        { entityId: 'light.entry' }, { entityId: 'camera.entry', image: 'fake' }, { type: 'input_image_buffer.append' }]) {
        const cameraFrames = t.mock.fn()
        const { ready, client, onClose } = fixture(t, { cameraFrames, askFrame: t.mock.fn() })
        if (data) ready()
        client.receive('vision', data ?? { entityId: 'camera.entry' })
        assert.equal(onClose.mock.callCount(), 1)
        assert.equal(cameraFrames.mock.callCount(), 0)
    }
})

test('failed, oversized or ended feeds release their source and leave ASR connected', async t => {
    for (const cause of ['failed', 'oversized', 'ended']) {
        const { cameraFrames, client, upstream, select } = visionFixture(t)
        const source = select()
        if (cause === 'failed') source.destroy(new Error('private-data'))
        if (cause === 'oversized') source.write(Buffer.alloc(192 * 1024 + 1))
        if (cause === 'ended') source.end()
        await setImmediate()
        assert.ok(cameraFrames.mock.calls[0].arguments[1].aborted)
        assert.equal(client.sent.at(-1).state, 'error')
        assert.doesNotMatch(JSON.stringify(client.sent), /private-data/)
        client.emit('message', Buffer.alloc(2560), true)
        assert.equal(upstream.sent.at(-1).type, 'input_audio_buffer.append')
    }
})

test('sharing expires after five minutes independently of a healthy call', t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] })
    const { cameraFrames, client, upstream, select } = visionFixture(t, { expiresAt: Date.now() + 600_000 })
    select()
    for (let i = 0; i < 10; i++) {
        client.emit('pong')
        upstream.emit('pong')
        t.mock.timers.tick(30_000)
    }
    assert.ok(cameraFrames.mock.calls[0].arguments[1].aborted)
    assert.equal(client.sent.at(-1).state, 'off')
    assert.equal(client.readyState, WebSocket.OPEN)
})

test('DeepSeek adapter completes an SSE tool round trip, without forwarding reasoning or tool arguments to TTS',
    { timeout: 8000 }, async t => {
        const requests = []
        const spoken = Promise.withResolvers()
        const ui = fixture(t, { useDriver: true, config: { ...env, HOUSEHOLD_AGENT_BASE_URL: 'http://127.0.0.1:19876' } })
        const send = ui.client.send.bind(ui.client)
        ui.client.send = data => {
            send(data)
            const last = ui.client.sent.at(-1)
            if (last.type === 'notice' || (last.role === 'assistant' && last.final)) spoken.resolve(last)
        }
        t.mock.method(globalThis, 'fetch', async (url, options) => {
            assert.equal(url, 'http://127.0.0.1:19876/chat/completions')
            requests.push(JSON.parse(options.body))
            const first = requests.length === 1
            const delta = first ? { tool_calls: [{ index: 0, id: 'read', type: 'function',
                function: { name: 'read_home_device', arguments: '{"room":"客厅"}' } }] } : { content: '湿度百分之五十一。' }
            const event = (delta, finish_reason) => 'data: ' + JSON.stringify({
                choices: [{ index: 0, delta, finish_reason }],
            }) + '\n\n'
            return new Response(event({ reasoning_content: 'private-data' }, null) +
                event(delta, first ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n', {
                headers: { 'Content-Type': 'text/event-stream' },
            })
        })
        ui.ready()
        ui.speak('客厅湿度多少？')
        const reply = await spoken.promise
        assert.equal(reply.text, '湿度百分之五十一。')
        await ui.play()
        assert.equal(requests.length, 2)
        assert.equal(requests[0].thinking.type, 'disabled')
        assert.equal(requests[0].model, env.HOUSEHOLD_AGENT_MODEL)
        assert.equal(requests[1].messages.at(-1).tool_call_id, 'read')
        assert.match(requests[1].messages.at(-1).content, /51/)
        assert.equal(ui.voices[0].sent[1].text, reply.text)
        assert.doesNotMatch(JSON.stringify(ui.voices[0].sent), /private-data|read_home_device/)
        assert.doesNotMatch(JSON.stringify(ui.client.sent), /private-data/)
    })
