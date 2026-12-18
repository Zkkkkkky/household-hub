import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { createChatSpeech } from './public/chat-speech.js'

const pcm = { 'Content-Type': 'audio/pcm;rate=24000;channels=1' }

function fixture(t, response) {
    const sources = []
    const contexts = []
    const page = Object.assign(new EventTarget(), { hidden: false })
    const settings = { voice: 'Sunny', stamp: 'stamp' }
    class AudioContext {
        state = 'suspended'
        currentTime = 0
        constructor() { contexts.push(this) }
        async resume() { this.state = 'running' }
        async close() { this.state = 'closed' }
        createBuffer(channels, length, rate) {
            const samples = new Float32Array(length)
            return { channels, rate, samples, getChannelData: () => samples }
        }
        createBufferSource() {
            const source = {
                connect() {}, start(at) { this.at = at },
                disconnect() { this.disconnected = true },
                stop() { this.stopped = true },
            }
            sources.push(source)
            return source
        }
    }
    const fetch = t.mock.fn(response)
    const onExpired = t.mock.fn()
    const errors = []
    const changes = []
    for (const [key, value] of Object.entries({ document: page, AudioContext, fetch })) {
        const before = Object.getOwnPropertyDescriptor(globalThis, key)
        Object.defineProperty(globalThis, key, { value, configurable: true })
        t.after(() => {
            if (before) Object.defineProperty(globalThis, key, before)
            else delete globalThis[key]
        })
    }
    const speech = createChatSpeech({
        getVoice: () => settings.voice, getSessionStamp: () => settings.stamp,
        onError: message => errors.push(message), onExpired, onChange: active => changes.push(active),
    })
    t.after(speech.dispose)
    return { speech, fetch, errors, changes, onExpired, sources, settings, contexts, page }
}

test('gesture unlocks audio only and speech posts the reply ticket with the current session and voice', async t => {
    let feed
    const stream = new ReadableStream({ start(controller) { feed = controller } })
    const { speech, fetch, sources, contexts, errors, changes } = fixture(t, () => new Response(stream, { headers: pcm }))
    assert.ok(speech.enableGesture())
    assert.equal(contexts[0].state, 'running')
    assert.equal(fetch.mock.callCount(), 0)
    const done = speech.speak('ticket')
    assert.ok(speech.playing)
    feed.enqueue(Uint8Array.of(0))
    feed.enqueue(Uint8Array.of(192, 255, 127))
    feed.enqueue(new Uint8Array(4797))
    await setImmediate()
    const [url, request] = fetch.mock.calls[0].arguments
    assert.equal(url, '/api/voice/synthesize')
    assert.equal(request.method, 'POST')
    assert.equal(request.headers['X-Dashboard-Session'], 'stamp')
    assert.deepEqual(JSON.parse(request.body), { speechId: 'ticket', voice: 'Sunny', sessionStamp: 'stamp' })
    assert.equal(sources.length, 1)
    assert.equal(sources[0].buffer.rate, 24000)
    assert.equal(sources[0].buffer.channels, 1)
    assert.deepEqual([...sources[0].buffer.samples.slice(0, 2)], [-0.5, 32767 / 32768])
    feed.enqueue(Uint8Array.of(128))
    feed.close()
    await setImmediate()
    assert.equal(sources[1].buffer.samples[0], -1)
    assert.equal(sources[1].at, sources[0].at + 0.1)
    sources[0].onended()
    assert.ok(speech.playing)
    sources[1].onended()
    assert.equal(await done, true)
    assert.equal(speech.playing, false)
    assert.ok(sources.every(source => source.disconnected))
    assert.deepEqual(changes, [true, false])
    assert.deepEqual(errors, [])
})

