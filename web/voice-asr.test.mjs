import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import { WebSocket } from 'ws'
import { asrModel, createPushToTalkInput, createSpeechInput } from './voice-asr.mjs'

const env = { DASHSCOPE_WORKSPACE_ID: 'ws-test', DASHSCOPE_API_KEY: 'offline-key', DASHSCOPE_REGION: 'ap-southeast-1' }
const frame = Buffer.alloc(2560, 7)

function mockChannel(t) {
    const sent = []
    const socket = Object.assign(new EventEmitter(), {
        readyState: WebSocket.OPEN, bufferedAmount: 0,
        send(data) { sent.push(JSON.parse(data)) },
        ping: t.mock.fn(),
        close() {
            this.readyState = WebSocket.CLOSED
            this.emit('close')
        },
    })
    const connect = t.mock.fn(() => socket)
    const emit = (type, data) => socket.emit('message', Buffer.from(JSON.stringify({ type, ...data })))
    const ready = () => { emit('session.created'); emit('session.updated') }
    const final = (item_id, transcript) => emit('conversation.item.input_audio_transcription.completed', { item_id, transcript })
    return { socket, connect, sent, emit, ready, final }
}

function fixture(t, config = env) {
    const { socket, connect, sent, emit, ready, final } = mockChannel(t)
    const input = createSpeechInput({ env: config, connect })
    const events = []
    const collect = type => (...args) => events.push([type, ...args])
    const stream = input.start({
        onReady: collect('ready'), onStart: collect('start'), onStop: collect('stop'),
        onText: collect('text'), onFailure: collect('failure'), onError: collect('error'),
    })
    t.after(stream.close)
    const start = item_id => emit('input_audio_buffer.speech_started', { item_id })
    const stop = item_id => emit('input_audio_buffer.speech_stopped', { item_id })
    return { input, stream, socket, connect, sent, events, emit, ready, start, stop, final }
}

const pcm = Buffer.alloc(8000, 2)

test('push-to-talk sends a single complete recording with VAD disabled, then waits for the committed final text', async t => {
    const { connect, socket, sent, emit, ready, final } = mockChannel(t)
    const input = createPushToTalkInput({ env, connect })
    assert.equal(input.configured, true)
    assert.equal(input.model, asrModel)
    assert.equal(connect.mock.callCount(), 0)
    const recording = Buffer.alloc(30 * 16000 * 2, 1)
    const result = input.transcribe(recording, new AbortController().signal)
    assert.equal(connect.mock.callCount(), 1)
    assert.match(connect.mock.calls[0].arguments[0], /model=qwen3-asr-flash-realtime$/)
    emit('session.created')
    assert.equal(sent.length, 1)
    assert.deepEqual(sent[0].session, {
        input_audio_format: 'pcm', sample_rate: 16000, input_audio_transcription: { language: 'zh' }, turn_detection: null,
    })
    ready()
    emit('session.updated')
    assert.deepEqual(sent.map(event => event.type), [
        'session.update', 'input_audio_buffer.append', 'input_audio_buffer.commit', 'session.finish',
    ])
    assert.equal(new Set(sent.map(event => event.event_id)).size, 4)
    assert.deepEqual(Buffer.from(sent[1].audio, 'base64'), recording)
    emit('input_audio_buffer.committed', { item_id: 'a' })
    emit('conversation.item.input_audio_transcription.text', { item_id: 'a', text: '打开', stash: '主灯' })
    final('a', ' 打开书房主灯。 ')
    assert.equal(socket.readyState, WebSocket.OPEN)
    emit('session.finished')
    assert.equal(await result, '打开书房主灯。')
    assert.equal(socket.readyState, WebSocket.CLOSED)
})

test('manual ASR can omit item_id on the commit and final transcription', async t => {
    for (const id of [undefined, 'result-only']) {
        const { connect, socket, ready, emit, final } = mockChannel(t)
        const result = createPushToTalkInput({ env, connect }).transcribe(pcm)
        ready()
        emit('input_audio_buffer.committed')
        emit('conversation.item.created')
        emit('conversation.item.input_audio_transcription.text', { text: '你好' })
        final(id, '你好，语音识别测试。')
        assert.equal(socket.readyState, WebSocket.OPEN)
        emit('session.finished')
        assert.equal(await result, '你好，语音识别测试。')
    }
})

test('an unnumbered recording still requires one commit and one unambiguous final result', async t => {
    for (const scenario of ['no-commit', 'double-commit', 'two-finals', 'preview-only', 'bad-id', 'lost-id']) {
        const { connect, ready, emit, final } = mockChannel(t)
        const result = createPushToTalkInput({ env, connect }).transcribe(pcm)
        ready()
        if (scenario !== 'no-commit') emit('input_audio_buffer.committed', scenario === 'lost-id' ? { item_id: 'a' } : {})
        if (scenario === 'double-commit') emit('input_audio_buffer.committed')
        emit('conversation.item.input_audio_transcription.text', { text: '你好' })
        if (scenario !== 'preview-only') final(scenario === 'bad-id' ? {} : undefined, '你好')
        if (scenario === 'two-finals') final(undefined, '第二条')
        emit('session.finished')
        await assert.rejects(result, { status: 502 })
    }
})

