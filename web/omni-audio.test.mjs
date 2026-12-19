import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { createOmniAudio, prepareOmniAudio } from './public/omni-audio.js'

test('capture emits 80 ms PCM16LE frames without drift or microphone loopback', () => {
    const source = readFileSync(new URL('./public/omni-capture.js', import.meta.url), 'utf8')
    for (const sampleRate of [16000, 44100, 48000]) {
        const frames = []
        let capture
        runInNewContext(source, {
            sampleRate,
            AudioWorkletProcessor: class {
                port = { postMessage: (buffer, transfer) => frames.push(structuredClone(buffer, { transfer })) }
            },
            registerProcessor(name, Processor) {
                assert.equal(name, 'omni-capture')
                capture = new Processor()
            },
        })
        const output = new Float32Array(128)
        const total = sampleRate * 8 / 10
        for (const value of [1, -1, 0.5]) {
            for (let i = 0; i < total; i += 128) {
                const mic = new Float32Array(Math.min(128, total - i)).fill(value)
                capture.process([[mic]], [[output]])
            }
        }
        assert.equal(frames.length, 30)
        assert.ok(output.every(sample => sample === 0))
        for (const [i, frame] of frames.entries()) {
            assert.equal(frame.byteLength, 2560)
            const expected = [32767, -32768, 16384][Math.floor(i / 10)]
            const pcm = new DataView(frame)
            for (let j = 0; j < 2560; j += 2) assert.equal(pcm.getInt16(j, true), expected)
        }
    }
})

function fixture(t) {
    const permission = Promise.withResolvers()
    const track = { stop: t.mock.fn() }
    const sources = []
    const close = t.mock.fn(async () => {})
    const load = t.mock.fn(async () => {})
    const mic = t.mock.fn(() => permission.promise)
    const port = { close: t.mock.fn() }
    class Node {
        connect(next) { return next }
        disconnect() {}
    }
    class AudioWorkletNode extends Node { port = port }
    const globals = {
        window: { isSecureContext: true, AudioWorkletNode },
        navigator: { mediaDevices: { getUserMedia: mic } },
        AudioWorkletNode,
        AudioContext: class {
            sampleRate = 44100
            currentTime = 0
            close = close
            audioWorklet = { addModule: load }
            async suspend() {}
            async resume() {}
            createMediaStreamSource() { return new Node() }
            createBiquadFilter() { return Object.assign(new Node(), { frequency: {}, Q: {} }) }
            createBufferSource() {
                const node = Object.assign(new Node(), { start: t.mock.fn(), stop: t.mock.fn() })
                sources.push(node)
                return node
            }
            createBuffer(channels, length, rate) {
                const samples = new Float32Array(length)
                return { channels, rate, getChannelData: () => samples }
            }
        },
    }
    for (const [name, value] of Object.entries(globals)) {
        const previous = Object.getOwnPropertyDescriptor(globalThis, name)
        Object.defineProperty(globalThis, name, { value, configurable: true })
        t.after(() => {
            if (previous) Object.defineProperty(globalThis, name, previous)
            else delete globalThis[name]
        })
    }
    const onFrame = t.mock.fn()
    const onError = t.mock.fn()
    const onDrain = t.mock.fn()
    const audio = createOmniAudio({ onFrame, onError, onDrain })
    t.after(audio.stop)
    const allow = () => permission.resolve({ getTracks: () => [track], getAudioTracks: () => [track] })
    return { audio, port, sources, track, close, onFrame, onError, onDrain, allow, permission, load, mic }
}

test('opening the panel prepares only the local worklet, transfers it once on dial and releases abandoned contexts', async t => {
    const ui = fixture(t)
    const abandoned = prepareOmniAudio()
    assert.equal(ui.mic.mock.callCount(), 0)
    abandoned.release()
    assert.equal(ui.close.mock.callCount(), 1)
    assert.equal(abandoned.take(), undefined)
    const prepared = prepareOmniAudio()
    assert.equal(ui.mic.mock.callCount(), 0)
    const audio = createOmniAudio({ prepared, onFrame: ui.onFrame, onError: ui.onError })
    t.after(audio.stop)
    ui.allow()
    assert.equal(await audio.start(), true)
    assert.equal(ui.mic.mock.callCount(), 1)
    assert.equal(ui.load.mock.callCount(), 2)
    assert.equal(prepared.take(), undefined)
    audio.stop()
    assert.equal(ui.close.mock.callCount(), 2)
})

test('cancellation finishes before the permission prompt, and late tracks are released', async t => {
    const ui = fixture(t)
    const ready = ui.audio.start()
    ui.audio.stop()
    assert.equal(await ready, false)
    ui.allow()
    await ui.permission.promise
    assert.equal(ui.track.stop.mock.callCount(), 1)
    assert.equal(ui.close.mock.callCount(), 1)
    assert.equal(ui.onError.mock.callCount(), 0)
})

