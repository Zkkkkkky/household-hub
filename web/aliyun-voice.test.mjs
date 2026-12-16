import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { WebSocket } from 'ws'
import { createOmniRealtime } from './aliyun-voice.mjs'
import { createMemoryStore } from './memory-store.mjs'
import { createVoiceMemory } from './voice-memory.mjs'
import { defaultPersona } from './persona.mjs'

const env = { DASHSCOPE_WORKSPACE_ID: 'ws-test', DASHSCOPE_API_KEY: 'offline-key' }
const snapshot = { devices: [{
    name: '湿度计', room: '客厅', entities: [{
        id: 'sensor.humidity', domain: 'sensor', state: '51', unit: '%', attributes: { secret: 'private-data' },
    }],
}] }
const call = { type: 'function_call', call_id: 'check', name: 'read_home_device', arguments: '{"room":"客厅"}' }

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
    return { type: 'function_call', call_id: callId, name, arguments: JSON.stringify(args) }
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

function fixture(t, { config = env, read = async () => snapshot, expiresAt = Date.now() + 60_000, memory, cameraFrames, inspectCamera } = {}) {
    const upstream = new Socket()
    const client = new Socket()
    const connect = t.mock.fn(() => upstream)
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
    const omni = createOmniRealtime({ env: config, connect })
    const stop = omni.start(client, { getDevices, controls, onClose, expiresAt, memory, cameraFrames, inspectCamera })
    t.after(() => stop())
    function ready(automatic = false) {
        upstream.receive('session.created')
        upstream.receive('session.updated', { session: { turn_detection: { interrupt_response: automatic } } })
    }
    function begin(id = 'r1') { upstream.receive('response.created', { response: { id } }) }
    function finish(output = [], id = 'r1') {
        upstream.receive('response.done', { response: { id, status: 'completed', output } })
    }
    function transcript(text, id = 'u1') {
        upstream.receive('conversation.item.input_audio_transcription.completed', { item_id: id, transcript: text })
    }
    function speak(text, id = 'u1') {
        upstream.receive('input_audio_buffer.speech_started', { item_id: id })
        upstream.receive('input_audio_buffer.speech_stopped', { item_id: id })
        if (text) transcript(text, id)
    }
    function outputs() {
        return upstream.sent.filter(event => event.type === 'conversation.item.create').map(event => event.item)
    }
    return { client, upstream, connect, onClose, getDevices, controls, omni, stop, ready, begin, finish, speak, transcript, outputs }
}

test('Omni authenticates on the server, waits for session.updated and exposes only permitted tools', t => {
    const config = { ...env, DASHSCOPE_REGION: 'ap-southeast-1' }
    const { client, upstream, connect, omni } = fixture(t, { config })
    assert.equal(omni.configured, true)
    assert.equal(omni.defaultVoice, 'Tina')
    const [url, options] = connect.mock.calls[0].arguments
    assert.equal(url, 'wss://ws-test.ap-southeast-1.maas.aliyuncs.com/api-ws/v1/realtime?model=qwen3.8-omni-flash-realtime')
    assert.equal(options.headers.Authorization, 'Bearer offline-key')
    assert.equal(options.followRedirects, false)
    upstream.receive('session.created')
    assert.deepEqual(client.sent, [])
    const [update] = upstream.sent
    assert.equal(update.type, 'session.update')
    const { audio, tools, turn_detection, input_audio_transcription } = update.session
    assert.match(update.session.instructions, /小满/)
    assert.match(update.session.instructions, /俏皮/)
    assert.match(update.session.instructions, /优先回答用户最新的问题/)
    assert.match(update.session.instructions, /查询状态和执行指令时简短回答，闲聊时可以顺着话题多聊几句/)
    assert.equal(audio.input.format.sample_rate, 16000)
    assert.equal(audio.input.format.sample_format, 's16le')
    assert.equal(audio.input.format.channels, 1)
    assert.equal(audio.output.format.sample_rate, 24000)
    assert.equal(audio.output.voice, 'Tina')
    assert.equal(turn_detection.type, 'semantic_vad_ec')
    assert.ok(input_audio_transcription.model)
    assert.deepEqual(tools.map(tool => tool.function.name).sort(), [
        'calculate', 'control_home_device', 'get_current_time', 'get_weather', 'list_home_overview', 'read_home_device',
        'set_home_target_humidity', 'set_water_dispenser_preset',
    ])
    const control = tools.find(tool => tool.function.name === 'control_home_device')
    assert.equal(control.function.parameters.properties.entityId, undefined)
    upstream.receive('session.updated')
    assert.deepEqual(client.sent, [{ type: 'ready' }])
    assert.doesNotMatch(JSON.stringify(update), /offline-key/)
})

