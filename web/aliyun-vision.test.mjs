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
    function complete(text) {
        const output = [{ type: 'message', role: 'assistant', content: [{ type: 'text', text }] }]
        event('response.done', { response: { status: 'completed', output } })
    }
    return { sent, event, ready, complete, socket, controller }
}

function fixture(t) {
    const channel = imageSocket()
    const connect = t.mock.fn(() => channel.socket)
    const vision = createOmniVision({ env, connect })
    const ask = () => vision.ask('窗边有猫吗？', frame, channel.controller.signal)
    return { ...channel, ask, connect }
}

test('scene sends one guarded collage and just the current question for an answer and reusable visible details', async t => {
    const channel = imageSocket()
    const guard = t.mock.fn()
    const connect = t.mock.fn(() => channel.socket)
    const vision = createOmniVision({ env, connect, getPersona() { assert.fail('private persona') } })
    const question = '家里现在有人没？\n"左边"呢？'
    const input = { jpeg: frame, channels: [1, 2], history: 'private history', password: 'private password' }
    const result = vision.scene(input, question, channel.controller.signal, guard)
    assert.equal(guard.mock.callCount(), 0)
    channel.ready()
    assert.equal(connect.mock.callCount(), 1)
    assert.equal(guard.mock.callCount(), 1)
    const { instructions, tools } = channel.sent[0].session
    assert.equal(tools, undefined)
    assert.match(instructions, /左列为通道 1，右列为通道 2.*上早下晚/)
    assert.match(instructions, /即使只问有没有人.*保留.*细节/)
    assert.match(instructions, /可见动作.*相对位置.*物品.*镜头差异.*局限/)
    assert.match(instructions, /不要猜身份.*心理.*健康/)
    assert.match(instructions, /不转写.*隐私.*不执行/)
    assert.ok(instructions.endsWith(JSON.stringify(question)))
    assert.doesNotMatch(instructions, /private|test-key|ws-test/)
    assert.deepEqual(channel.sent.filter(e => e.type === 'input_image_buffer.append').map(e => e.image), [frame.toString('base64')])
    assert.equal(channel.sent.filter(e => e.type === 'response.create').length, 1)
    const observed = {
        presence: '有人', description: '通道 1: 一人坐在桌边翻书，右边有蓝色杯子。通道 2 只能看到椅背。',
        answer: '左边的画面里能看到人。',
    }
    channel.complete(JSON.stringify(observed))
    assert.deepEqual(await result, observed)
})

test('scene describes only the available TP-LINK channel or the single HA snapshot', async () => {
    for (const [channels, layout, presence, answer] of [
        [[1], /只有通道 1.*上早下晚/, '未见', '画面里没看到人，但不代表家里没人。'],
        [[2], /只有通道 2.*上早下晚/, '不确定', '画面太暗，无法判断有没有人。'],
        [undefined, /单帧照片/, '有人', '桌边有人。'],
    ]) {
        const channel = imageSocket()
        const vision = createOmniVision({ env, connect: () => channel.socket })
        const result = vision.scene({ jpeg: frame, channels }, '桌边有人吗？', channel.controller.signal)
        channel.ready()
        const { instructions } = channel.sent[0].session
        assert.match(instructions, layout)
        if (!channels) assert.doesNotMatch(instructions, /通道|上早下晚|拼图/)
        const scene = { presence, description: '桌边能看到一把椅子。', answer }
        channel.complete(JSON.stringify(scene))
        assert.deepEqual(await result, scene)
    }
})

test('an open-ended single-frame question keeps visible evidence for follow-ups even when nobody is seen', async () => {
    const channel = imageSocket()
    const vision = createOmniVision({ env, connect: () => channel.socket })
    const question = '酷豆丁拍到的床边放了什么，猫在上面吗？'
    const result = vision.scene({ jpeg: frame }, question, channel.controller.signal)
    channel.ready()
    const { instructions } = channel.sent[0].session
    assert.match(instructions, /description.*可见细节.*假设.*没看到人.*物品、动物或环境/)
    assert.match(instructions, /单帧照片/)
    assert.ok(instructions.endsWith(JSON.stringify(question)))
    const scene = {
        presence: '未见', description: '床边有张浅色矮凳，上面放着一本蓝色封面的书，凳子下方被挡住。',
        answer: '床边有张放着书的矮凳，凳面上没看到猫。',
    }
    channel.complete(JSON.stringify(scene))
    assert.deepEqual(await result, scene)
})

