import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import { WebSocket } from 'ws'
import { createOmniVision } from './aliyun-vision.mjs'
import { defaultPersona } from './persona.mjs'

const env = { DASHSCOPE_API_KEY: 'test-key', DASHSCOPE_WORKSPACE_ID: 'ws-test' }
const frame = Buffer.from([0xff, 0xd8, 0xff, 0xd9])

function imageSocket() {
    const sent = []
    const socket = Object.assign(new EventEmitter(), {
        readyState: WebSocket.OPEN,
        send(data) { sent.push(JSON.parse(data)) },
        close() {
            this.readyState = WebSocket.CLOSED
            this.emit('close')
        },
    })
    const controller = new AbortController()
    const event = (type, data = {}) => socket.emit('message', JSON.stringify({ type, ...data }))
    function ready() {
        event('session.created')
        event('session.updated')
        event('input_audio_buffer.committed')
    }
    return { sent, event, ready, socket, controller }
}

function fixture(t) {
    const channel = imageSocket()
    const connect = t.mock.fn(() => channel.socket)
    const vision = createOmniVision({ env, connect })
    const ask = () => vision.ask('窗边有猫吗？', frame, channel.controller.signal)
    return { ...channel, ask, connect }
}

test('one activity request sends one composite with layout and no household context or tools', async t => {
    const channel = imageSocket()
    const guard = t.mock.fn()
    const vision = createOmniVision({ env, connect: () => channel.socket, getPersona() { assert.fail('private persona') } })
    const result = vision.observe('小朋友在干嘛？', { jpeg: frame, channels: [1, 2] }, channel.controller.signal, guard)
    assert.equal(guard.mock.callCount(), 0)
    channel.ready()
    const { instructions, tools } = channel.sent[0].session
    assert.equal(guard.mock.callCount(), 1)
    assert.equal(tools, undefined)
    assert.match(instructions, /左列为通道 1，右列为通道 2/)
    assert.match(instructions, /上早下晚/)
    assert.match(instructions, /不要猜身份/)
    assert.doesNotMatch(instructions, /test-key|ws-test/)
    assert.deepEqual(channel.sent.filter(event => event.type === 'input_image_buffer.append').map(e => e.image),
        [frame.toString('base64')])
    channel.event('response.text.done', { response_id: 'r', text: '{"activity":"阅读","text":"小朋友在翻书。"}' })
    channel.event('response.done', { response: { id: 'r', status: 'completed' } })
    assert.deepEqual(await result, { key: '12/阅读', text: '小朋友在翻书。' })
})

test('a camera rekey during the cloud handshake prevents activity image upload', async () => {
    const channel = imageSocket()
    const vision = createOmniVision({ env, connect: () => channel.socket })
    const result = vision.observe('孩子在干嘛', { jpeg: frame, channels: [2] }, channel.controller.signal,
        () => { throw new Error('no longer authorized') })
    channel.ready()
    await assert.rejects(result)
    assert.match(channel.sent[0].session.instructions, /只有通道 2/)
    assert.equal(channel.sent.some(event => event.type === 'input_image_buffer.append'), false)
    assert.equal(channel.socket.readyState, WebSocket.CLOSED)
})

test('one isolated Omni request commits one JPEG with synthetic silence, then waits for completed text', async t => {
    const { ask, sent, event, socket, connect } = fixture(t)
    const result = ask()
    const [url, options] = connect.mock.calls[0].arguments
    assert.equal(url, 'wss://ws-test.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime?model=qwen3.8-omni-flash-realtime')
    assert.equal(options.headers.Authorization, 'Bearer test-key')
    assert.equal(options.followRedirects, false)
    event('session.created')
    assert.equal(sent.length, 1)
    assert.equal(sent[0].type, 'session.update')
    const { session } = sent[0]
    assert.equal(session.turn_detection, null)
    assert.deepEqual(session.modalities, ['text'])
    assert.match(session.instructions, /窗边有猫吗？/)
    assert.match(session.instructions, /小满/)
    assert.match(session.instructions, /俏皮/)
    assert.equal(session.tools, undefined)
    assert.doesNotMatch(JSON.stringify(session), /test-key|ws-test/)
    event('session.updated')
    event('session.updated')
    assert.deepEqual(sent.slice(1).map(item => item.type), [
        'input_audio_buffer.append', 'input_image_buffer.append', 'input_audio_buffer.commit',
    ])
    assert.ok(Buffer.from(sent[1].audio, 'base64').every(byte => byte === 0))
    assert.equal(sent[2].image, frame.toString('base64'))
    event('input_audio_buffer.committed')
    event('input_audio_buffer.committed')
    assert.deepEqual(sent.slice(4), [{ type: 'response.create' }])
    event('response.text.done', { text: ' 有一只猫。 ', response_id: 'r' })
    assert.equal(socket.readyState, WebSocket.OPEN)
    event('response.done', { response: { id: 'r', status: 'completed' } })
    assert.equal(await result, '有一只猫。')
    assert.equal(socket.readyState, WebSocket.CLOSED)
})