test('real bridge closes immediately on disconnect, bills no artificial hold, records only anonymous durations', t => {
    const timings = []
    const upstream = new Socket()
    const client = new Socket()
    const finish = t.mock.fn()
    const omni = createOmniRealtime({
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

test('voice persona is fixed per call, including delayed handshakes, without changing memory or camera permissions', t => {
    let persona = defaultPersona
    const getPersona = t.mock.fn(() => persona)
    const connect = t.mock.fn(() => new Socket())
    const omni = createOmniRealtime({ env, connect, getPersona })
    const options = { getDevices: async () => snapshot, expiresAt: Date.now() + 60_000, onClose() {} }
    const first = omni.start(new Socket(), options)
    t.after(() => first())
    persona = {
        ...defaultPersona, name: '团子', soul: '用温暖自然的语气。',
        greeting: '网页欢迎语', address: '私人称呼', privateNote: 'private-data',
    }
    const second = omni.start(new Socket(), options)
    t.after(() => second())
    const [before, after] = connect.mock.calls.map(({ result: upstream }) => {
        upstream.receive('session.created')
        return upstream.sent[0].session
    })
    assert.equal(getPersona.mock.callCount(), 2)
    assert.match(before.instructions, /小满/)
    assert.doesNotMatch(before.instructions, /团子/)
    assert.match(after.instructions, /团子/)
    assert.match(after.instructions, /用温暖自然的语气/)
    assert.match(after.instructions, /具体语气和长短听用户的/)
    assert.doesNotMatch(after.instructions, /网页欢迎语|私人称呼|private-data|offline-key/)
    assert.ok(after.instructions.indexOf('团子') < after.instructions.indexOf('本轮收到图片时只根据可见内容回答，不调用工具'))
    assert.match(after.instructions, /不能据此操作设备或写入记忆/)
    assert.deepEqual(after.tools, before.tools)
    assert.deepEqual(after.audio, before.audio)
})

test('overlapping calls select voices independently and fall back to the configured voice', t => {
    const connect = t.mock.fn(() => new Socket())
    const omni = createOmniRealtime({ env: { ...env, HOUSEHOLD_OMNI_VOICE: ' VoiceA ' }, connect })
    const options = { getDevices: async () => snapshot, expiresAt: Date.now() + 60_000, onClose() {} }
    for (const selection of [{ voice: 'VoiceB' }, { voice: 'VoiceC' }, {}]) {
        const stop = omni.start(new Socket(), { ...options, ...selection })
        t.after(() => stop())
    }
    // Defer all handshakes so later selections cannot overwrite earlier ones.
    const voices = connect.mock.calls.map(({ result: upstream }) => {
        upstream.receive('session.created')
        return upstream.sent[0].session.audio.output.voice
    })
    assert.deepEqual(voices, ['VoiceB', 'VoiceC', 'VoiceA'])
    assert.equal(omni.defaultVoice, 'VoiceA')
})

test('missing credentials and invalid workspace or region never attempt a connection', t => {
    for (const patch of [{ DASHSCOPE_API_KEY: ' ' }, { DASHSCOPE_REGION: 'other' },
        { DASHSCOPE_WORKSPACE_ID: 'ws.test' }, { DASHSCOPE_WORKSPACE_ID: 'bad/path' }]) {
        const { omni, connect, onClose } = fixture(t, { config: { ...env, ...patch } })
        assert.equal(omni.configured, false)
        assert.equal(connect.mock.callCount(), 0)
        assert.equal(onClose.mock.callCount(), 1)
    }
})

test('PCM is bidirectional and both transcripts carry cumulative and final text', t => {
    const { client, upstream, ready, begin, finish } = fixture(t)
    ready()
    const microphone = Buffer.alloc(2560, 65)
    client.emit('message', microphone, true)
    assert.deepEqual(upstream.sent.at(-1), { type: 'input_audio_buffer.append', audio: microphone.toString('base64') })
    upstream.receive('input_audio_buffer.speech_started', { item_id: 'u1' })
    upstream.receive('input_audio_buffer.speech_stopped', { item_id: 'u1' })
    const user = 'conversation.item.input_audio_transcription.'
    upstream.receive(user + 'delta', { item_id: 'u1', text: '你', stash: '好' })
    upstream.receive(user + 'completed', { item_id: 'u1', transcript: '你好。' })
    begin()
    const output = Buffer.from([0, 128, 255, 127])
    upstream.receive('response.audio.delta', { response_id: 'r1', delta: output.toString('base64') })
    upstream.receive('response.audio_transcript.delta', { response_id: 'r1', delta: '我' })
    upstream.receive('response.audio_transcript.delta', { response_id: 'r1', delta: '在' })
    upstream.receive('response.audio_transcript.done', { response_id: 'r1', transcript: '我在。' })
    finish()
    assert.deepEqual(client.sent.slice(1), [
        { type: 'speech' }, { type: 'waiting' },
        { type: 'transcript', role: 'user', id: 'u1', text: '你好', final: false },
        { type: 'transcript', role: 'user', id: 'u1', text: '你好。', final: true },
        output,
        { type: 'transcript', role: 'assistant', id: 'r1', text: '我', final: false },
        { type: 'transcript', role: 'assistant', id: 'r1', text: '我在', final: false },
        { type: 'transcript', role: 'assistant', id: 'r1', text: '我在。', final: true },
        { type: 'done' },
    ])
})

test('barge-in cancels once when needed and ignores stale PCM, transcripts and tool requests', t => {
    for (const automatic of [false, true]) {
        const { client, upstream, ready, begin, finish, getDevices } = fixture(t)
        ready(automatic)
        begin()
        upstream.receive('input_audio_buffer.speech_started')
        assert.equal(upstream.sent.filter(item => item.type === 'response.cancel').length, automatic ? 0 : 1)
        begin('r2')
        upstream.receive('response.audio.delta', { response_id: 'r1', delta: 'AQI=' })
        upstream.receive('response.audio_transcript.done', { response_id: 'r1', transcript: '已被打断' })
        finish([call])
        upstream.receive('response.audio.delta', { response_id: 'r2', delta: 'AwQ=' })
        assert.deepEqual(client.sent.slice(1), [{ type: 'speech' }, Buffer.from([3, 4])])
        assert.equal(getDevices.mock.callCount(), 0)
    }
})

test('tool calls are deduplicated across events, use HA projections and refuse scene execution', async t => {
    const { upstream, ready, begin, finish, getDevices, controls, outputs } = fixture(t)
    ready()
    begin()
    upstream.receive('response.function_call_arguments.done', {
        response_id: 'r1', name: call.name, call_id: call.call_id, arguments: call.arguments,
    })
    finish([{ ...call, arguments: '' }, { ...call, call_id: 'summary', name: 'list_home_overview', arguments: '{}' },
        command({ name: '起床模式' }, 'run_home_scene_or_script', 'scene'), { ...call, call_id: 'bad', arguments: '[]' }])
    await setImmediate()
    assert.equal(getDevices.mock.callCount(), 2)
    assert.equal(controls.callService.mock.callCount(), 0)
    assert.deepEqual(outputs().map(item => item.call_id), ['check', 'summary', 'scene', 'bad'])
    assert.ok(outputs().every(item => item.type === 'function_call_output'))
    assert.doesNotMatch(JSON.stringify(outputs()), /private-data/)
    const [device, summary, denied, invalid] = outputs().map(item => JSON.parse(item.output))
    assert.equal(device.devices[0].entities[0].state, 51)
    assert.equal(summary.summary.deviceCount, 1)
    assert.equal(denied.status, 'unsupported')
    assert.equal(invalid.status, 'invalid_params')
    assert.deepEqual(upstream.sent.at(-1), { type: 'response.create' })
})

test('voice weather validates the city against final ASR and runs with local tools without touching devices', async t => {
    const { ready, speak, begin, finish, transcript, outputs, controls, getDevices, client } = fixture(t)
    const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ results: [] }))
    t.mock.property(process, 'env', { ...process.env, HOUSEHOLD_WEATHER_CITY: '杭州' })
    ready()
    speak()
    begin()
    finish([
        command({ city: '苏州' }, 'get_weather', 'wrong'),
        command({ city: '上海' }, 'get_weather', 'requested'),
        command({ timezone: 'UTC' }, 'get_current_time', 'clock'),
        command({ expression: '(1.2+3.8)*4' }, 'calculate', 'calc'),
    ])
    await setImmediate()
    assert.equal(fetch.mock.callCount(), 0)
    transcript('查一下上海的天气，告诉我世界时，再帮我算个数')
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
    const { ready, speak, begin, finish, outputs } = fixture(t)
    t.mock.property(process, 'env', { ...process.env, HOUSEHOLD_WEATHER_CITY: '杭州' })
    const fetch = t.mock.method(globalThis, 'fetch', async (_url, { signal }) => {
        await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
        signal.throwIfAborted()
    })
    ready()
    speak('明天出门要带伞吗')
    begin()
    finish([command({}, 'get_weather')])
    await setImmediate()
    const [url, { signal }] = fetch.mock.calls[0].arguments
    assert.equal(url.searchParams.get('name'), '杭州')
    speak('等一下', 'u2')
    await setImmediate()
    assert.ok(signal.aborted)
    assert.deepEqual(outputs(), [])
})

test('incomplete responses never trigger lookups even if function arguments arrived', t => {
    const { client, upstream, ready, begin, getDevices } = fixture(t)
    ready()
    begin()
    upstream.receive('response.function_call_arguments.done', {
        response_id: 'r1', name: call.name, call_id: call.call_id, arguments: call.arguments,
    })
    upstream.receive('response.done', { response: { id: 'r1', status: 'incomplete', output: [call] } })
    assert.equal(getDevices.mock.callCount(), 0)
    assert.deepEqual(client.sent.at(-1), { type: 'done' })
})

test('interruption and hangup abort lookups and discard even successful late replies', async t => {
    for (const interrupt of [true, false]) {
        const pending = Promise.withResolvers()
        const { client, upstream, ready, begin, finish, getDevices } = fixture(t, { read: () => pending.promise })
        ready()
        begin()
        finish([call])
        await setImmediate()
        const [{ signal }] = getDevices.mock.calls[0].arguments
        assert.equal(signal.aborted, false)
        if (interrupt) upstream.receive('input_audio_buffer.speech_started')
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

test('Omni turns off the dehumidifier itself, not the humidifier or auxiliary switches', async t => {
    const devices = [humidityAppliance('dry', '书房'), humidityAppliance('wet', '书房', 'humidifier')]
    for (const [transcript, args] of [
        ['关除湿机。', { device: '除湿机' }],
        ['帮我把除湿机关了吧。', { device: '除湿机', domain: 'humidifier' }],
        ['关闭书房的除湿机。', { room: '书房', device: '除湿机', domain: 'dehumidifier' }],
        ['关一下除湿机。', { device: '除湿机', domain: 'switch' }],
        ['把书房的除湿机给关了。', { room: '书房', domain: 'humidifier' }],
    ]) {
        const { speak, begin, finish, controls, outputs } = conversation(t, async () => ({ devices }))
        controls.callService.mock.mockImplementation(async () => ({ observed: { state: 'off' } }))
        speak(transcript)
        begin()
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
        const { speak, begin, finish, controls, outputs } = conversation(t, async () => ({ devices }))
        speak(text)
        begin()
        finish([command({ room, device: '除湿机', action: 'turn_off' })])
        await setImmediate()
        assertNoAction(controls, text)
        assert.equal(JSON.parse(outputs()[0].output).status, status, text)
    }
})

test('a spoken command waits for the matching final ASR result and completed response, then writes once', async t => {
    const { upstream, speak, transcript, begin, finish, controls, outputs } = conversation(t)
    speak()
    upstream.receive('conversation.item.input_audio_transcription.delta', { item_id: 'u1', text: '打开客厅主灯' })
    begin()
    upstream.receive('response.function_call_arguments.done', {
        response_id: 'r1', name: lamp.name, call_id: lamp.call_id, arguments: lamp.arguments,
    })
    await setImmediate()
    assertNoAction(controls, 'partial arguments')
    finish([lamp])
    transcript('打开客厅主灯', 'earlier')
    await setImmediate()
    assertNoAction(controls, 'wrong user item')
    transcript('打开客厅主灯。')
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
    assert.equal(upstream.sent.at(-1).type, 'response.create')

    // A retry under a new function ID is still the same spoken command.
    transcript('打开客厅主灯。')
    begin('r2')
    finish([{ ...lamp, call_id: 'retry' }], 'r2')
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
        const { speak, begin, finish, controls } = conversation(t)
        speak(text)
        begin()
        finish([tool])
        await setImmediate()
        assertNoAction(controls, text)
    }
})

test('a single utterance cannot authorize several writes or a retry after failed ASR', async t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] })
    for (const scenario of ['multiple', 'failed', 'timeout']) {
        const { upstream, speak, transcript, begin, finish, controls, outputs } = conversation(t)
        speak(scenario === 'multiple' ? '打开客厅主灯。' : undefined)
        begin()
        finish(scenario === 'multiple' ? [lamp, { ...lamp, call_id: 'second' }] : [lamp])
        if (scenario === 'failed') upstream.receive('conversation.item.input_audio_transcription.failed', { item_id: 'u1' })
        if (scenario === 'timeout') t.mock.timers.tick(5000)
        await setImmediate()
        assert.deepEqual(outputs().map(output => output.call_id), scenario === 'multiple' ? ['command', 'second'] : ['command'])
        transcript('打开客厅主灯。')
        begin('r2')
        finish([{ ...lamp, call_id: 'retry' }], 'r2')
        await setImmediate()
        assertNoAction(controls, scenario)
    }
})

