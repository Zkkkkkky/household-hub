import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { createVoice } from './public/voice.js'

class Element extends EventTarget {
    attributes = new Map()
    setAttribute(key, value) { this.attributes.set(key, value) }
    getAttribute(key) { return this.attributes.get(key) }
    setPointerCapture(id) { this.captured = id }
    hasPointerCapture(id) { return this.captured === id }
    releasePointerCapture(id) {
        this.captured = null
        this.fire('lostpointercapture', { pointerId: id })
    }
    fire(type, detail = {}) {
        const event = Object.assign(new Event(type, { cancelable: true }), detail)
        this.dispatchEvent(event)
        return event
    }
}

function fixture(t) {
    const nodes = new Map()
    function byId(id) {
        assert.ok(['voice-mic', 'voice-cancel', 'voice-feedback', 'voice-status'].includes(id))
        if (!nodes.has(id)) nodes.set(id, new Element())
        return nodes.get(id)
    }
    const mic = byId('voice-mic')
    const permission = Promise.withResolvers()
    const recognized = Promise.withResolvers()
    const track = { stop: t.mock.fn() }
    const getUserMedia = t.mock.fn(() => permission.promise)
    const close = t.mock.fn(async () => {})
    const port = { postMessage: t.mock.fn(), close: t.mock.fn() }
    class AudioWorkletNode {
        port = port
        connect() {}
        disconnect() {}
    }
    class OfflineAudioContext {
        constructor(channels, length, rate) {
            assert.deepEqual([channels, rate], [1, 16000])
            this.length = length
        }
        createBufferSource() { return { connect() {}, start() {} } }
        createBuffer(channels, length, rate) {
            assert.deepEqual([channels, rate], [1, 48000])
            return { copyToChannel: data => { this.samples = data } }
        }
        async startRendering() {
            assert.equal(this.samples.length, this.length * 3)
            return { getChannelData: () => this.samples.filter((_, i) => i % 3 === 0) }
        }
    }
    const globals = {
        window: Object.assign(new EventTarget(), { isSecureContext: true, AudioWorkletNode, OfflineAudioContext }),
        document: { hidden: false },
        navigator: { mediaDevices: { getUserMedia } },
        AudioWorkletNode, OfflineAudioContext,
        AudioContext: class {
            sampleRate = 48000
            audioWorklet = { async addModule(path) { assert.equal(path, '/voice-capture.js') } }
            async resume() {}
            createMediaStreamSource() { return { connect() {} } }
            close = close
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
    const session = { enabled: true, configured: true, stamp: 'session-a' }
    const jsonRequest = t.mock.fn(() => recognized.promise)
    const beforeStart = t.mock.fn()
    const onRelease = t.mock.fn()
    const onExpired = t.mock.fn()
    const onText = t.mock.fn(() => assert.ok(!voice.busy && !mic.disabled))
    const renderSession = () => voice.render(session.enabled, session.configured)
    const voice = createVoice({ byId, jsonRequest, renderSession, beforeStart, onRelease, onExpired, onText, getSessionStamp: () => session.stamp })
    renderSession()
    t.after(() => voice.stop())
    const pointer = (type, detail) => mic.fire(type, {
        pointerId: 1, clientY: 250, pointerType: 'touch', button: 0, isPrimary: true, ...detail,
    })
    const touch = (type, identifier = 0, clientY = 250) => {
        const point = { identifier, clientY }
        return mic.fire(type, { changedTouches: [point], touches: /end|cancel/.test(type) ? [] : [point] })
    }
    const allow = async () => {
        permission.resolve({ getTracks: () => [track] })
        await setImmediate()
    }
    const samples = new Float32Array(12000)
    samples.set([1, 0, 0, -1, 0, 0, 0.5])
    const deliver = (data = samples) => port.onmessage({ data })
    return {
        voice, session, renderSession, permission, getUserMedia, recognized, track, close, jsonRequest, beforeStart,
        onText, onExpired, onRelease, mic, pointer, touch, port, allow, deliver, cancel: byId('voice-cancel'), status: byId('voice-status'),
    }
}

test('a native hold survives long-press pointer cancellation, focus loss and other fingers until the original touch ends', async t => {
    const ui = fixture(t)
    window.ontouchstart = null
    ui.pointer('pointerdown')
    assert.equal(ui.getUserMedia.mock.callCount(), 0)
    assert.ok(ui.touch('touchstart').defaultPrevented)
    for (const type of ['pointercancel', 'lostpointercapture', 'pointerup']) ui.pointer(type)
    assert.ok(ui.mic.fire('contextmenu').defaultPrevented)
    window.dispatchEvent(new Event('blur'))
    assert.match(ui.status.textContent, /准备麦克风/)
    await ui.allow()
    ui.touch('touchstart', 2)
    ui.touch('touchmove', 2, 100)
    ui.touch('touchend', 2)
    ui.touch('touchcancel', 2)
    ui.pointer('pointerup')
    assert.equal(ui.track.stop.mock.callCount(), 0)
    assert.equal(ui.getUserMedia.mock.callCount(), 1)
    assert.match(ui.status.textContent, /录音中/)
    assert.equal(ui.onRelease.mock.callCount(), 0)
    assert.ok(ui.touch('touchend').defaultPrevented)
    ui.touch('touchend')
    assert.equal(ui.onRelease.mock.callCount(), 1)
    assert.equal(ui.track.stop.mock.callCount(), 1)
    assert.equal(ui.port.postMessage.mock.callCount(), 1)
    ui.deliver()
    await setImmediate()
    assert.equal(ui.jsonRequest.mock.callCount(), 1)
    ui.recognized.resolve({ text: '你好' })
    await setImmediate()
    assert.equal(ui.onText.mock.callCount(), 1)
})

test('native cancellation, sliding away, hiding or losing the login stop the track without sending', async t => {
    const ui = fixture(t)
    for (const action of [
        () => ui.touch('touchcancel'),
        () => { ui.touch('touchmove', 0, 185); ui.touch('touchend', 0, 185) },
        () => { document.hidden = true; window.dispatchEvent(new Event('blur')) },
        () => { ui.session.stamp += 'b'; ui.renderSession() },
    ]) {
        ui.touch('touchstart')
        await ui.allow()
        const count = ui.track.stop.mock.callCount()
        action()
        document.hidden = false
        ui.touch('touchend')
        assert.equal(ui.voice.busy, false)
        assert.equal(ui.track.stop.mock.callCount(), count + 1)
    }
    assert.equal(ui.onRelease.mock.callCount(), 0)
    assert.equal(ui.jsonRequest.mock.callCount(), 0)
})

test('a timed-out microphone permission cannot revive a touch recording', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const ui = fixture(t)
    ui.touch('touchstart')
    t.mock.timers.tick(15000)
    assert.match(ui.status.textContent, /准备超时/)
    await ui.allow()
    assert.equal(ui.track.stop.mock.callCount(), 1)
    assert.equal(ui.voice.busy, false)
    assert.equal(ui.jsonRequest.mock.callCount(), 0)
})

test('a lost touch end never sends a recording after the 30 second cap', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const ui = fixture(t)
    ui.touch('touchstart')
    await ui.allow()
    ui.deliver()
    assert.equal(ui.track.stop.mock.callCount(), 1)
    assert.match(ui.status.textContent, /已录满/)
    t.mock.timers.tick(30000)
    assert.equal(ui.voice.busy, false)
    ui.touch('touchend')
    assert.equal(ui.jsonRequest.mock.callCount(), 0)
})

