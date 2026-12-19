import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { createOmni } from './public/omni.js'
import { createOmniPicker } from './public/omni-picker.js'
import { omniVoices } from './omni-voices.mjs'

class Button extends EventTarget {
    dataset = {}
    attributes = new Map()
    setAttribute(key, value) { this.attributes.set(key, value) }
    click() { this.dispatchEvent(new Event('click')) }
}

function fixture(t, { configured = true, start = async () => true, picker, voiceMemory = false, jsonRequest, legacy = false, dialog = false } = {}) {
    const sockets = []
    const devices = []
    const timings = []
    jsonRequest ??= t.mock.fn(async () => ({ ok: true, protocol: 'household-voice.' + 'a'.repeat(43) }))
    class Socket {
        static OPEN = 1
        static CLOSING = 2
        readyState = 1
        bufferedAmount = 0
        send = t.mock.fn()
        close = t.mock.fn()
        constructor(url, protocol) {
            this.url = url
            this.protocol = protocol
            sockets.push(this)
        }
        event(type, data) { this.onmessage({ data: JSON.stringify({ type, ...data }) }) }
    }
    globalThis.window = { isSecureContext: true, location: { href: 'https://example.test:8443/#agent' } }
    t.after(() => { delete globalThis.window })
    t.mock.property(globalThis, 'WebSocket', Socket)
    const nodes = new Map()
    function byId(id) {
        if (!nodes.has(id)) nodes.set(id, new Button())
        return nodes.get(id)
    }
    const options = { enabled: true, configured, voiceMemory, memberAvailable: true, sessionStamp: 'demo-session', callModel: 'demo-model' }
    const beforeStart = t.mock.fn()
    const onTranscript = t.mock.fn()
    const onControlResult = t.mock.fn()
    const onExpired = t.mock.fn()
    const onChange = t.mock.fn(() => omni.render(options))
    const omni = createOmni({
        byId, beforeStart, onTranscript, onControlResult, onExpired, onChange, picker, jsonRequest, legacy,
        ...(dialog && { onEnableMemory(enabled) {
            options.voiceMemory = enabled
            omni.render(options)
        } }),
        recordTiming: (...args) => timings.push(args),
        createAudio(callbacks) {
            const device = { ...callbacks, start: t.mock.fn(start), play: t.mock.fn(), interrupt: t.mock.fn(), stop: t.mock.fn() }
            devices.push(device)
            return device
        },
    })
    omni.render(options)
    t.after(() => omni.stop())
    return {
        omni, sockets, devices, beforeStart, onTranscript, onControlResult, onExpired, onChange, timings, jsonRequest,
        memory: byId('omni-memory'), personal: byId('omni-personal'), options,
        toggle: byId('omni-toggle'), label: byId('omni-label'), mute: byId('omni-mute'), status: byId('omni-status'),
    }
}

test('unconfigured and insecure calls never request microphone access', t => {
    const ui = fixture(t, { configured: false })
    ui.toggle.click()
    assert.match(ui.status.textContent, /文字模型.*百炼语音服务/)
    window.isSecureContext = false
    ui.omni.render({ enabled: true, configured: true })
    ui.toggle.click()
    assert.match(ui.status.textContent, /HTTPS/)
    assert.equal(ui.devices.length, 0)
    assert.equal(ui.sockets.length, 0)
    assert.equal(ui.beforeStart.mock.callCount(), 0)
})

test('legacy household calls recheck the same account, never downgrade a remote or personal grant', async t => {
    const session = { authenticated: true, sessionStamp: 'demo-session' }
    const jsonRequest = t.mock.fn(async path => path === '/api/session' ? session : { ok: false })
    const ui = fixture(t, { jsonRequest, legacy: true, voiceMemory: true })
    ui.toggle.click()
    await setImmediate()
    assert.equal(ui.sockets[0].protocol, undefined)
    ui.omni.stop()
    ui.personal.checked = true
    ui.toggle.click()
    await setImmediate()
    ui.options.remote = true
    ui.omni.render(ui.options)
    ui.toggle.click()
    await setImmediate()
    ui.options.remote = false
    ui.omni.render(ui.options)
    session.sessionStamp = 'other'
    ui.toggle.click()
    await setImmediate()
    assert.equal(ui.sockets.length, 1)
    assert.deepEqual(jsonRequest.mock.calls.map(item => item.arguments[0]), [
        '/api/session', '/api/voice/memory-access', '/api/voice/access', '/api/session',
    ])
})