test('sensitive switches and batch actions produce confirmation cards, never direct writes', async t => {
    for (const [text, tool, risk, ids] of [
        ['关闭客厅路由器插座。', router, 'sensitive', ['switch.router']],
        ['关闭全屋的灯。', allLights, 'batch', ['light.bedroom', 'light.living']],
    ]) {
        const { speak, begin, finish, controls, outputs } = conversation(t)
        speak(text)
        begin()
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
    const { speak, begin, finish, controls, outputs } = conversation(t)
    speak('把主卧除湿机调到百分之五十五。')
    begin()
    finish([humidity])
    await setImmediate()
    assert.equal(controls.setHumidity.mock.callCount(), 1)
    assert.deepEqual(controls.setHumidity.mock.calls[0].arguments.slice(0, 2), ['humidifier.bedroom', 55])
    assert.equal(JSON.parse(outputs()[0].output).observedHumidity, 55)
    speak('把厨房饮水机的水温设为五十五度。', 'u2')
    begin('r2')
    finish([{ ...preset, call_id: 'water' }], 'r2')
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
    const { speak, begin, finish, controls, client } = conversation(t, async () => ({ devices: [climate] }))
    const adjust = temperature => command({ room: '书房', device: '空调', action: 'set_temperature', params: { temperature } })
    speak('把书房空调从23度调到26度。')
    begin()
    finish([adjust(23)])
    await setImmediate()
    assertNoAction(controls, 'old temperature')
    speak('请把书房空调调到二十六度。', 'u2')
    begin('r2')
    finish([{ ...adjust(26), call_id: 'adjust' }], 'r2')
    await setImmediate()
    assert.deepEqual(controls.callService.mock.calls[0].arguments[0], {
        domain: 'climate', entityId: 'climate.study', service: 'set_temperature', data: { temperature: 26 },
    })
    assert.equal(client.sent.at(-1).type, 'control_result')
    assert.equal(client.sent.at(-1).status, 'submitted')
})

test('specialized controls cannot operate a protected device or its auxiliary entities', async t => {
    for (const [text, tool] of [['把主卧除湿机调到55%。', humidity], ['把厨房饮水机的水温设为55度。', preset]]) {
        const { speak, begin, finish, controls } = conversation(t, async () => ({
            devices: home.devices.map(item => ({ ...item, controlBlocked: true })),
        }))
        speak(text)
        begin()
        finish([tool])
        await setImmediate()
        assertNoAction(controls, text)
    }
})

test('partial speech, interrupted transcription and incomplete responses cannot authorize a write', async t => {
    for (const state of ['no-turn', 'speaking', 'wrong-stop', 'interrupted', 'incomplete', 'hangup']) {
        const { client, upstream, transcript, begin, finish, controls } = conversation(t)
        if (state !== 'no-turn') upstream.receive('input_audio_buffer.speech_started', { item_id: 'u1' })
        if (state !== 'speaking' && state !== 'no-turn') {
            upstream.receive('input_audio_buffer.speech_stopped', { item_id: state === 'wrong-stop' ? 'u2' : 'u1' })
        }
        begin()
        if (state === 'incomplete') {
            transcript('打开客厅主灯')
            upstream.receive('response.function_call_arguments.done', {
                response_id: 'r1', name: lamp.name, call_id: lamp.call_id, arguments: lamp.arguments,
            })
            await setImmediate()
            assertNoAction(controls, 'before response.done')
            upstream.receive('response.done', { response: { id: 'r1', status: 'incomplete', output: [lamp] } })
        } else {
            finish([lamp])
            if (state === 'interrupted') upstream.receive('input_audio_buffer.speech_started', { item_id: 'u2' })
            if (state === 'hangup') client.close(1000)
            transcript('打开客厅主灯')
        }
        await setImmediate()
        assertNoAction(controls, state)
    }
})

test('late ASR completion after session expiry cannot authorize a write', async t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] })
    const { ready, speak, begin, finish, transcript, controls, outputs } = fixture(t, {
        read: async () => home, expiresAt: Date.now() + 500,
    })
    ready()
    speak()
    begin()
    finish([lamp])
    t.mock.timers.tick(500)
    transcript('打开客厅主灯。')
    await setImmediate()
    assertNoAction(controls, 'expired')
    assert.equal(outputs().length, 0)
})

