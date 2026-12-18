import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { createChatVoice } from './chat-voice.mjs'

class Response extends EventEmitter {
    data = []
    writableLength = 0
    writeHead(status, headers) {
        this.headersSent = true
        this.status = status
        this.headers = headers
    }
    write(chunk) { this.data.push(chunk) }
    end(chunk) {
        if (chunk) this.write(chunk)
        this.writableEnded = true
    }
    destroy() {
        this.destroyed = true
        this.emit('close')
    }
}

function recording(pcm = Buffer.alloc(8000, 20)) {
    const request = new PassThrough()
    request.headers = { 'content-type': 'audio/pcm;rate=16000;channels=1' }
    request.end(pcm)
    return request
}

const audio = Buffer.from([0, 1, 2, 3])

function fixture(t) {
    const session = { sessionStamp: 'login', mustEndAt: Date.now() + 120_000, site: {} }
    const response = new Response()
    const input = { configured: true, transcribe: t.mock.fn(async () => '客厅温度是多少？') }
    const append = t.mock.fn()
    const output = { configured: true, start: t.mock.fn(({ onAudio }) => ({
        append, async finish() { onAudio(audio); onAudio(audio) },
    })) }
    const service = createChatVoice({ input, output, defaultVoice: 'Sunny' })
    function prepare(answer = '请看文字。') {
        return { speechId: service.prepareReply(session, { answer }).speechId, sessionStamp: session.sessionStamp }
    }
    t.after(() => service.clear(session))
    return { service, session, prepare, response, input, output, append }
}

test('tickets speak the visible answer only, strip formatting, use the session voice and stream PCM', async t => {
    const { service, session, response, output, append } = fixture(t)
    const result = {
        answer: '## **客厅**\n- 当前 25 度。 [详情](https://hidden.example)\n```js\nprivate\n```', reasoning: 'private',
        tools: ['private'],
    }
    const { speechId, ...rest } = service.prepareReply(session, result)
    assert.deepEqual(rest, result)
    assert.ok(!result.speechId)
    assert.match(speechId, /^[\w-]{43}$/)
    const payload = { speechId, sessionStamp: session.sessionStamp }
    await service.synthesize(session, payload, response)
    assert.equal(output.start.mock.calls[0].arguments[0].voice, 'Sunny')
    assert.equal(append.mock.calls[0].arguments[0], '客厅 当前 25 度。 详情')
    assert.equal(response.status, 200)
    assert.equal(response.headers['Content-Type'], 'audio/pcm;rate=24000;channels=1')
    assert.equal(response.headers['Cache-Control'], 'no-store')
    assert.deepEqual(response.data, [audio, audio])
    assert.ok(response.writableEnded)
    assert.equal(response.listenerCount('close'), 0)
    await assert.rejects(service.synthesize(session, payload, new Response()), { status: 410 })
    assert.equal(output.start.mock.callCount(), 1)
})

test('a ticket cannot be used to synthesize arbitrary text, unknown voices, or another login’s answer', async t => {
    const { service, session, response, prepare, output } = fixture(t)
    const payload = prepare()
    for (const extra of [{ text: '任意内容' }, { voice: 'Tina' }, { voice: ['Sunny'] }]) {
        await assert.rejects(service.synthesize(session, { ...payload, ...extra }, response), { status: 400 })
    }
    await assert.rejects(service.synthesize({ ...session }, payload, response), { status: 410 })
    await assert.rejects(service.synthesize(session, { ...payload, sessionStamp: 'other' }, response), { status: 410 })
    assert.equal(output.start.mock.callCount(), 0)
    await service.synthesize(session, { ...payload, voice: 'Cherry' }, response)
    assert.equal(output.start.mock.calls[0].arguments[0].voice, 'Cherry')
})

test('only the latest ticket is retained, for at most one minute or until revocation', async t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 10_000 })
    const { service, session, response, prepare, output } = fixture(t)
    const invalid = token => assert.rejects(service.synthesize(session, token, response), { status: 410 })
    const older = prepare()
    const newer = prepare()
    assert.notEqual(older.speechId, newer.speechId)
    await invalid(older)
    t.mock.timers.tick(60_000)
    await invalid(newer)
    const revoked = prepare()
    service.clear(session)
    await invalid(revoked)
    const changed = prepare()
    session.sessionStamp = 'other'
    await invalid({ ...changed, sessionStamp: 'other' })
    assert.equal(prepare('```code only```').speechId, undefined)
    session.ended = true
    assert.equal(prepare().speechId, undefined)
    await assert.rejects(service.synthesize(session, changed, response), { status: 401 })
    assert.equal(output.start.mock.callCount(), 0)
})