test('primary hold captures the pointer and only a matching release sends one PCM recording for recognition', async t => {
    const ui = fixture(t)
    ui.mic.fire('click')
    ui.pointer('pointerdown', { button: 2 })
    ui.pointer('pointerdown', { isPrimary: false })
    assert.equal(ui.getUserMedia.mock.callCount(), 0)
    assert.ok(ui.pointer('pointerdown').defaultPrevented)
    assert.equal(ui.beforeStart.mock.callCount(), 1)
    assert.ok(ui.voice.busy && !ui.mic.disabled)
    assert.equal(ui.mic.captured, 1)
    await ui.allow()
    assert.equal(ui.mic.getAttribute('aria-pressed'), 'true')
    assert.match(ui.status.textContent, /录音中.*松开发送.*上滑取消/)
    ui.pointer('pointerdown', { pointerId: 2 })
    ui.pointer('pointerup', { pointerId: 2 })
    assert.equal(ui.port.postMessage.mock.callCount(), 0)
    ui.pointer('pointerup')
    ui.mic.releasePointerCapture(1)
    ui.pointer('pointerup')
    ui.mic.fire('click')
    assert.deepEqual(ui.port.postMessage.mock.calls.map(c => c.arguments), [['stop']])
    assert.equal(ui.getUserMedia.mock.callCount(), 1)
    assert.match(ui.status.textContent, /正在识别/)
    assert.equal(ui.mic.getAttribute('aria-pressed'), 'false')
    assert.equal(ui.track.stop.mock.callCount(), 1)
    ui.deliver()
    await setImmediate()
    assert.ok(ui.mic.disabled && ui.voice.busy)
    assert.equal(ui.close.mock.callCount(), 1)
    assert.equal(ui.track.stop.mock.callCount(), 1)
    const [path, { method, headers, body }] = ui.jsonRequest.mock.calls[0].arguments
    assert.equal(path, '/api/voice/recognize')
    assert.equal(method, 'POST')
    assert.equal(headers['Content-Type'], 'audio/pcm;rate=16000;channels=1')
    assert.equal(headers['X-Dashboard-Session'], 'session-a')
    assert.equal(body.byteLength, 8000)
    const pcm = new DataView(body)
    assert.deepEqual([0, 2, 4].map(offset => pcm.getInt16(offset, true)), [32767, -32768, 16384])
    ui.recognized.resolve({ text: '  请打开灯。  ' })
    await setImmediate()
    assert.deepEqual(ui.onText.mock.calls.map(c => c.arguments), [['请打开灯。']])
    assert.equal(ui.voice.busy, false)
})