test('the dialog only enables personal calls after microphone permission, never falls back to a shared grant', async t => {
    let permission = false
    const jsonRequest = t.mock.fn(async () => ({ ok: false }))
    const ui = fixture(t, { dialog: true, start: async () => permission, jsonRequest })
    assert.equal(ui.personal.textContent, '开启并拨打个人通话')
    ui.personal.click()
    await setImmediate()
    assert.equal(jsonRequest.mock.callCount(), 0)
    permission = true
    ui.personal.click()
    await setImmediate()
    assert.deepEqual(jsonRequest.mock.calls.map(call => call.arguments[0]), ['/api/memories'])
    assert.equal(ui.devices[1].stop.mock.callCount(), 1)
    assert.equal(ui.sockets.length, 0)
    assert.equal(ui.options.voiceMemory, false)
    assert.match(ui.status.textContent, /无法开启个人通话/)
})

test('a remote or unidentified member cannot opt in from the call dialog, and an active call stops on revocation', async t => {
    const jsonRequest = t.mock.fn(async () => ({ ok: true, protocol: 'household-memory.' + 'r'.repeat(43) }))
    const ui = fixture(t, { dialog: true, jsonRequest })
    for (const mode of [{ memberAvailable: false }, { remote: true }]) {
        ui.omni.render({ ...ui.options, ...mode })
        assert.equal(ui.memory.hidden, true)
        ui.personal.click()
        assert.equal(ui.devices.length, 0)
    }
    Object.assign(ui.options, { voiceMemory: true, remote: true })
    ui.omni.render(ui.options)
    assert.equal(ui.personal.textContent, '个人通话 · 与文字共用记录')
    ui.personal.click()
    await setImmediate()
    assert.deepEqual(jsonRequest.mock.calls.map(call => call.arguments[0]), ['/api/voice/memory-access'])
    ui.sockets[0].event('ready')
    assert.equal(ui.omni.personal, true)
    ui.options.voiceMemory = false
    ui.omni.render(ui.options)
    assert.equal(ui.omni.active, false)
    assert.equal(ui.devices[0].stop.mock.callCount(), 1)
    assert.equal(ui.sockets[0].close.mock.callCount(), 1)
})

test('personal memory needs account opt-in, per-call consent, microphone access and a fresh one-time grant', async t => {
    const permission = Promise.withResolvers()
    const grant = Promise.withResolvers()
    const jsonRequest = t.mock.fn(path => path === '/api/voice/memory-access' ? grant.promise :
        Promise.resolve({ ok: true, protocol: 'household-voice.' + 'r'.repeat(43) }))
    const ui = fixture(t, {
        picker: { voice: 'Sunny', stop() {} }, start: () => permission.promise, jsonRequest,
    })
    assert.equal(ui.memory.hidden, true)
    assert.equal(ui.personal.disabled, true)
    ui.options.voiceMemory = true
    ui.omni.render(ui.options)
    assert.equal(ui.memory.hidden, false)
    assert.equal(ui.personal.checked, false)
    assert.match(ui.status.textContent, /阿里云百炼接收语音和回复文本.*转写.*共享记忆.*文字模型 demo-model/)
    ui.personal.checked = true
    ui.personal.dispatchEvent(new Event('change'))
    assert.match(ui.status.textContent, /近期原文和摘要.*文字模型 demo-model/)
    ui.toggle.click()
    assert.equal(ui.memory.hidden, true)
    assert.equal(ui.personal.checked, false)
    assert.equal(jsonRequest.mock.callCount(), 0)
    permission.resolve(true)
    await setImmediate()
    const [url, options] = jsonRequest.mock.calls[0].arguments
    assert.equal(url, '/api/voice/memory-access')
    assert.equal(options.method, 'POST')
    assert.deepEqual(JSON.parse(options.body), { sessionStamp: 'demo-session' })
    assert.equal(ui.sockets.length, 0)
    const protocol = 'household-memory.' + 'q'.repeat(43)
    grant.resolve({ ok: true, protocol })
    await setImmediate()
    assert.equal(ui.sockets[0].url, 'wss://example.test:8443/api/voice/realtime?voice=Sunny&personal=1')
    assert.equal(ui.sockets[0].protocol, protocol)
    ui.sockets[0].event('ready')
    assert.match(ui.status.textContent, /个人记忆已启用/)
    ui.omni.stop()
    assert.equal(ui.personal.checked, false)
    assert.match(ui.status.textContent, /共享记忆/)
    ui.toggle.click()
    await setImmediate()
    assert.equal(ui.sockets[1].url, 'wss://example.test:8443/api/voice/realtime?voice=Sunny')
    assert.equal(ui.sockets[1].protocol, 'household-voice.' + 'r'.repeat(43))
    assert.equal(jsonRequest.mock.callCount(), 2)
})