test('a delayed HA snapshot cannot execute or queue a stale command after interruption', async t => {
    for (const [text, tool] of [['打开客厅主灯', lamp], ['关闭客厅路由器插座', router]]) {
        const pending = Promise.withResolvers()
        const { upstream, speak, begin, finish, getDevices, controls } = conversation(t, () => pending.promise)
        speak(text)
        begin()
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
    const { client, upstream, speak, begin, finish, controls, outputs } = conversation(t)
    const action = Promise.withResolvers()
    controls.callService.mock.mockImplementation(() => action.promise)
    speak('打开客厅主灯。')
    begin()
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
    assert.ok(!upstream.sent.some(event => event.type === 'response.create'))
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

function visionFixture(t, options = {}) {
    // No hardware, image decoder or external socket. Keep the fake source writable
    // after cancellation to exercise late frames and provider responses.
    const cameraFrames = t.mock.fn(() => new PassThrough({ objectMode: true }))
    const session = fixture(t, { cameraFrames, ...options })
    const { client, upstream } = session
    t.after(() => {
        for (const source of cameraFrames.mock.calls) source.result.end()
    })
    session.ready()
    const audio = () => client.emit('message', Buffer.alloc(2560), true)
    const images = () => upstream.sent.filter(item => item.type === 'input_image_buffer.append')
    const select = (entityId = 'camera.entry') => {
        client.receive('vision', { entityId })
        return cameraFrames.mock.calls.at(-1)?.result
    }
    return { ...session, cameraFrames, audio, images, select }
}

const jpeg = Buffer.from([255, 216, 1, 255, 217])

const inspect = command({}, 'inspect_camera', 'look')
const cameraQuestion = '帮我看看客厅摄像头，猫在沙发上吗？'

test('one spoken inspection waits for matching final ASR, leaves streaming off and isolates its answer', async t => {
    const memory = memoryFixture(t)
    const inspectCamera = t.mock.fn(async () => ({ answer: '沙发上有只猫。', label: '客厅', extra: 'private-data' }))
    const { upstream, speak, begin, finish, transcript, outputs, controls, cameraFrames, images } =
        visionFixture(t, { inspectCamera, memory, read: async () => home })
    const { instructions, tools } = upstream.sent[0].session
    assert.match(instructions, /inspect_camera/)
    const tool = tools.find(item => item.function.name === inspect.name)
    assert.deepEqual(tool.function.parameters.properties, {})
    speak()
    begin()
    upstream.receive('conversation.item.input_audio_transcription.delta', { item_id: 'u1', text: cameraQuestion })
    finish([inspect])
    transcript(cameraQuestion, 'other')
    await setImmediate()
    assert.equal(inspectCamera.mock.callCount(), 0)
    transcript(cameraQuestion)
    await setImmediate()
    assert.equal(inspectCamera.mock.calls[0].arguments[0], cameraQuestion)
    assert.deepEqual(JSON.parse(outputs()[0].output), { status: 'ok', answer: '沙发上有只猫。', label: '客厅' })
    assert.equal(upstream.sent.at(-1).type, 'response.create')
    assert.equal(cameraFrames.mock.callCount(), 0)
    assert.deepEqual(images(), [])
    for (const [index, request] of [lamp, recall, { ...inspect, call_id: 'retry' }].entries()) {
        const id = 'retry' + index
        begin(id)
        finish([request], id)
        await setImmediate()
        assert.equal(JSON.parse(outputs().at(-1).output).status, 'forbidden')
    }
    assert.equal(inspectCamera.mock.callCount(), 1)
    assertNoAction(controls, 'inspect')
    assert.equal(memory.recall.mock.callCount(), 0)
    speak('好的', 'u2')
    begin('r2')
    upstream.receive('response.audio_transcript.done', { response_id: 'r2', transcript: '好的' })
    finish([], 'r2')
    assert.equal(memory.capture.mock.callCount(), 0)
})

test('inspections reject mixed calls, provider arguments, missing final ASR and concurrent sharing', async t => {
    const inspectCamera = t.mock.fn(async () => null)
    const memory = memoryFixture(t)
    const { speak, begin, finish, upstream, outputs, controls, getDevices, select } =
        visionFixture(t, { inspectCamera, memory, read: async () => home })
    for (const [id, calls, text] of [
        ['control', [lamp, inspect], '打开客厅主灯。'],
        ['memory', [inspect, recall]],
        ['lookup', [call, inspect]],
        ['forged', [command({ entityId: 'camera.fake' }, inspect.name)]],
        ['sharing', [inspect]],
    ]) {
        speak(text ?? cameraQuestion, id)
        if (id === 'sharing') select()
        begin(id)
        finish(calls.map(item => ({ ...item, call_id: item.call_id + id })), id)
        await setImmediate()
    }
    assert.equal(JSON.parse(outputs().at(-1).output).status, 'sharing')
    select(null)
    speak(null, 'failed')
    begin('failed')
    finish([inspect], 'failed')
    upstream.receive('conversation.item.input_audio_transcription.failed', { item_id: 'failed' })
    await setImmediate()
    assert.equal(inspectCamera.mock.callCount(), 0)
    assert.equal(getDevices.mock.callCount(), 0)
    assert.equal(memory.recall.mock.callCount(), 0)
    assertNoAction(controls, 'mixed calls')
    speak('别看摄像头。', 'negation')
    begin('deny')
    finish([{ ...inspect, call_id: 'deny' }], 'deny')
    await setImmediate()
    assert.equal(inspectCamera.mock.calls[0].arguments[0], '别看摄像头。')
    assert.equal(JSON.parse(outputs().at(-1).output).status, 'not_requested')
})

test('speech interruption and hangup abort inspections, and camera failures are redacted', async t => {
    for (const action of ['interrupt', 'hangup', 'error']) {
        const pending = Promise.withResolvers()
        const inspectCamera = t.mock.fn(() => pending.promise)
        const { speak, begin, finish, stop, outputs, client } = visionFixture(t, { inspectCamera })
        speak(cameraQuestion)
        begin()
        finish([inspect])
        await setImmediate()
        const [, signal] = inspectCamera.mock.calls[0].arguments
        assert.equal(signal.aborted, false)
        if (action === 'error') {
            pending.reject(new Error('private-data'))
            await setImmediate()
            assert.equal(JSON.parse(outputs()[0].output).status, 'unavailable')
            assert.doesNotMatch(outputs()[0].output, /private-data/)
            assert.equal(client.readyState, WebSocket.OPEN)
        } else {
            if (action === 'hangup') stop()
            else speak('先等等', 'u2')
            assert.equal(signal.aborted, true)
            pending.resolve({ answer: '迟到的画面' })
            await setImmediate()
            assert.deepEqual(outputs(), [])
        }
    }
})

test('only speech gets fresh HA frames after microphone audio and at most once a second', async t => {
    t.mock.timers.enable({ apis: ['Date'] })
    const { client, upstream, cameraFrames, audio, images, select } = visionFixture(t)
    assert.equal(cameraFrames.mock.callCount(), 0)
    const stream = select()
    const [id, signal] = cameraFrames.mock.calls[0].arguments
    assert.equal(id, 'camera.entry')
    assert.equal(client.sent.at(-1).state, 'starting')
    stream.write(jpeg)
    await setImmediate()
    assert.deepEqual(client.sent.at(-1), { type: 'vision', state: 'active' })
    upstream.receive('input_audio_buffer.speech_started', { item_id: 'u1' })
    assert.deepEqual(images(), [])
    audio()
    assert.equal(upstream.sent.at(-2).type, 'input_audio_buffer.append')
    assert.deepEqual(images(), [{ type: 'input_image_buffer.append', image: jpeg.toString('base64') }])
    stream.write(jpeg)
    const next = Buffer.from([255, 216, 2, 255, 217])
    stream.write(next)
    await setImmediate()
    t.mock.timers.tick(999)
    audio()
    assert.equal(images().length, 1)
    t.mock.timers.tick(1)
    audio()
    assert.equal(images().length, 2)
    assert.equal(images()[1].image, next.toString('base64'))
    upstream.receive('input_audio_buffer.speech_stopped', { item_id: 'u1' })
    t.mock.timers.tick(1000)
    audio()
    stream.write(jpeg)
    await setImmediate()
    assert.equal(images().length, 2)
    upstream.receive('input_audio_buffer.speech_started', { item_id: 'u2' })
    assert.equal(images().length, 3)
    select(null)
    assert.equal(signal.aborted, true)
    assert.deepEqual(client.sent.at(-1), { type: 'vision', state: 'off' })
    t.mock.timers.tick(1000)
    stream.write(jpeg)
    audio()
    await setImmediate()
    assert.equal(images().length, 3)
    assert.equal(client.readyState, WebSocket.OPEN)
    assert.doesNotMatch(JSON.stringify(upstream.sent), /camera\.entry/)
})

test('vision drops stale, congested and silent frames and ignores a replaced feed', async t => {
    t.mock.timers.enable({ apis: ['Date'] })
    const { upstream, cameraFrames, audio, images, select } = visionFixture(t)
    const first = select()
    const second = select('camera.other')
    assert.equal(cameraFrames.mock.calls[0].arguments[1].aborted, true)
    second.write(jpeg)
    await setImmediate()
    t.mock.timers.tick(2200)
    audio()
    upstream.receive('input_audio_buffer.speech_started', { item_id: 'u1' })
    first.write(jpeg)
    await setImmediate()
    assert.deepEqual(images(), [])
    t.mock.timers.tick(1000)
    second.write(jpeg)
    await setImmediate()
    assert.deepEqual(images(), [])
    upstream.bufferedAmount = 200 * 1024
    audio()
    assert.deepEqual(images(), [])
    upstream.bufferedAmount = 0
    audio()
    assert.equal(images().length, 1)
    upstream.receive('input_audio_buffer.committed', { item_id: 'u1' })
    t.mock.timers.tick(1000)
    audio()
    second.write(jpeg)
    await setImmediate()
    assert.equal(images().length, 1)
})

test('malformed, premature and forged vision requests never open the camera or reach the provider', t => {
    for (const request of [
        { early: true, entityId: 'camera.entry' }, { entityId: 'camera../entry' }, { entityId: ['camera.entry'] },
        { entityId: 'light.entry' }, {}, { entityId: 'camera.entry', image: 'arbitrary' },
        { type: 'input_image_buffer.append', image: 'arbitrary' },
    ]) {
        const { early, ...data } = request
        const cameraFrames = t.mock.fn()
        const { ready, client, upstream, onClose } = fixture(t, { cameraFrames })
        if (!early) ready()
        client.receive('vision', data)
        assert.equal(onClose.mock.callCount(), 1)
        assert.equal(cameraFrames.mock.callCount(), 0)
        assert.ok(upstream.sent.every(event => event.type === 'session.update'))
    }
})

test('failed, oversized or ended feeds are redacted and leave audio connected', async t => {
    for (const cause of ['failed', 'oversized', 'ended']) {
        const { cameraFrames, client, upstream, audio, images, select } = visionFixture(t)
        const stream = select()
        if (cause === 'failed') stream.destroy(new Error('private-data'))
        if (cause === 'oversized') stream.write(Buffer.alloc(192 * 1024 + 1))
        if (cause === 'ended') stream.end()
        await setImmediate()
        assert.equal(cameraFrames.mock.calls[0].arguments[1].aborted, true)
        assert.equal(client.sent.at(-1).state, 'error')
        assert.doesNotMatch(JSON.stringify(client.sent), /private-data/)
        audio()
        assert.equal(upstream.sent.at(-1).type, 'input_audio_buffer.append')
        assert.deepEqual(images(), [])
    }
})

test('vision expires independently and is cancelled by logout, invalid permission, hangup or provider failure', async t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] })
    for (const cause of ['limit', 'expiry', 'invalid', 'hangup', 'provider']) {
        let authorized = true
        const { client, upstream, cameraFrames, select, images, stop } = visionFixture(t, {
            memory: { valid: () => authorized },
            expiresAt: Date.now() + (cause === 'expiry' ? 500 : 600_000),
        })
        const stream = select()
        if (cause === 'limit') {
            for (let i = 0; i < 10; i++) {
                client.emit('pong')
                t.mock.timers.tick(30_000)
            }
            assert.equal(client.sent.at(-1).state, 'off')
        } else if (cause === 'expiry') t.mock.timers.tick(500)
        else if (cause === 'invalid') authorized = false
        else if (cause === 'hangup') client.close(1000)
        else upstream.close()
        stream.write(jpeg)
        await setImmediate()
        assert.ok(cameraFrames.mock.calls[0].arguments[1].aborted, cause)
        assert.deepEqual(images(), [])
        assert.equal(client.readyState === WebSocket.OPEN, cause === 'limit', cause)
        stop()
    }
})