test('a release before microphone permission stops late tracks and never resumes recording', async t => {
    const ui = fixture(t)
    ui.pointer('pointerdown', { pointerType: 'mouse' })
    ui.pointer('pointerup', { pointerType: 'mouse' })
    assert.match(ui.status.textContent, /麦克风还没准备好/)
    await ui.allow()
    assert.equal(ui.close.mock.callCount(), 1)
    assert.equal(ui.track.stop.mock.callCount(), 1)
    assert.equal(ui.jsonRequest.mock.callCount(), 0)
    assert.equal(ui.voice.busy, false)
})

test('denied permission releases pointer capture and offers a retry', async t => {
    const ui = fixture(t)
    ui.pointer('pointerdown')
    ui.permission.reject(new DOMException('private detail', 'NotAllowedError'))
    await setImmediate()
    assert.match(ui.status.textContent, /权限被拒绝/)
    assert.match(ui.status.textContent, /浏览器/)
    assert.ok(!ui.voice.busy && !ui.mic.disabled && !ui.mic.captured)
    assert.equal(ui.close.mock.callCount(), 1)
    assert.equal(ui.jsonRequest.mock.callCount(), 0)
})

for (const [name, hint] of [
    ['NotAllowedError', /设置.*家庭管家.*权限/],
    ['NotReadableError', /其他通话或录音.*更新家庭管家/],
    ['NotFoundError', /未找到可用的麦克风/],
]) {
    test('Android hold gives actionable instructions for ' + name + ' and never sends audio', async t => {
        const ui = fixture(t)
        navigator.userAgent = 'Mobile HouseholdAndroid/1'
        ui.touch('touchstart')
        ui.permission.reject(new DOMException('private detail', name))
        await setImmediate()
        ui.touch('touchend')
        assert.match(ui.status.textContent, hint)
        assert.doesNotMatch(ui.status.textContent, /浏览器|private detail/)
        assert.equal(ui.getUserMedia.mock.callCount(), 1)
        assert.equal(ui.jsonRequest.mock.callCount(), 0)
        assert.equal(ui.close.mock.callCount(), 1)
        assert.ok(!ui.voice.busy && !ui.mic.disabled)
    })
}

test('sliding up cancels on release, returning before release keeps the recording', async t => {
    const ui = fixture(t)
    for (const cancel of [true, false]) {
        ui.pointer('pointerdown', { pointerType: 'pen' })
        await ui.allow()
        ui.pointer('pointermove', { clientY: 180 })
        assert.match(ui.status.textContent, /松开取消/)
        if (!cancel) ui.pointer('pointermove')
        ui.pointer('pointerup', { clientY: cancel ? 180 : 250 })
        assert.equal(ui.voice.busy, !cancel)
    }
    assert.equal(ui.port.postMessage.mock.callCount(), 1)
    assert.equal(ui.jsonRequest.mock.callCount(), 0)
})