test('passive interruptions offer an explicit new dial, do not resume recording and never replay personal consent or video', async t => {
    const jsonRequest = t.mock.fn(async path => ({ ok: true, protocol:
        (path.endsWith('memory-access') ? 'household-memory.' : 'household-voice.') + 'k'.repeat(43) }))
    const ui = fixture(t, { voiceMemory: true, jsonRequest })
    ui.omni.prepare()
    assert.equal(ui.devices.length, 0)
    assert.equal(ui.sockets.length, 0)
    ui.personal.checked = true
    ui.toggle.click()
    assert.match(ui.status.textContent, /准备麦克风/)
    await setImmediate()
    const first = ui.sockets[0]
    first.onopen()
    assert.match(ui.status.textContent, /正在连接百炼语音识别/)
    first.event('ready')
    ui.omni.shareCamera('camera.demo')
    ui.omni.interrupt()
    ui.omni.interrupt()
    assert.equal(ui.devices[0].stop.mock.callCount(), 1)
    assert.equal(first.close.mock.callCount(), 1)
    assert.equal(ui.personal.checked, false)
    assert.equal(ui.label.textContent, '重新拨打')
    assert.match(ui.status.textContent, /上次通话已结束/)
    assert.equal(ui.sockets.length, 1)
    ui.toggle.click()
    await setImmediate()
    assert.equal(jsonRequest.mock.calls[1].arguments[0], '/api/voice/access')
    assert.equal(ui.sockets.length, 2)
    const second = ui.sockets[1]
    second.onopen()
    second.event('ready')
    first.event('speech')
    assert.equal(second.send.mock.callCount(), 0)
    assert.equal(ui.omni.vision.entityId, undefined)
    assert.deepEqual(ui.timings.map(([name]) => name), [
        'omni_mic', 'omni_auth', 'omni_socket', 'omni_ready',
        'omni_mic', 'omni_auth', 'omni_socket', 'omni_redial',
    ])
    second.onclose({ code: 1006 })
    assert.equal(ui.label.textContent, '重新拨打')
    ui.omni.render({ ...ui.options, sessionStamp: 'another' })
    assert.equal(ui.label.textContent, '实时通话')
})

test('a changed local login cancels a pending grant and late responses cannot start the provider', async t => {
    const grant = Promise.withResolvers()
    const ui = fixture(t, { jsonRequest: () => grant.promise })
    ui.toggle.click()
    await setImmediate()
    assert.match(ui.status.textContent, /验证通话权限/)
    ui.omni.render({ ...ui.options, sessionStamp: 'changed' })
    grant.resolve({ ok: true, protocol: 'household-voice.' + 'k'.repeat(43) })
    await setImmediate()
    assert.equal(ui.sockets.length, 0)
    assert.equal(ui.devices[0].stop.mock.callCount(), 1)
    assert.equal(ui.timings.at(-1)[2], 'error')
})

test('failed, expired, cancelled and stale personal access cannot open a call or retain consent', async t => {
    const pending = Promise.withResolvers()
    const grants = [{ ok: false }, Object.assign(new Error('expired'), { status: 401 }), pending.promise]
    const jsonRequest = t.mock.fn(async () => {
        const value = grants.shift()
        if (value instanceof Error) throw value
        return value
    })
    const ui = fixture(t, { voiceMemory: true, jsonRequest })
    for (let index = 0; index < 3; index++) {
        ui.personal.checked = true
        ui.toggle.click()
        await setImmediate()
        if (index === 2) {
            ui.options.sessionStamp = 'other'
            ui.omni.render(ui.options)
            assert.equal(jsonRequest.mock.calls[2].arguments[1].signal.aborted, true)
            pending.resolve({ ok: true })
            await setImmediate()
        }
        assert.equal(ui.omni.active, false)
        assert.equal(ui.devices[index].stop.mock.callCount(), 1)
        assert.equal(ui.personal.checked, false)
        assert.equal(ui.sockets.length, 0)
    }
    assert.equal(ui.onExpired.mock.callCount(), 1)
    ui.personal.checked = true
    ui.omni.stop()
    assert.equal(ui.personal.checked, false)
})