test('a suspended call resumes after the permission prompt without asking for the microphone again', async t => {
    const ui = fixture(t)
    const resume = t.mock.method(AudioContext.prototype, 'resume', async function () {
        this.state = 'running'
    })
    const ready = ui.audio.start()
    const context = resume.mock.calls[0].this
    context.state = 'suspended'
    ui.allow()
    assert.ok(await ready)
    assert.equal(resume.mock.callCount(), 2)
    assert.equal(context.state, 'running')
    assert.equal(ui.mic.mock.callCount(), 1)
    assert.equal(ui.onError.mock.callCount(), 0)
})

test('a failed WebView worklet is distinguished from microphone denial and releases the stream', async t => {
    const ui = fixture(t)
    navigator.userAgent = 'Mobile HouseholdAndroid/1'
    ui.load.mock.mockImplementation(async () => { throw new DOMException('private URL', 'AbortError') })
    ui.allow()
    assert.equal(await ui.audio.start(), false)
    const error = ui.onError.mock.calls[0].arguments[0]
    assert.match(error.message, /录音组件.*WebView/)
    assert.doesNotMatch(error.message, /private|权限|其他通话/)
    assert.equal(ui.track.stop.mock.callCount(), 1)
    assert.equal(ui.close.mock.callCount(), 1)
})

test('24 kHz playback is contiguous and interrupt stops every queued source, leaving capture live', async t => {
    const ui = fixture(t)
    ui.allow()
    assert.ok(await ui.audio.start())
    const frame = new ArrayBuffer(4800)
    new DataView(frame).setInt16(0, -16384, true)
    ui.audio.play(frame)
    ui.audio.play(frame)
    const [first, second] = ui.sources
    assert.equal(first.buffer.rate, 24000)
    assert.equal(first.buffer.channels, 1)
    assert.equal(first.buffer.getChannelData(0)[0], -0.5)
    const firstTime = first.start.mock.calls[0].arguments[0]
    assert.equal(second.start.mock.calls[0].arguments[0], firstTime + 0.1)
    ui.audio.interrupt()
    assert.ok(ui.sources.every(source => source.stop.mock.callCount() === 1))
    ui.audio.play(frame)
    assert.equal(ui.sources[2].start.mock.calls[0].arguments[0], firstTime)
    const deliver = ui.port.onmessage
    deliver({ data: frame })
    assert.equal(ui.onFrame.mock.calls[0].arguments[0], frame)
    ui.audio.stop()
    ui.audio.stop()
    deliver({ data: frame })
    assert.equal(ui.onFrame.mock.callCount(), 1)
    assert.equal(ui.track.stop.mock.callCount(), 1)
    assert.equal(ui.port.close.mock.callCount(), 1)
    assert.equal(ui.sources[2].stop.mock.callCount(), 1)
    assert.equal(ui.onError.mock.callCount(), 0)
})

test('the output drains after the final buffer, never on interrupted playback', async t => {
    const ui = fixture(t)
    ui.allow()
    assert.ok(await ui.audio.start())
    const frame = new ArrayBuffer(4800)
    ui.audio.play(frame)
    ui.audio.play(frame)
    ui.sources[0].onended()
    assert.equal(ui.audio.playing, true)
    assert.equal(ui.onDrain.mock.callCount(), 0)
    ui.sources[1].onended()
    assert.equal(ui.audio.playing, false)
    assert.equal(ui.onDrain.mock.callCount(), 1)
    ui.audio.play(frame)
    ui.audio.interrupt()
    assert.equal(ui.sources[2].onended, null)
    assert.equal(ui.audio.playing, false)
    assert.equal(ui.onDrain.mock.callCount(), 1)
})

test('permission failures are sanitized and release the context', async t => {
    const ui = fixture(t)
    const ready = ui.audio.start()
    ui.permission.reject(new DOMException('private detail', 'NotAllowedError'))
    assert.equal(await ready, false)
    const error = ui.onError.mock.calls[0].arguments[0]
    assert.match(error.message, /麦克风/)
    assert.doesNotMatch(error.message, /private/)
    assert.equal(ui.close.mock.callCount(), 1)
})

test('malformed audio ends the call and releases both directions', async t => {
    const ui = fixture(t)
    ui.allow()
    assert.ok(await ui.audio.start())
    ui.audio.play(new ArrayBuffer(1))
    assert.equal(ui.onError.mock.callCount(), 1)
    assert.equal(ui.track.stop.mock.callCount(), 1)
    assert.equal(ui.close.mock.callCount(), 1)
})