test('pointer cancellation, lost capture, window blur, session change or leaving the page discard all samples', async t => {
    const ui = fixture(t)
    for (const action of [
        () => ui.pointer('pointercancel'), () => ui.mic.releasePointerCapture(1),
        () => window.dispatchEvent(new Event('blur')), () => ui.cancel.fire('click'), () => ui.voice.stop(),
        () => { ui.session.stamp += 'b'; ui.renderSession() },
        () => { document.hidden = true; ui.pointer('pointerup') },
    ]) {
        ui.pointer('pointerdown')
        await ui.allow()
        const late = ui.port.onmessage
        action()
        document.hidden = false
        assert.equal(ui.voice.busy, false)
        late({ data: new Float32Array(12000) })
        ui.pointer('pointerup')
    }
    await setImmediate()
    assert.equal(ui.jsonRequest.mock.callCount(), 0)
    assert.equal(ui.onText.mock.callCount(), 0)
})

test('Escape or losing keyboard focus cancels a Space hold and the later keyup is ignored', async t => {
    const ui = fixture(t)
    for (const cancel of [() => ui.mic.fire('keydown', { key: 'Escape' }), () => ui.mic.fire('blur')]) {
        ui.mic.fire('keydown', { key: ' ' })
        await ui.allow()
        cancel()
        ui.mic.fire('keyup', { key: ' ' })
        assert.equal(ui.voice.busy, false)
    }
    assert.equal(ui.port.postMessage.mock.callCount(), 0)
    assert.equal(ui.jsonRequest.mock.callCount(), 0)
})

test('holding Space ignores repeat and reaching the 30 second cap still requires release', async t => {
    const ui = fixture(t)
    const space = { code: 'Space' }
    assert.ok(ui.mic.fire('keydown', space).defaultPrevented)
    ui.mic.fire('keydown', { ...space, repeat: true })
    await ui.allow()
    ui.deliver(new Float32Array(48000 * 30))
    assert.equal(ui.track.stop.mock.callCount(), 1)
    assert.equal(ui.getUserMedia.mock.callCount(), 1)
    assert.match(ui.status.textContent, /已录满 30 秒.*松开空格/)
    assert.equal(ui.jsonRequest.mock.callCount(), 0)
    ui.mic.fire('keyup', space)
    await setImmediate()
    assert.equal(ui.jsonRequest.mock.calls[0].arguments[1].body.byteLength, 960000)
    ui.cancel.fire('click')
    assert.ok(ui.jsonRequest.mock.calls[0].arguments[1].signal.aborted)
    ui.recognized.resolve({ text: '迟到的回复' })
    await setImmediate()
    assert.equal(ui.onText.mock.callCount(), 0)
})

test('no recording opens without a secure context and configured recognition, and short speech is discarded', async t => {
    const ui = fixture(t)
    window.isSecureContext = false
    ui.pointer('pointerdown')
    assert.match(ui.status.textContent, /HTTPS/)
    window.isSecureContext = true
    ui.voice.render(true, false)
    ui.pointer('pointerdown')
    assert.match(ui.status.textContent, /配置/)
    assert.equal(ui.getUserMedia.mock.callCount(), 0)
    ui.renderSession()
    ui.pointer('pointerdown')
    await ui.allow()
    ui.pointer('pointerup')
    ui.deliver(new Float32Array(3201))
    await setImmediate()
    assert.match(ui.status.textContent, /太短/)
    assert.equal(ui.jsonRequest.mock.callCount(), 0)
    assert.equal(ui.voice.busy, false)
})

for (const cause of ['expired', 'changed', 'empty', 'timeout']) {
    test('no text is sent after recognition is ' + cause, async t => {
        if (cause === 'timeout') t.mock.timers.enable({ apis: ['setTimeout'] })
        const ui = fixture(t)
        ui.pointer('pointerdown')
        await ui.allow()
        ui.pointer('pointerup')
        ui.deliver()
        await setImmediate()
        if (cause === 'expired') ui.recognized.reject(Object.assign(new Error(), { status: 401 }))
        if (cause === 'changed') {
            ui.session.stamp = 'session-b'
            ui.recognized.resolve({ text: '另一个账号的话' })
        }
        if (cause === 'empty') ui.recognized.resolve({ text: ' … ？' })
        if (cause === 'timeout') {
            t.mock.timers.tick(20000)
            assert.match(ui.status.textContent, /超时/)
            assert.ok(ui.jsonRequest.mock.calls[0].arguments[1].signal.aborted)
        }
        await setImmediate()
        assert.equal(ui.onExpired.mock.callCount(), Number(cause === 'expired'))
        assert.equal(ui.onText.mock.callCount(), 0)
        assert.equal(ui.voice.busy, false)
    })
}