test('visual turns cannot call tools, and the rest of that call is excluded from automatic memory', async t => {
    const memory = memoryFixture(t)
    const { audio, select, speak, begin, finish, controls, outputs, getDevices, upstream } = visionFixture(t, {
        memory, read: async () => home,
    })
    select().write(jpeg)
    await setImmediate()
    audio()
    speak('打开客厅主灯。')
    select(null)
    begin()
    finish([lamp, recall, call])
    await setImmediate()
    assertNoAction(controls, 'image')
    assert.equal(memory.recall.mock.callCount(), 0)
    assert.equal(getDevices.mock.callCount(), 0)
    assert.deepEqual(outputs().map(item => JSON.parse(item.output).status), ['forbidden', 'forbidden', 'forbidden'])
    begin('r2')
    finish([], 'r2')
    speak('打开客厅主灯。', 'u2')
    begin('r3')
    finish([{ ...lamp, call_id: 'new' }], 'r3')
    await setImmediate()
    assert.equal(controls.callService.mock.callCount(), 1)
    begin('r4')
    upstream.receive('response.audio_transcript.done', { response_id: 'r4', transcript: '收到。' })
    finish([], 'r4')
    assert.equal(memory.capture.mock.callCount(), 0)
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

test('the call receives only configured memory tools and treats context as data', async t => {
    const memory = memoryFixture(t)
    const { upstream, ready, speak, begin, finish, outputs, controls } = fixture(t, {
        memory: { context: memory.context, recall: memory.recall },
    })
    ready()
    const { tools, instructions } = upstream.sent[0].session
    assert.ok(instructions.includes(memory.context))
    assert.match(instructions, /只供参考/)
    assert.match(instructions, /只读/)
    assert.equal(tools.length, 9)
    assert.ok(tools.some(tool => tool.function.name === recall.name))
    assert.ok(!tools.some(tool => tool.function.name === remember.name))
    speak('我喜欢喝什么水？')
    begin()
    finish([recall, remember])
    await setImmediate()
    assert.deepEqual(memory.recall.mock.calls[0].arguments, [{ query: '饮水' }])
    assert.deepEqual(JSON.parse(outputs()[0].output).memories, [preference])
    assert.equal(JSON.parse(outputs()[1].output).status, 'unsupported')
    assertNoAction(controls, 'recall')
})

test('a memory write requires matching final ASR and can occur only once per utterance', async t => {
    const memory = memoryFixture(t)
    const { ready, upstream, speak, begin, finish, transcript, outputs, controls } = fixture(t, { memory })
    ready()
    assert.equal(upstream.sent[0].session.tools.length, 10)
    speak()
    begin()
    finish([remember])
    transcript(spoken, 'stale')
    upstream.receive('conversation.item.input_audio_transcription.delta', { item_id: 'u1', text: spoken })
    await setImmediate()
    assert.equal(memory.remember.mock.callCount(), 0)
    transcript(spoken)
    await setImmediate()
    assert.deepEqual(memory.remember.mock.calls[0].arguments, [spoken, { ...preference, category: 'preference' }])
    assert.equal(JSON.parse(outputs()[0].output).status, 'saved')
    begin('r2')
    finish([remember, { ...remember, call_id: 'retry' }], 'r2')
    await setImmediate()
    assert.equal(memory.remember.mock.callCount(), 1)
    assert.ok(outputs().slice(1).every(item => JSON.parse(item.output).status === 'already_requested'))
    assertNoAction(controls, 'memory write')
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
        const { ready, speak, begin, finish, outputs } = fixture(t, { memory })
        ready()
        speak(text)
        begin()
        finish([args ? command(args, remember.name) : remember])
        await setImmediate()
        assert.equal(memory.remember.mock.callCount(), 0, text)
        assert.equal(JSON.parse(outputs()[0].output).status, 'not_requested')
    }
})

test('remembering a setpoint cannot also authorize a device operation', async t => {
    const memory = memoryFixture(t)
    const { ready, speak, begin, finish, controls } = fixture(t, { memory, read: async () => home })
    ready()
    speak('请记住把主卧除湿机调到55%。')
    begin()
    finish([humidity])
    await setImmediate()
    assertNoAction(controls, 'stored setpoint')
    speak('把主卧除湿机调到55%。', 'u2')
    begin('r2')
    finish([remember, { ...humidity, call_id: 'command_2' }], 'r2')
    await setImmediate()
    assertNoAction(controls, 'mixed request')
    assert.equal(memory.remember.mock.callCount(), 0)
})

test('a completed personal call saves natural preferences at hangup without a tool call or review', t => {
    const store = createMemoryStore(':memory:')
    t.after(() => store.close())
    const { manager } = store
    const member = manager.forMember('member:alice')
    member.manage({ action: 'settings', voiceMemory: true })
    const memory = createVoiceMemory({ manager, member })
    const { ready, speak, begin, finish, upstream, stop, controls } = fixture(t, { memory })
    ready()
    speak('我平时喜欢喝45度的水。')
    begin()
    upstream.receive('response.audio_transcript.done', { response_id: 'r1', transcript: '温度刚刚好。' })
    finish()
    assert.deepEqual(member.list().memories, [])
    stop()
    assert.match(member.context('我喜欢喝几度的水'), /45度/)
    assert.ok(member.list().memories.every(item => item.status === 'confirmed'))
    assert.deepEqual(createVoiceMemory({ manager }).recall({ query: '饮水' }).memories, [])
    assertNoAction(controls, 'automatic preference')
})

test('capture emits only completed final transcripts in speaker order even with late or repeated ASR', t => {
    for (const delayed of [false, true]) {
        const memory = memoryFixture(t)
        const { ready, speak, begin, finish, upstream, transcript, stop, onClose } = fixture(t, { memory })
        ready()
        speak(delayed ? '' : spoken)
        begin()
        upstream.receive('response.audio_transcript.delta', { response_id: 'r1', delta: '收到' })
        upstream.receive('response.audio_transcript.done', { response_id: 'r1', transcript: '收到。' })
        assert.equal(memory.capture.mock.callCount(), 0)
        finish()
        transcript(spoken)
        transcript('重复字幕')
        finish()
        assert.deepEqual(memory.capture.mock.calls.map(call => call.arguments[0]), [
            { role: 'user', id: 'u1', text: spoken },
            { role: 'assistant', id: 'r1', text: '收到。' },
        ])
        stop()
        stop()
        assert.equal(memory.finish.mock.callCount(), 1)
        assert.equal(onClose.mock.callCount(), 1)
    }
})

test('aborted, invalid, sensitive or unfinished turns leave no memory captures or writes', async t => {
    for (const state of ['interrupted', 'cancelled', 'incomplete', 'no-turn', 'hangup', 'failed-asr', 'secret']) {
        const memory = memoryFixture(t)
        const { ready, speak, begin, finish, upstream, transcript, stop } = fixture(t, { memory })
        ready()
        if (state !== 'no-turn') speak()
        begin()
        upstream.receive('response.audio_transcript.done', { response_id: 'r1', transcript: '收到。' })
        if (state === 'interrupted') upstream.receive('input_audio_buffer.speech_started', { item_id: 'u2' })
        if (state === 'failed-asr') upstream.receive('conversation.item.input_audio_transcription.failed', { item_id: 'u1' })
        if (state === 'cancelled' || state === 'incomplete') {
            upstream.receive('response.done', { response: { id: 'r1', status: state, output: [remember] } })
        } else finish(state === 'hangup' ? [remember] : [])
        if (state === 'hangup') stop()
        transcript(state === 'secret' ? '记住我的密码' : spoken)
        await setImmediate()
        assert.equal(memory.capture.mock.callCount(), 0, state)
        assert.equal(memory.remember.mock.callCount(), 0, state)
    }
})

test('interrupted or expired calls cannot write memory after their final ASR arrives', async t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] })
    for (const state of ['interrupted', 'expired', 'unrecognized']) {
        const memory = memoryFixture(t)
        const { ready, speak, begin, finish, upstream, transcript } = fixture(t, {
            memory, expiresAt: Date.now() + 5000,
        })
        ready()
        speak()
        begin()
        finish([remember])
        if (state === 'interrupted') upstream.receive('input_audio_buffer.speech_started', { item_id: 'u2' })
        else t.mock.timers.tick(state === 'expired' ? 5000 : 3500)
        transcript(spoken)
        await setImmediate()
        assert.equal(memory.remember.mock.callCount(), 0, state)
    }
})