test('push-to-talk rejects bad PCM, unopened configuration and cancelled requests before dialing', async t => {
    const { connect } = mockChannel(t)
    const input = createPushToTalkInput({ env, connect })
    for (const [buffer, status] of [[null, 400], [pcm.subarray(2), 400], [Buffer.alloc(8001, 1), 400],
        [Buffer.alloc(960_002), 413], [Buffer.alloc(8000), 422]]) {
        await assert.rejects(input.transcribe(buffer), { status })
    }
    await assert.rejects(input.transcribe(pcm, AbortSignal.abort('private')), { status: 499, name: 'AbortError' })
    await assert.rejects(createPushToTalkInput({ env: {}, connect }).transcribe(pcm), { status: 503 })
    assert.equal(connect.mock.callCount(), 0)
})

test('push-to-talk refuses partial, unmatched, duplicated or unintelligible transcripts', async t => {
    for (const scenario of ['no-commit', 'preview', 'mismatch', 'duplicate', 'empty', 'failed', 'long', 'vad']) {
        const { connect, socket, sent, emit, final } = mockChannel(t)
        const result = createPushToTalkInput({ env, connect }).transcribe(pcm)
        emit('session.created')
        emit('session.updated', { session: { turn_detection: scenario === 'vad' ? { type: 'server_vad' } : null } })
        if (scenario === 'vad') assert.equal(sent.length, 1)
        if (scenario !== 'no-commit') emit('input_audio_buffer.committed', { item_id: 'a' })
        emit('conversation.item.input_audio_transcription.text', { item_id: 'a', text: '打开主灯' })
        if (scenario === 'failed') emit('conversation.item.input_audio_transcription.failed', { item_id: 'a' })
        if (scenario === 'duplicate') final('a', '关闭主灯')
        if (scenario !== 'preview') final(scenario === 'mismatch' ? 'b' : 'a',
            scenario === 'empty' ? '…' : scenario === 'long' ? '开'.repeat(501) : '打开主灯')
        emit('session.finished')
        await assert.rejects(result, { status: ['empty', 'failed', 'long'].includes(scenario) ? 422 : 502 })
        assert.equal(socket.readyState, WebSocket.CLOSED)
    }
})

test('push-to-talk releases the connection on cancellation, timeout or provider error and never returns secrets', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    for (const [scenario, status] of [
        ['abort', 499], ['timeout', 504], ['network', 502], ['handshake', 503],
        ['Throttling.RateQuota', 429], ['insufficient_quota', 503], ['InvalidApiKey', 503], ['private', 502],
    ]) {
        const { connect, socket, emit, ready, final } = mockChannel(t)
        const controller = new AbortController()
        const result = createPushToTalkInput({ env, connect }).transcribe(pcm, controller.signal)
        if (scenario === 'handshake') socket.emit('unexpected-response', {}, { statusCode: 401 })
        else if (scenario === 'abort') controller.abort(new Error('private'))
        else if (scenario === 'timeout') t.mock.timers.tick(20_000)
        else if (scenario === 'network') socket.emit('error', new Error('private'))
        else emit('error', { error: { code: scenario, message: 'private' } })
        assert.equal(socket.readyState, WebSocket.CLOSED)
        ready()
        emit('input_audio_buffer.committed', { item_id: 'a' })
        final('a', '迟到')
        emit('session.finished')
        await assert.rejects(result, error => {
            assert.equal(error.status, status)
            assert.doesNotMatch(error.message, /private|offline-key/)
            return true
        })
    }
})

test('ASR sends only server VAD settings and 80 ms PCM frames after session.updated', t => {
    const { input, stream, connect, sent, events, emit, ready } = fixture(t)
    assert.equal(input.configured, true)
    assert.equal(input.model, asrModel)
    const [url, options] = connect.mock.calls[0].arguments
    assert.equal(url, 'wss://ws-test.ap-southeast-1.maas.aliyuncs.com/api-ws/v1/realtime?model=qwen3-asr-flash-realtime')
    assert.equal(options.headers.Authorization, 'Bearer offline-key')
    assert.equal(options.followRedirects, false)
    emit('session.updated')
    emit('session.created')
    stream.append(frame)
    assert.deepEqual(events, [])
    ready()
    emit('session.updated')
    assert.deepEqual(events, [['ready']])
    assert.equal(sent.length, 1)
    assert.equal(sent[0].type, 'session.update')
    assert.deepEqual(sent[0].session, {
        input_audio_format: 'pcm', sample_rate: 16000, input_audio_transcription: { language: 'zh' },
        turn_detection: { type: 'server_vad', threshold: 0.2, silence_duration_ms: 400 },
    })
    stream.append(frame)
    stream.append(frame)
    assert.equal(sent[1].type, 'input_audio_buffer.append')
    assert.deepEqual(Buffer.from(sent[1].audio, 'base64'), frame)
    assert.ok(sent.every(event => event.event_id))
    assert.equal(new Set(sent.map(event => event.event_id)).size, 3)
    assert.doesNotMatch(JSON.stringify(sent), /offline-key/)
})