test('the voice picker keeps supported browser preferences and ignores retired Omni voices', t => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
    const storage = { getItem: key => key === 'household.omni.voice' ? storage.voice : null }
    Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true })
    t.after(() => {
        if (previous) Object.defineProperty(globalThis, 'localStorage', previous)
        else delete globalThis.localStorage
    })
    for (const [saved, expected] of [['Sunny', 'Sunny'], ['Tina', 'Cherry'], ['Liora Mira', 'Cherry']]) {
        storage.voice = saved
        const picker = createOmniPicker({ byId: () => new Button(), voices: omniVoices, defaultVoice: 'Cherry' })
        assert.equal(picker.voice, expected)
    }
})

test('a call stops the preview before microphone access and only sends a selected voice', async t => {
    let voice = 'Eldric Sage'
    const events = []
    const picker = { get voice() { return voice }, stop() { events.push('stop preview') } }
    const ui = fixture(t, {
        picker,
        async start() {
            events.push('start microphone')
            return true
        },
    })
    ui.toggle.click()
    voice = null // A change during microphone permission only affects the next call.
    await setImmediate()
    assert.deepEqual(events, ['stop preview', 'start microphone'])
    const url = new URL(ui.sockets[0].url)
    assert.equal(url.pathname, '/api/voice/realtime')
    assert.deepEqual([...url.searchParams], [['voice', 'Eldric Sage']])

    ui.omni.stop()
    ui.toggle.click()
    await setImmediate()
    assert.equal(new URL(ui.sockets[1].url).search, '')
})

test('stopping or disabling idle calls stops the voice preview', t => {
    const picker = { voice: null, stop: t.mock.fn() }
    const ui = fixture(t, { picker })
    ui.omni.stop()
    assert.equal(picker.stop.mock.callCount(), 1)
    ui.omni.render({ enabled: false, configured: true })
    assert.equal(picker.stop.mock.callCount(), 2)
    assert.equal(ui.devices.length, 0)
    assert.equal(ui.sockets.length, 0)
})

test('microphone timeout cancels a personal call before any grant or memory update', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const permission = Promise.withResolvers()
    const ui = fixture(t, { dialog: true, start: () => permission.promise })
    ui.personal.click()
    t.mock.timers.tick(15_000)
    assert.match(ui.status.textContent, /麦克风准备超时/)
    assert.equal(ui.omni.active, false)
    assert.equal(ui.devices[0].stop.mock.callCount(), 1)
    permission.resolve(true)
    await setImmediate()
    assert.equal(ui.jsonRequest.mock.callCount(), 0)
    assert.equal(ui.sockets.length, 0)
    assert.equal(ui.options.voiceMemory, false)
})

test('hangup during permission prompt ignores a late grant and old microphone callbacks', async t => {
    const permission = Promise.withResolvers()
    const ui = fixture(t, { start: () => permission.promise })
    ui.toggle.click()
    assert.equal(ui.omni.active, true)
    assert.equal(ui.label.textContent, '挂断')
    assert.equal(ui.devices[0].start.mock.callCount(), 1)
    assert.equal(ui.sockets.length, 0)
    ui.toggle.click()
    permission.resolve(true)
    await setImmediate()
    assert.equal(ui.sockets.length, 0)
    assert.equal(ui.devices[0].stop.mock.callCount(), 1)
    assert.equal(ui.onChange.mock.callCount(), 2)
    ui.toggle.click()
    await setImmediate()
    ui.devices[0].onError(new Error('old call'))
    assert.equal(ui.omni.active, true)
    assert.equal(ui.sockets.length, 1)
})