test('a new reply aborts stale fetch, stop silences queued sources and dispose releases the reusable context', async t => {
    const late = Promise.withResolvers()
    const { speech, fetch, onExpired, sources, contexts, settings, errors } = fixture(t, () => late.promise)
    speech.enableGesture()
    const first = speech.speak('first')
    await setImmediate()
    settings.voice = ''
    fetch.mock.mockImplementation(() => new Response(new Uint8Array(9600), { headers: pcm }))
    const next = speech.speak('next')
    assert.equal(await first, false)
    assert.ok(fetch.mock.calls[0].arguments[1].signal.aborted)
    late.resolve(new Response(null, { status: 401 }))
    await setImmediate()
    assert.equal(onExpired.mock.callCount(), 0)
    assert.equal(JSON.parse(fetch.mock.calls[1].arguments[1].body).voice, undefined)
    assert.equal(sources.length, 2)
    speech.stop()
    assert.equal(await next, false)
    assert.ok(sources.every(s => s.stopped && s.disconnected && !s.onended))
    assert.equal(contexts[0].state, 'running')
    speech.dispose()
    assert.equal(contexts[0].state, 'closed')
    assert.ok(speech.enableGesture())
    assert.equal(contexts.length, 2)
    assert.deepEqual(errors, [])
})

test('long responses pause reads at 12 seconds of scheduled audio and hiding the page interrupts playback', async t => {
    const { speech, page, sources, fetch, errors } = fixture(t,
        () => new Response(new Uint8Array(4800 * 200), { headers: pcm }))
    speech.enableGesture()
    const done = speech.speak('long')
    await setImmediate()
    assert.equal(sources.length, 120)
    sources[0].onended()
    await setImmediate()
    assert.equal(sources.length, 121)
    page.hidden = true
    page.dispatchEvent(new Event('visibilitychange'))
    assert.equal(await done, false)
    await setImmediate()
    assert.equal(sources.length, 121)
    assert.ok(sources.slice(1).every(source => source.stopped))
    assert.ok(fetch.mock.calls[0].arguments[1].signal.aborted)
    assert.equal(await speech.speak('hidden'), false)
    assert.equal(fetch.mock.callCount(), 1)
    assert.deepEqual(errors, [])
})

test('unauthorized, malformed, empty and interrupted responses never read errors aloud', async t => {
    const responses = [
        new Response(null, { status: 401 }),
        new Response('private', { status: 503 }),
        new Response('private', { headers: { 'Content-Type': 'audio/pcm;rate=16000;channels=1' } }),
        new Response(new Uint8Array(), { headers: pcm }),
        new Response(new Uint8Array(3), { headers: pcm }),
        new Response(new ReadableStream({ start(c) { c.error(new Error('private')) } }), { headers: pcm }),
    ]
    const { speech, onExpired, errors, sources } = fixture(t, () => responses.shift())
    speech.enableGesture()
    while (responses.length) assert.equal(await speech.speak('test'), false)
    assert.equal(onExpired.mock.callCount(), 1)
    assert.equal(errors.length, 5)
    assert.ok(errors.every(message => /语音/.test(message) && !message.includes('private')))
    assert.equal(sources.length, 0)
    assert.equal(speech.playing, false)
})

test('an idle stream times out and cancels the reader without leaving scheduled audio', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const cancel = t.mock.fn()
    const body = new ReadableStream({ start(c) { c.enqueue(new Uint8Array(4800)) }, cancel })
    const { speech, sources, errors } = fixture(t, () => new Response(body, { headers: pcm }))
    speech.enableGesture()
    const done = speech.speak('test')
    await setImmediate()
    t.mock.timers.tick(50_000)
    assert.equal(await done, false)
    assert.ok(sources[0].stopped)
    assert.equal(cancel.mock.callCount(), 1)
    assert.match(errors[0], /超时/)
})

test('a stale login or unavailable output never starts speaking or requests microphone access', async t => {
    const late = Promise.withResolvers()
    const { speech, fetch, settings, sources, errors, contexts } = fixture(t, () => late.promise)
    assert.equal(await speech.speak('no-gesture'), false)
    assert.match(errors[0], /音频权限/)
    assert.equal(fetch.mock.callCount(), 0)
    speech.enableGesture()
    const done = speech.speak('old')
    await setImmediate()
    settings.stamp = 'different'
    late.resolve(new Response(new Uint8Array(4800), { headers: pcm }))
    assert.equal(await done, false)
    assert.equal(sources.length, 0)
    assert.equal(errors.length, 1)
    contexts[0].resume = async () => { throw new Error('private') }
    speech.enableGesture()
    assert.equal(await speech.speak('blocked'), false)
    assert.match(errors[1], /音频权限/)
    assert.equal(fetch.mock.callCount(), 1)
})