test('ASR updates previews and releases only one matching, stopped, final turn', t => {
    const { events, emit, ready, start, stop, final } = fixture(t)
    ready()
    start('one')
    emit('conversation.item.input_audio_transcription.text', { item_id: 'one', text: '打开', stash: '主灯' })
    start('one')
    final('one', ' 打开客厅主灯。 ')
    final('one', '打开厨房主灯。')
    stop('other')
    assert.deepEqual(events, [['ready'], ['start', 'one'], ['text', 'one', '打开主灯', false]])
    stop('one')
    final('one', '迟到')
    start('two')
    stop('two')
    start('three')
    start('one')
    stop('three')
    stop('three')
    final('two', '迟到')
    final('three', '收到')
    assert.deepEqual(events.slice(3), [
        ['stop', 'one'], ['text', 'one', '打开客厅主灯。', true], ['start', 'two'], ['stop', 'two'],
        ['start', 'three'], ['stop', 'three'], ['text', 'three', '收到', true],
    ])
})

test('failed, empty, overlong and incomplete speech cannot authorize a command or poison later turns', t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const { events, emit, ready, start, stop, final } = fixture(t)
    ready()
    for (const id of ['failed', 'empty', 'long', 'timeout', 'missing-stop']) {
        start(id)
        if (id !== 'missing-stop') stop(id)
        if (id === 'failed') emit('conversation.item.input_audio_transcription.failed', { item_id: id })
        if (id === 'empty') final(id, '。')
        if (id === 'long') final(id, '长'.repeat(501))
        if (id === 'missing-stop') final(id, '打开卧室主灯')
        t.mock.timers.tick(5000)
        assert.deepEqual(events.at(-1), ['failure', id])
        stop(id)
        final(id, '迟到')
    }
    start('new')
    stop('new')
    final('new', '你好')
    assert.deepEqual(events.filter(([type]) => type === 'text'), [['text', 'new', '你好', true]])
})

test('hangup drops the open turn, prevents post-close writes and clears timers', t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] })
    const { events, stream, sent, socket, ready, start, stop, final } = fixture(t)
    ready()
    start('one')
    stop('one')
    stream.close()
    stream.close()
    stream.append(frame)
    final('one', '迟到')
    socket.emit('error', new Error('private'))
    t.mock.timers.tick(60_000)
    assert.equal(sent.length, 1)
    assert.deepEqual(events, [['ready'], ['start', 'one'], ['stop', 'one']])
    assert.equal(socket.readyState, WebSocket.CLOSED)
    assert.equal(socket.ping.mock.callCount(), 0)
})

test('connection, protocol and buffer failures close once without exposing diagnostic details', t => {
    const unconfigured = fixture(t, {})
    assert.equal(unconfigured.input.configured, false)
    assert.equal(unconfigured.connect.mock.callCount(), 0)
    assert.equal(unconfigured.events[0][0], 'error')
    for (const error of ['provider', 'network', 'json', 'frame', 'congestion']) {
        const { events, ready, socket, stream, emit } = fixture(t)
        ready()
        if (error === 'provider') emit('error', { error: { message: 'private' } })
        if (error === 'network') socket.emit('error', new Error('private'))
        if (error === 'json') socket.emit('message', 'private')
        if (error === 'frame') stream.append(Buffer.alloc(2559))
        if (error === 'congestion') {
            socket.bufferedAmount = 100_000
            stream.append(frame)
        }
        assert.equal(socket.readyState, WebSocket.CLOSED)
        assert.deepEqual(events.map(([type]) => type), ['ready', 'error'])
        assert.doesNotMatch(events[1][1], /private|offline-key/)
    }
})

test('ASR accepts pong during silence and closes a stale connection', t => {
    t.mock.timers.enable({ apis: ['setInterval', 'Date'] })
    const { events, socket, ready } = fixture(t)
    ready()
    t.mock.timers.tick(15_000)
    assert.equal(socket.ping.mock.callCount(), 1)
    socket.emit('pong')
    t.mock.timers.tick(30_000)
    assert.equal(socket.readyState, WebSocket.OPEN)
    t.mock.timers.tick(15_000)
    assert.equal(socket.readyState, WebSocket.CLOSED)
    assert.match(events.at(-1)[1], /连接超时/)
})