test('invalid memory stops the call before either endpoint can receive another frame', t => {
    for (const stage of ['handshake', 'audio', 'subtitle', 'microphone', 'verifier-error']) {
        let valid = true
        const memory = memoryFixture(t)
        memory.valid = () => {
            if (!valid && stage === 'verifier-error') throw new Error('private-data')
            return valid
        }
        const { ready, speak, begin, client, upstream, onClose, stop } = fixture(t, { memory })
        if (stage !== 'handshake') {
            ready()
            speak('我的饮水偏好是什么？')
            begin()
        }
        const sent = upstream.sent.length
        const received = client.sent.length
        valid = false
        if (stage === 'handshake') ready()
        else if (stage === 'microphone') client.emit('message', Buffer.alloc(2560), true)
        else if (stage === 'subtitle') {
            upstream.receive('response.audio_transcript.done', { response_id: 'r1', transcript: 'private-data' })
        } else upstream.receive('response.audio.delta', { response_id: 'r1', delta: 'AAAAAA==' })
        assert.equal(upstream.sent.length, sent, stage)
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
        const { ready, speak, begin, finish, transcript, controls, upstream, onClose, getDevices } = fixture(t, {
            memory, read: () => pending.promise,
        })
        ready()
        speak(stage === 'transcript' ? '' : stage === 'recall' ? '我的饮水偏好是什么？' : '打开客厅主灯。')
        begin()
        finish([stage === 'transcript' ? remember : stage === 'recall' ? recall : lamp])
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
    const { ready, speak, begin, finish, upstream, client, outputs, onClose, stop } = fixture(t, { memory })
    ready()
    speak(spoken)
    begin()
    finish([remember, recall])
    await setImmediate()
    assert.deepEqual(outputs().map(entry => JSON.parse(entry.output).status), ['unavailable', 'unavailable'])
    begin('r2')
    finish([], 'r2')
    assert.equal(client.sent.at(-1).type, 'done')
    assert.equal(client.readyState, WebSocket.OPEN)
    assert.doesNotMatch(JSON.stringify([...upstream.sent, ...client.sent]), /private-data/)
    stop()
    assert.equal(onClose.mock.callCount(), 1)
})