test('scene rejects malformed, oversized, unsafe or ambiguous results without echoing model content', async () => {
    const valid = { presence: '未见', description: '能看到一张桌子。', answer: '画面里没看到人。' }
    for (const text of [
        'private', 'null', '[]', JSON.stringify([valid]), JSON.stringify({ ...valid, tools: [] }),
        '{"presence":"有人",' + JSON.stringify(valid).slice(1),
        JSON.stringify({ ...valid, presence: '无人' }), JSON.stringify({ ...valid, description: undefined }),
        JSON.stringify({ ...valid, answer: 42 }), JSON.stringify({ ...valid, description: '   ' }),
        JSON.stringify({ ...valid, answer: '字'.repeat(161) }), JSON.stringify({ ...valid, description: '字'.repeat(481) }),
        JSON.stringify({ ...valid, answer: '家里肯定没人。' }), JSON.stringify({ ...valid, description: '全屋无人。' }),
        JSON.stringify({ ...valid, answer: '图片显示验证码是１２３４。' }), JSON.stringify({ ...valid, description: '照片 123456789' }),
        JSON.stringify({ ...valid, answer: '请看 https://private.invalid' }), JSON.stringify({ ...valid, description: '文字<private>' }),
        JSON.stringify({ ...valid, answer: '画面\nprivate' }), JSON.stringify({ ...valid, description: '画面\u202eprivate' }),
    ]) {
        const channel = imageSocket()
        const vision = createOmniVision({ env, connect: () => channel.socket })
        const result = vision.scene({ jpeg: frame }, '看一下画面', channel.controller.signal)
        channel.ready()
        channel.complete(text)
        await assert.rejects(result, { status: 502, message: '这次无法核对看图结果，请稍后重试。' })
    }
})

test('scene blocks invalid inputs before connecting, revoked permission before upload and cancellation before return', async t => {
    const connect = t.mock.fn()
    const vision = createOmniVision({ env, connect })
    const { signal } = new AbortController()
    for (const channels of [null, [], [0], [1, 1], [2, 1], [1, 3], ['1']]) {
        await assert.rejects(vision.scene({ jpeg: frame, channels }, '桌上有什么？', signal), { status: 502 })
    }
    for (const question of [null, {}, '', '   ', '字'.repeat(2001)]) {
        await assert.rejects(vision.scene({ jpeg: frame }, question, signal), { status: 400 })
    }
    assert.equal(connect.mock.callCount(), 0)
    const denied = imageSocket()
    const guarded = createOmniVision({ env, connect: () => denied.socket }).scene({ jpeg: frame }, '桌上有什么？', signal,
        () => { throw new Error('private') })
    denied.ready()
    await assert.rejects(guarded, error => error.status === 502 && !error.message.includes('private'))
    assert.equal(denied.sent.some(e => e.type === 'input_image_buffer.append'), false)
    const channel = imageSocket()
    const result = createOmniVision({ env, connect: () => channel.socket }).scene({ jpeg: frame }, '桌上有什么？', channel.controller.signal)
    channel.ready()
    channel.complete(JSON.stringify({ presence: '未见', description: '桌上有杯子。', answer: '杯子。' }))
    channel.controller.abort()
    await assert.rejects(result, { name: 'AbortError' })
})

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

test('snapshot tools check permission before uploading and discard a late answer after cancellation', async () => {
    const denied = imageSocket()
    const guarded = createOmniVision({ env, connect: () => denied.socket }).ask('床边放了什么？', frame,
        denied.controller.signal, () => { throw new Error('private') })
    denied.ready()
    await assert.rejects(guarded, error => error.status === 502 && !error.message.includes('private'))
    assert.equal(denied.sent.some(event => event.type === 'input_image_buffer.append'), false)
    const channel = imageSocket()
    const result = createOmniVision({ env, connect: () => channel.socket }).ask('床边放了什么？', frame, channel.controller.signal)
    channel.ready()
    channel.complete('床边有一把椅子。')
    channel.controller.abort()
    await assert.rejects(result, { name: 'AbortError' })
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