test('microphone sends only during a ready unmuted call, playback stays live and speech interrupts it', async t => {
    const ui = fixture(t)
    assert.equal(ui.mute.hidden, true)
    ui.toggle.click()
    await setImmediate()
    const [socket] = ui.sockets
    const [audio] = ui.devices
    assert.equal(ui.beforeStart.mock.callCount(), 1)
    assert.equal(socket.url, 'wss://example.test:8443/api/voice/realtime')
    assert.equal(socket.binaryType, 'arraybuffer')
    const frame = new ArrayBuffer(2560)
    audio.onFrame(frame)
    assert.equal(socket.send.mock.callCount(), 0)
    socket.event('ready')
    audio.onFrame(frame)
    assert.equal(socket.send.mock.calls[0].arguments[0], frame)
    ui.mute.click()
    audio.onFrame(frame)
    assert.equal(socket.send.mock.callCount(), 2)
    assert.deepEqual(JSON.parse(socket.send.mock.calls[1].arguments[0]), { type: 'mute' })
    socket.onmessage({ data: frame })
    assert.equal(audio.play.mock.calls[0].arguments[0], frame)
    assert.match(ui.status.textContent, /静音/)
    ui.mute.click()
    audio.onFrame(frame)
    assert.equal(socket.send.mock.callCount(), 3)
    socket.event('speech')
    assert.equal(audio.interrupt.mock.callCount(), 1)
    const transcript = { role: 'user', id: 'one', text: '你好', final: true }
    socket.event('transcript', transcript)
    assert.deepEqual(ui.onTranscript.mock.calls[0].arguments[0], { type: 'transcript', ...transcript })
    socket.event('waiting')
    socket.event('lookup')
    assert.match(ui.status.textContent, /查询设备/)
    socket.event('lookup', { tool: 'get_weather' })
    assert.match(ui.status.textContent, /查询天气/)
    socket.event('lookup', { tool: 'inspect_camera' })
    assert.match(ui.status.textContent, /查看摄像头/)
    socket.event('done')
    ui.omni.stop()
    socket.onmessage({ data: frame })
    audio.onFrame(frame)
    assert.equal(socket.send.mock.callCount(), 3)
    assert.equal(audio.play.mock.callCount(), 1)
    assert.equal(audio.stop.mock.callCount(), 1)
    assert.equal(socket.close.mock.callCount(), 1)
    assert.equal(ui.mute.hidden, true)
    assert.equal(ui.label.textContent, '实时通话')
})

test('muting before ready never sends a premature command or a recorded frame', async t => {
    const ui = fixture(t)
    ui.toggle.click()
    await setImmediate()
    const [socket] = ui.sockets
    ui.mute.click()
    socket.event('ready')
    ui.devices[0].onFrame(new ArrayBuffer(2560))
    assert.equal(socket.send.mock.callCount(), 0)
    ui.mute.click()
    ui.devices[0].onFrame(new ArrayBuffer(2560))
    assert.equal(socket.send.mock.callCount(), 1)
})

test('turn notices survive done and clear on the next speech without ending the call', async t => {
    const ui = fixture(t)
    ui.toggle.click()
    await setImmediate()
    const [socket] = ui.sockets
    socket.event('ready')
    socket.event('notice', { message: '朗读失败，请查看字幕。' })
    socket.event('done')
    assert.match(ui.status.textContent, /朗读失败/)
    assert.ok(ui.omni.active)
    socket.event('speech')
    assert.equal(ui.status.textContent, '正在听…')
})

test('done waits for the last TTS buffer and a stale drain never overwrites speech', async t => {
    const ui = fixture(t)
    ui.toggle.click()
    await setImmediate()
    const [socket] = ui.sockets
    const [audio] = ui.devices
    socket.event('ready')
    for (const interrupt of [false, true]) {
        audio.playing = true
        socket.onmessage({ data: new ArrayBuffer(4800) })
        socket.event('done')
        assert.match(ui.status.textContent, /管家正在说话/)
        if (interrupt) socket.event('speech')
        audio.playing = false
        audio.onDrain()
        assert.equal(ui.status.textContent, interrupt ? '正在听…' : '可以继续说话')
    }
})

test('device operations stay separate from both speakers and survive a later transcript or mute', async t => {
    const ui = fixture(t)
    assert.match(ui.status.textContent, /直接控制设备.*阿里云百炼/)
    ui.toggle.click()
    await setImmediate()
    const [socket] = ui.sockets
    socket.event('ready')
    const user = { role: 'user', id: 'a', text: '打开客厅灯', final: true }
    const reply = { role: 'assistant', id: 'b', text: '已收到', final: true }
    socket.event('transcript', user)
    assert.equal(ui.onControlResult.mock.callCount(), 0)
    socket.event('control')
    assert.match(ui.status.textContent, /处理设备指令/)
    socket.event('control_result', { status: 'updated', message: '灯已开启。' })
    assert.equal(ui.status.textContent, '灯已开启。')
    socket.event('transcript', reply)
    assert.match(ui.status.textContent, /正在合成语音/)
    socket.event('done')
    ui.mute.click()
    socket.event('control_result', { status: 'pending_confirmation', message: '等待审批。' })
    socket.event('control_result', { status: 'failed', message: '设备不可用。' })
    assert.deepEqual(ui.onControlResult.mock.calls.map(call => call.arguments[0]), [
        { type: 'control_result', status: 'updated', message: '灯已开启。' },
        { type: 'control_result', status: 'pending_confirmation', message: '等待审批。' },
        { type: 'control_result', status: 'failed', message: '设备不可用。' },
    ])
    assert.deepEqual(ui.onTranscript.mock.calls.map(call => call.arguments[0]), [
        { type: 'transcript', ...user }, { type: 'transcript', ...reply },
    ])
    assert.deepEqual(socket.send.mock.calls.map(call => JSON.parse(call.arguments[0])), [{ type: 'mute' }])
    ui.omni.stop()
    socket.event('control_result', { status: 'failed', message: '迟到的消息' })
    assert.equal(ui.onControlResult.mock.callCount(), 3)
})