test('long answers play through in order, splitting at sentence boundaries', async t => {
    const { service, session, prepare, response, append } = fixture(t)
    const rest = '回复。'.repeat(400)
    await service.synthesize(session, prepare('3*5=15。' + rest), response)
    const parts = append.mock.calls.map(call => call.arguments[0])
    assert.equal(parts.length, 3)
    assert.ok(parts.every(part => part.length <= 500 && part.endsWith('。')))
    assert.equal(parts.join(''), '3乘5=15。' + rest)
})

test('stopping playback cancels the rest of a long reply while the browser is busy', async t => {
    const { service, session, prepare, response, output } = fixture(t)
    response.writableNeedDrain = true
    const playback = service.synthesize(session, prepare('很长的回复。'.repeat(200)), response)
    await setImmediate()
    assert.equal(response.listenerCount('drain'), 1)
    response.destroy()
    await playback
    assert.equal(response.listenerCount('drain'), 0)
    assert.equal(output.start.mock.callCount(), 1)
})

test('recognition validates the submitted PCM and returns only the transcript', async t => {
    const { service, session, input, response } = fixture(t)
    for (const [length, status] of [[500, 400], [960002, 413], [8000, 422]]) {
        await assert.rejects(service.recognize(session, recording(Buffer.alloc(length)), response), { status })
    }
    const wrongType = recording()
    wrongType.headers['content-type'] = 'text/plain'
    await assert.rejects(service.recognize(session, wrongType, response), { status: 415 })
    assert.equal(input.transcribe.mock.callCount(), 0)
    const pcm = Buffer.alloc(16000, 20)
    await service.recognize(session, recording(pcm), response)
    assert.deepEqual(input.transcribe.mock.calls[0].arguments[0], pcm)
    assert.deepEqual(JSON.parse(response.data[0]), { text: '客厅温度是多少？' })
    assert.equal(response.status, 200)
    assert.equal(response.listenerCount('close'), 0)
})

test('cancel, clear and expiration discard late recognition and audio and enforce one job per direction', async t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 10_000 })
    for (const mode of ['close', 'clear', 'expire']) {
        const { service, session, prepare, response, input, output } = fixture(t)
        const player = new Response()
        const pending = Promise.withResolvers()
        input.transcribe.mock.mockImplementation(() => pending.promise)
        output.start.mock.mockImplementation(() => ({ append() {}, finish: () => pending.promise }))
        const first = service.recognize(session, recording(), response)
        const second = service.synthesize(session, prepare(), player)
        await setImmediate()
        await assert.rejects(service.recognize(session, recording(), new Response()), { status: 429 })
        await assert.rejects(service.synthesize(session, prepare(), new Response()), { status: 429 })
        if (mode === 'close') {
            response.destroy()
            player.destroy()
        } else if (mode === 'clear') service.clear(session)
        else t.mock.timers.tick(120_000)
        const { signal, onAudio } = output.start.mock.calls[0].arguments[0]
        assert.ok(signal.aborted)
        assert.ok(input.transcribe.mock.calls[0].arguments[1].aborted)
        onAudio(audio)
        pending.resolve('迟到的转写')
        const states = await Promise.allSettled([first, second])
        for (const result of states) {
            if (mode === 'close') assert.equal(result.status, 'fulfilled')
            else assert.equal(result.reason?.status, mode === 'clear' ? 403 : 401)
        }
        assert.deepEqual(response.data, [])
        assert.deepEqual(player.data, [])
    }
})

test('provider failures do not reveal secrets and a failed stream is destroyed without JSON or replay', async t => {
    const { service, input, output, session, prepare, response } = fixture(t)
    const fail = () => { throw Object.assign(new Error('private'), { status: 401 }) }
    const safe = err => err.status === 502 && !err.message.includes('private')
    input.transcribe.mock.mockImplementation(fail)
    await assert.rejects(service.recognize(session, recording(), response), safe)
    output.start.mock.mockImplementation(fail)
    const payload = prepare()
    await assert.rejects(service.synthesize(session, payload, response), safe)
    await assert.rejects(service.synthesize(session, payload, response), { status: 410 })
    assert.equal(response.headersSent, undefined)
    output.start.mock.mockImplementation(({ onAudio }) => ({
        append() {}, async finish() { onAudio(audio); fail() },
    }))
    await service.synthesize(session, prepare(), response)
    assert.deepEqual(response.data, [audio])
    assert.ok(response.destroyed)
    assert.ok(!response.writableEnded)
})
