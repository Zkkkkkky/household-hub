import assert from 'node:assert/strict'
import { EventEmitter, getEventListeners } from 'node:events'
import test from 'node:test'
import { WebSocket } from 'ws'
import { createSpeechOutput, ttsModel } from './voice-tts.mjs'

const env = { DASHSCOPE_API_KEY: 'test-key', DASHSCOPE_WORKSPACE_ID: 'ws-test' }
const pcm = Buffer.from([0, 1, 2, 3])

function fixture(t) {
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
    const connect = t.mock.fn(() => socket)
    const audio = []
    const output = createSpeechOutput({ env, connect })
    const reply = output.start({ voice: 'Sunny', signal: controller.signal, onAudio: chunk => audio.push(chunk) })
    const event = (type, data = {}) => socket.emit('message', JSON.stringify({ type, ...data }))
    function ready() {
        event('session.created')
        event('session.updated')
    }
    function cleaned() {
        assert.equal(socket.readyState, WebSocket.CLOSED)
        assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
    }
    t.after(() => controller.abort())
    return { reply, audio, socket, controller, connect, event, ready, cleaned, sent }
}

test('standalone TTS streams text and PCM across multiple automatic commits until session.finished', async t => {
    const { reply, audio, connect, event, ready, cleaned, sent } = fixture(t)
    const [url, options] = connect.mock.calls[0].arguments
    assert.equal(ttsModel, 'qwen3-tts-flash-realtime')
    assert.equal(url, 'wss://ws-test.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime?model=' + ttsModel)
    assert.equal(options.headers.Authorization, 'Bearer test-key')
    assert.equal(options.followRedirects, false)
    reply.append('你')
    reply.append('好。')
    assert.deepEqual(sent, [])
    ready()
    event('session.updated')
    assert.deepEqual(sent[0].session, {
        mode: 'server_commit', voice: 'Sunny', response_format: 'pcm', sample_rate: 24000, language_type: 'Chinese',
    })
    assert.equal(sent[1].text, '你好。')
    event('response.audio.delta', { delta: pcm.toString('base64') })
    assert.deepEqual(audio, [pcm])
    event('response.done', { response: { status: 'completed' } })
    reply.append('现在是下午。')
    assert.equal(sent[2].text, '现在是下午。')
    assert.equal(reply.finish(), reply.done)
    reply.finish()
    reply.append('不应再合成')
    assert.deepEqual(sent.map(item => item.type), [
        'session.update', 'input_text_buffer.append', 'input_text_buffer.append', 'session.finish',
    ])
    assert.ok(sent.every(item => item.event_id))
    assert.equal(new Set(sent.map(item => item.event_id)).size, sent.length)
    assert.doesNotMatch(JSON.stringify(sent), /test-key|ws-test/)
    event('response.audio.delta', { delta: pcm.toString('base64') })
    event('session.finished')
    await reply.done
    event('response.audio.delta', { delta: pcm.toString('base64') })
    assert.deepEqual(audio, [pcm, pcm])
    cleaned()
})

test('a short answer can finish before TTS is ready', async t => {
    const { reply, ready, event, sent, cleaned } = fixture(t)
    reply.append('好的。')
    reply.finish()
    event('session.created')
    assert.equal(sent.length, 1)
    ready()
    assert.deepEqual(sent.map(item => item.type), ['session.update', 'input_text_buffer.append', 'session.finish'])
    event('response.audio.delta', { delta: pcm.toString('base64') })
    event('session.finished')
    await reply.done
    cleaned()
})

test('an interrupted reply stops sending and playing even before setup or while draining', async t => {
    for (const stage of ['connecting', 'ready', 'draining']) {
        const { reply, audio, controller, event, sent, ready, cleaned } = fixture(t)
        reply.append('前一句')
        if (stage !== 'connecting') ready()
        if (stage === 'draining') reply.finish()
        const count = sent.length
        controller.abort()
        ready()
        event('response.audio.delta', { delta: pcm.toString('base64') })
        reply.append('后一句')
        await assert.rejects(reply.finish(), { name: 'AbortError' })
        assert.equal(sent.length, count)
        assert.deepEqual(audio, [])
        cleaned()
    }
})

test('timeouts, malformed audio, failed output and early closure reject without exposing upstream details', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    for (const reason of ['connect', 'idle', 'format', 'closed', 'error', 'odd', 'bad', 'failed', 'empty']) {
        const { reply, audio, socket, event, ready, cleaned } = fixture(t)
        reply.append('待合成内容')
        reply.finish()
        if (reason === 'format') {
            event('session.created')
            event('session.updated', { session: { response_format: 'mp3' } })
        } else if (reason !== 'connect') ready()
        if (reason === 'closed') socket.close()
        if (reason === 'error') event('error', { error: { message: 'private test-key' } })
        if (reason === 'odd') event('response.audio.delta', { delta: 'AQ==' })
        if (reason === 'bad') event('response.audio.delta', { delta: 'invalid!!' })
        if (reason === 'failed') event('response.done', { response: { status: 'failed' } })
        if (reason === 'empty') event('session.finished')
        t.mock.timers.tick(30_000)
        await assert.rejects(reply.done, error => {
            assert.match(error.message, ['connect', 'idle'].includes(reason) ? /超时/ : /失败/)
            assert.doesNotMatch(error.message, /private|test-key|待合成内容/)
            return true
        })
        assert.deepEqual(audio, [])
        cleaned()
    }
})

test('no connection is made without credentials or after a preemptive abort', async t => {
    const connect = t.mock.fn()
    const output = createSpeechOutput({ env: {}, connect })
    assert.equal(output.configured, false)
    await assert.rejects(output.start({ signal: new AbortController().signal }).done, /失败/)
    const configured = createSpeechOutput({ env, connect })
    await assert.rejects(configured.start({ signal: AbortSignal.abort() }).done, { name: 'AbortError' })
    assert.equal(connect.mock.callCount(), 0)
})