test('each image question takes its own persona snapshot and keeps image restrictions without sharing history', async t => {
    let persona = defaultPersona
    const getPersona = t.mock.fn(() => persona)
    const sockets = [imageSocket(), imageSocket()]
    const remaining = [...sockets]
    const vision = createOmniVision({ env, getPersona, connect: () => remaining.shift().socket })
    const [first, second] = sockets
    const one = vision.ask('先看窗边。', frame, first.controller.signal)
    persona = {
        ...defaultPersona, name: '团子', soul: '用温暖自然的语气。',
        greeting: '网页欢迎语', address: '私人称呼', privateNote: 'private-data',
    }
    const two = vision.ask('再看门口。', frame, second.controller.signal)
    for (const socket of sockets) {
        socket.ready()
        socket.event('response.text.done', { text: '看不清。', response_id: 'r' })
        socket.event('response.done', { response: { id: 'r', status: 'completed' } })
    }
    await Promise.all([one, two])
    assert.equal(getPersona.mock.callCount(), 2)
    assert.match(first.sent[0].session.instructions, /小满/)
    assert.doesNotMatch(first.sent[0].session.instructions, /团子|再看门口/)
    const { instructions, tools } = second.sent[0].session
    assert.match(instructions, /团子/)
    assert.match(instructions, /用温暖自然的语气/)
    assert.match(instructions, /再看门口/)
    assert.doesNotMatch(instructions, /先看窗边|网页欢迎语|私人称呼|private-data|test-key/)
    assert.ok(instructions.indexOf('团子') < instructions.indexOf('只描述这张照片里的可见事实'))
    assert.match(instructions, /不要推断身份、执行操作或声称已控制设备/)
    assert.equal(tools, undefined)
})

test('only a completed assistant message can supply the final snapshot answer', async t => {
    const { ask, ready, event } = fixture(t)
    const result = ask()
    ready()
    const output = [{ type: 'message', role: 'assistant', content: [{ type: 'text', text: '看不清。' }] }]
    event('response.done', { response: { status: 'completed', output } })
    assert.equal(await result, '看不清。')
})

test('timeouts, invalid responses and interrupted snapshots close without leaking upstream details', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    for (const reason of ['error', 'invalid', 'close', 'timeout', 'cancelled', 'mismatch']) {
        const { ask, ready, event, socket } = fixture(t)
        const result = ask()
        ready()
        event('response.text.done', { text: 'private', response_id: 'r' })
        if (reason === 'error') event('error', { message: 'private test-key' })
        if (reason === 'invalid') socket.emit('message', 'private')
        if (reason === 'close') socket.close()
        if (reason === 'timeout') t.mock.timers.tick(30000)
        if (reason === 'cancelled') event('response.done', { response: { id: 'r', status: 'cancelled' } })
        if (reason === 'mismatch') event('response.done', { response: { id: 'other', status: 'completed' } })
        await assert.rejects(result, error => {
            assert.equal(error.status, reason === 'timeout' ? 504 : 502)
            assert.doesNotMatch(error.message, /private|test-key/)
            return true
        })
        assert.equal(socket.readyState, WebSocket.CLOSED)
    }
})

test('cancellation before session acknowledgement prevents any image from being sent', async t => {
    const { ask, controller, sent, event, socket } = fixture(t)
    const result = ask()
    event('session.created')
    controller.abort()
    event('session.updated')
    await assert.rejects(result, { name: 'AbortError' })
    assert.equal(socket.readyState, WebSocket.CLOSED)
    assert.deepEqual(sent.map(event => event.type), ['session.update'])
})

test('missing credentials, aborted requests and oversized images never connect', async t => {
    const connect = t.mock.fn()
    const controller = new AbortController()
    const ask = (config, image) => createOmniVision({ env: config, connect }).ask('描述画面', image, controller.signal)
    await assert.rejects(ask({}, frame), { status: 503 })
    await assert.rejects(ask(env, Buffer.alloc(190 * 1024 + 1)), { status: 502 })
    controller.abort()
    await assert.rejects(ask(env, frame), { name: 'AbortError' })
    assert.equal(connect.mock.callCount(), 0)
})