test('server errors and authentication expiry release audio and only expire the current call', async t => {
    const ui = fixture(t)
    window.location.href = 'http://127.0.0.1:8765/'
    ui.toggle.click()
    await setImmediate()
    assert.equal(ui.sockets[0].url, 'ws://127.0.0.1:8765/api/voice/realtime')
    ui.sockets[0].event('error', { message: '请检查语音设置' })
    assert.equal(ui.devices[0].stop.mock.callCount(), 1)
    assert.equal(ui.status.textContent, '请检查语音设置')
    ui.toggle.click()
    await setImmediate()
    ui.sockets[0].onclose({ code: 4001 })
    assert.equal(ui.onExpired.mock.callCount(), 0)
    ui.sockets[1].onclose({ code: 4001 })
    assert.equal(ui.onExpired.mock.callCount(), 1)
    assert.equal(ui.devices[1].stop.mock.callCount(), 1)
    assert.equal(ui.omni.active, false)
})

test('camera sharing requires a ready call, stops on mute, never restarts and ignores stale events', async t => {
    const ui = fixture(t)
    const camera = 'camera.home'
    ui.toggle.click()
    await setImmediate()
    const [socket] = ui.sockets
    ui.omni.shareCamera(camera)
    socket.event('ready')
    ui.omni.shareCamera('https://example.test')
    assert.equal(socket.send.mock.callCount(), 0)
    ui.omni.shareCamera(camera)
    assert.equal(ui.omni.vision.state, 'starting')
    socket.event('vision', { state: 'active' })
    assert.equal(ui.omni.vision.state, 'active')
    ui.mute.click()
    socket.event('vision', { state: 'active' })
    socket.event('vision', { state: 'off', message: '共享已满 5 分钟。' })
    assert.equal(ui.omni.vision.state, 'stopping')
    socket.event('vision', { state: 'off' })
    ui.omni.shareCamera(camera)
    ui.mute.click()
    assert.equal(ui.omni.vision.state, 'off')
    assert.deepEqual(socket.send.mock.calls.map(call => JSON.parse(call.arguments[0])), [
        { type: 'vision', entityId: camera }, { type: 'mute' }, { type: 'vision', entityId: null },
    ])
    ui.omni.shareCamera(camera)
    socket.event('vision', { state: 'error', message: '画面不可用' })
    assert.equal(ui.omni.vision.message, '画面不可用')
    assert.equal(ui.omni.active, true)
    ui.omni.shareCamera(camera)
    ui.omni.stop()
    ui.toggle.click()
    await setImmediate()
    socket.event('vision', { state: 'active' })
    ui.sockets[1].event('ready')
    assert.equal(ui.omni.vision.entityId, undefined)
    assert.equal(ui.sockets[1].send.mock.callCount(), 0)
})

test('remote calls bind the current session before opening a non-personal socket', async t => {
    const protocol = 'household-voice.' + 'a'.repeat(43)
    const jsonRequest = t.mock.fn(async () => ({ ok: true, protocol }))
    const ui = fixture(t, { jsonRequest })
    ui.options.remote = true
    ui.omni.render(ui.options)
    ui.toggle.click()
    await setImmediate()
    const [url, options] = jsonRequest.mock.calls[0].arguments
    assert.equal(url, '/api/voice/access')
    assert.deepEqual(JSON.parse(options.body), { sessionStamp: 'demo-session' })
    assert.equal(ui.sockets[0].url, 'wss://example.test:8443/api/voice/realtime')
    assert.equal(ui.sockets[0].protocol, protocol)
    ui.omni.render({ ...ui.options, sessionStamp: 'changed' })
    assert.equal(ui.omni.active, false)
})
