import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { runInNewContext } from 'node:vm'
import { jpegFrames } from './public/robot-video.js'

// Exercise the dashboard's actual handlers without running its login or polling code.
const source = readFileSync(new URL('./public/app.js', import.meta.url), 'utf8')
const player = source.slice(source.indexOf('function setCameraState('), source.indexOf('function autoplayHomeCamera('))
    .replace("import('/vendor/hls.js')", 'loadHls()')
const listeners = source.slice(source.indexOf('for (const view of [homeCamera, detailCamera, tplinkCamera])'),
    source.indexOf("window.addEventListener('pageshow'"))

function fixture({ native = 'maybe', mse = true, load, fetch, decode, session } = {}) {
    const hls = []
    const videos = []
    const timers = new Set()
    const document = new EventTarget()
    const draws = []
    const closed = []
    const timings = []
    let now = 0
    class Hls {
        static isSupported() { return mse }
        static ErrorTypes = { MEDIA_ERROR: 'media', NETWORK_ERROR: 'network', MUX_ERROR: 'mux' }
        static Events = { ERROR: 'error' }
        constructor(config) { this.config = config; hls.push(this) }
        on(event, handler) { this.emit = data => handler(event, { fatal: true, ...data }) }
        attachMedia(video) { this.video = video }
        loadSource(url) { this.url = url }
        recoverMediaError() { this.recovered = (this.recovered ?? 0) + 1 }
        destroy() { this.destroyed = true }
    }
    function view() {
        return {
            section: { dataset: {} }, status: {}, live: {}, toggle: new EventTarget(),
            profile: {},
            profiles: Object.assign(new EventTarget(), {
                value: 'camera.first', options: [],
                replaceChildren(...options) {
                    this.options = options
                    this.value = options[0]?.value ?? ''
                },
            }),
            frame: { replaceChildren(video) { this.video = video } },
        }
    }
    const home = view()
    const direct = view()
    direct.profiles.value = '1'
    const state = { session }
    const controls = runInNewContext(`
        let cameraFeed = null, homeCameraAutoplay = false
        ${player}
        ${listeners};
        renderTplinkCamera();
        ({ play: () => playCamera(homeCamera), stop: () => stopCamera(homeCamera),
            renderDirect: renderTplinkCamera, removeDirect: removeTplinkCamera,
            render: entities => renderCameraView(homeCamera, { id: 'camera', entities }) })
    `, {
        state, tplinkCamera: direct,
        homeCamera: home, detailCamera: view(), robotVideo: { stop() {} },
        showNotice: (node, text) => { node.text = text },
        Date: { now: () => now },
        document, singlePanelLayout: { matches: true }, stopChatAudio() {},
        isAvailable: camera => camera.state !== 'unavailable', labelOf: camera => camera.name,
        jpegFrames, AbortController, fetch, recordTiming: (...args) => timings.push(args),
        createImageBitmap: decode ?? (async () => ({ width: 320, height: 180, close() { closed.push(this) } })),
        window: Object.assign(new EventTarget(), {
            setTimeout(callback, delay) {
                const timer = { callback, delay }
                timers.add(timer)
                return timer
            },
            clearTimeout: timer => timers.delete(timer),
        }),
        loadHls: () => load ? load(Hls) : Promise.resolve({ default: Hls }),
        element(type, className, textContent) {
            if (type === 'option') return { textContent }
            if (type === 'canvas') return {
                setAttribute() {},
                getContext: () => ({ drawImage: bitmap => draws.push(bitmap) }),
            }
            assert.equal(type, 'video')
            const video = Object.assign(new EventTarget(), {
                setAttribute() {}, removeAttribute(name) { delete this[name] }, load() {},
                canPlayType: () => native, paused: true,
                pause() { this.paused = true },
                async play() { this.paused = false },
            })
            videos.push(video)
            return video
        },
    })
    return {
        ...controls, state, direct, home, hls, videos, timers, draws, closed, timings, advance: ms => { now += ms },
        selectDirect(channel) {
            direct.profiles.value = channel
            direct.profiles.dispatchEvent(new Event('change'))
        },
        clickDirect() { direct.toggle.dispatchEvent(new Event('click')) },
        hide() { document.hidden = true; document.dispatchEvent(new Event('visibilitychange')) },
        change(id) { home.profiles.value = id; home.profiles.dispatchEvent(new Event('change')) },
        click() { home.toggle.dispatchEvent(new Event('click')) },
    }
}

const first = { domain: 'camera', id: 'camera.first', name: 'PROFILE_0', state: 'idle', compatibleVideo: true }
const packet = Buffer.concat([
    Buffer.from('--frame\r\nContent-Type: image/jpeg\r\nContent-Length: 4\r\n\r\n'),
    Buffer.from([0xff, 0xd8, 0xff, 0xd9, 13, 10]),
])

function compatible(options) {
    const calls = []
    const ui = fixture({
        async fetch(url, init) {
            const body = new ReadableStream({
                start(controller) {
                    calls.push({ url, init, controller })
                    init.signal.addEventListener('abort', () => controller.error(init.signal.reason))
                },
            })
            return new Response(body, { headers: { 'content-type': 'multipart/x-mixed-replace; boundary=frame',
                'X-Household-Reused': options?.warm ? '1' : '0' } })
        },
        ...options,
    })
    ui.home.profiles.value = ''
    ui.render([first])
    return { ...ui, calls }
}

const local = { authenticated: true, tplinkCamera: true, sessionStamp: 'current' }

test('TP-LINK needs only a logged-in local session and waits for explicit play', async () => {
    const ui = compatible({ session: { ...local } })
    assert.equal(ui.direct.section.hidden, false)
    ui.selectDirect('2')
    assert.equal(ui.calls.length, 0)
    ui.clickDirect()
    await setImmediate()
    const [first] = ui.calls
    assert.equal(first.url, '/api/direct/tplink/2/live.mjpeg')
    assert.equal(first.init.headers['X-Dashboard-Session'], 'current')
    assert.equal(first.init.cache, 'no-store')
    first.controller.enqueue(packet)
    await setImmediate()
    assert.equal(ui.direct.section.dataset.state, 'playing')
    ui.selectDirect('1')
    assert.equal(first.init.signal.aborted, true)
    assert.equal(ui.calls[1].url, '/api/direct/tplink/1/live.mjpeg')
    ui.hide()
    assert.equal(ui.calls[1].init.signal.aborted, true)
    assert.equal(ui.direct.frame.video, undefined)
    assert.equal(ui.hls.length, 0)
})

test('TP-LINK refuses remote or stale sessions, never falls back to HA and clears video on logout', async () => {
    for (const invalid of [{ remote: true }, { tplinkCamera: false }, { authenticated: false }, { sessionStamp: '' }]) {
        const ui = compatible({ session: { ...local, ...invalid } })
        assert.equal(ui.direct.section.hidden, true)
        ui.clickDirect()
        assert.equal(ui.calls.length, 0)
    }
    const ui = compatible({ session: { ...local } })
    ui.selectDirect('camera.first')
    ui.clickDirect()
    assert.equal(ui.calls.length, 0)
    assert.equal(ui.hls.length, 0)
    ui.selectDirect('1')
    ui.clickDirect()
    await setImmediate()
    ui.state.signingOut = true
    ui.renderDirect()
    assert.equal(ui.calls[0].init.signal.aborted, true)
    assert.equal(ui.direct.section.hidden, true)
})

test('TP-LINK clears the current view and activity if the camera becomes unavailable', async () => {
    const ui = compatible({ session: { ...local, childActivity: { last: { text: 'private' } } } })
    ui.clickDirect()
    await setImmediate()
    ui.removeDirect()
    assert.equal(ui.calls[0].init.signal.aborted, true)
    assert.equal(ui.direct.section.hidden, true)
    assert.equal(ui.direct.frame.video, undefined)
    assert.equal(ui.state.session.childActivity, undefined)
    ui.clickDirect()
    assert.equal(ui.calls.length, 1)
})

test('TP-LINK clears access on forbidden and missing responses without exposing error payloads', async () => {
    for (const status of [403, 404]) {
        const ui = fixture({
            session: { ...local },
            fetch: async () => new Response('secret', { status }),
        })
        ui.clickDirect()
        await setImmediate()
        assert.equal(ui.state.session.tplinkCamera, false)
        assert.equal(ui.direct.section.hidden, true)
        assert.equal(ui.direct.frame.video, undefined)
        assert.doesNotMatch(ui.direct.status.text, /secret/)
    }
})

test('only a rendered live frame counts once, warm and cold MJPEG and HLS keep separate timings', async () => {
    for (const warm of [false, true]) {
        const ui = compatible({ warm })
        const playing = ui.play()
        await setImmediate()
        assert.deepEqual(ui.timings, [])
        ui.advance(330)
        ui.calls[0].controller.enqueue(Buffer.concat([packet, packet]))
        await setImmediate()
        ui.stop()
        await playing
        assert.deepEqual(ui.timings, [[warm ? 'camera_mjpeg_warm' : 'camera_mjpeg_first', 330, 'ok']])
    }
    const native = fixture({ mse: false })
    await native.play()
    native.advance(15500)
    native.videos[0].dispatchEvent(new Event('playing'))
    native.stop()
    assert.deepEqual(native.timings, [['camera_hls_first', 15500, 'timeout']])
})

test('only eligible cameras offer compatible video first, with independent HLS selection preserved on refresh', async () => {
    const ui = compatible()
    const second = { ...first, id: 'camera.second', name: 'PROFILE_1', compatibleVideo: false }
    ui.render([first, second, { ...first, id: 'camera.off', state: 'off' }])
    assert.deepEqual(ui.home.profiles.options.map(item => item.textContent), ['视频源 1 · 兼容', '视频源 1 · 原画', '视频源 2'])
    assert.equal(ui.home.profiles.value, 'mjpeg:camera.first')
    const playing = ui.play()
    await setImmediate()
    const [{ url, init, controller }] = ui.calls
    assert.equal(url, '/api/cameras/camera.first/stream/live.mjpeg')
    assert.equal(init.method, 'GET')
    assert.equal(init.mode, 'same-origin')
    assert.equal(init.credentials, 'same-origin')
    assert.equal(init.cache, 'no-store')
    assert.equal(init.redirect, 'error')
    assert.equal(ui.hls.length, 0)
    controller.enqueue(packet.subarray(0, 17))
    await setImmediate()
    assert.equal(ui.home.section.dataset.state, 'loading')
    controller.enqueue(packet.subarray(17))
    await setImmediate()
    assert.equal(ui.home.section.dataset.state, 'playing')
    assert.equal(ui.home.frame.video.width, 320)
    assert.equal(ui.draws.length, 1)
    assert.equal(ui.closed[0], ui.draws[0])
    ui.render([first, second])
    assert.equal(ui.calls.length, 1)
    ui.change('camera.first')
    await playing
    await setImmediate()
    assert.equal(init.signal.aborted, true)
    assert.equal(ui.hls[0].url, '/api/cameras/camera.first/stream/master_playlist.m3u8')
    ui.render([first])
    assert.equal(ui.home.profiles.value, 'camera.first')
    ui.stop()
    ui.render([second])
    assert.equal(ui.home.profile.hidden, true)
    assert.equal(ui.home.profiles.value, 'camera.second')
})

test('compatible playback cancels on stop, background, loss of eligibility, startup timeout and frozen video', async () => {
    for (const action of ['stop', 'hide', 'lost', 'timeout', 'frozen']) {
        const ui = compatible()
        const playing = ui.play()
        await setImmediate()
        const [{ controller, init }] = ui.calls
        const canvas = ui.home.frame.video
        if (action === 'frozen') {
            controller.enqueue(packet)
            await setImmediate()
        }
        assert.deepEqual([...ui.timers].map(timer => timer.delay), [action === 'frozen' ? 15_000 : 36_000])
        if (action === 'stop') ui.click()
        else if (action === 'hide') ui.hide()
        else if (action === 'lost') ui.render([{ ...first, compatibleVideo: false }])
        else [...ui.timers][0].callback()
        await playing
        assert.ok(init.signal.aborted)
        assert.equal(canvas.width, 0)
        assert.equal(ui.timers.size, 0)
        assert.equal(ui.calls.length, 1)
        assert.equal(ui.hls.length, 0)
    }
})

test('late JPEG decode never draws after cancellation and denied access does not retry', async () => {
    const bitmap = Promise.withResolvers()
    const ui = compatible({ decode: () => bitmap.promise })
    const playing = ui.play()
    await setImmediate()
    ui.calls[0].controller.enqueue(packet)
    await setImmediate()
    ui.stop()
    let closed = false
    bitmap.resolve({ close() { closed = true } })
    await playing
    assert.equal(closed, true)
    assert.equal(ui.draws.length, 0)
    const denied = compatible({ fetch: async () => new Response('private', { status: 403 }) })
    await denied.play()
    assert.match(denied.home.status.text, /无权/)
    assert.doesNotMatch(denied.home.status.text, /private/)
    assert.equal(denied.hls.length, 0)
    assert.equal(denied.timers.size, 0)
})

test('MSE wins when the browser claims native HLS, and a user gesture can resume muted playback', async () => {
    const ui = fixture()
    await ui.play()
    const [engine] = ui.hls
    const [video] = ui.videos
    assert.equal(engine.video, video)
    assert.equal(engine.url, '/api/cameras/camera.first/stream/master_playlist.m3u8')
    assert.equal(video.src, undefined)
    assert.ok(video.playsInline && video.defaultMuted && video.muted && video.autoplay)
    for (const name of ['manifestLoadPolicy', 'playlistLoadPolicy', 'fragLoadPolicy']) {
        assert.equal(engine.config[name].default.errorRetry, null)
        assert.equal(engine.config[name].default.timeoutRetry, null)
    }
    video.play = async () => { throw new DOMException('autoplay', 'NotAllowedError') }
    video.dispatchEvent(new Event('canplay'))
    await setImmediate()
    assert.equal(ui.home.section.dataset.state, 'paused')
    assert.equal(ui.timers.size, 0)
    video.play = async () => video.dispatchEvent(new Event('playing'))
    ui.click()
    assert.equal(ui.home.section.dataset.state, 'playing')
    video.dispatchEvent(new Event('pause'))
    assert.equal(ui.home.toggle.textContent, '继续播放')
    ui.click()
    ui.click()
    assert.equal(engine.destroyed, true)
    assert.equal(ui.home.section.dataset.state, 'idle')
})

test('one media recovery and one native fallback share the same source and connection deadline', async () => {
    const ui = fixture()
    await ui.play()
    const [engine] = ui.hls
    engine.emit({ type: 'media', fatal: false })
    assert.equal(engine.recovered, undefined)
    engine.emit({ type: 'media' })
    ui.advance(12_000)
    engine.emit({ type: 'media' })
    assert.equal(engine.recovered, 1)
    assert.equal(engine.destroyed, true)
    assert.equal(ui.videos[1].src, engine.url)
    assert.deepEqual([...ui.timers].map(timer => timer.delay), [24_000])
    engine.emit({ type: 'media' })
    ui.videos[0].dispatchEvent(new Event('error'))
    assert.equal(ui.home.frame.video, ui.videos[1])
    ui.videos[1].dispatchEvent(new Event('error'))
    assert.match(ui.home.status.text, /解码/)
    assert.equal(ui.timers.size, 0)
    assert.equal(ui.videos.length, 2)
})

test('network and authorization errors stop without switching engines or exposing the error payload', async () => {
    for (const [code, message] of [[401, /登录/], [403, /无权/], [404, /不可用/], [502, /Home Assistant/], [0, /中断/]]) {
        const ui = fixture()
        await ui.play()
        ui.hls[0].emit({ type: 'network', response: { code, text: 'secret' }, url: 'private' })
        assert.match(ui.home.status.text, message)
        assert.doesNotMatch(ui.home.status.text, /private|secret/)
        assert.equal(ui.videos.length, 1)
        assert.equal(ui.hls[0].destroyed, true)
        assert.equal(ui.timers.size, 0)
        ui.change('camera.second')
        await setImmediate()
        assert.equal(ui.hls[1].url, '/api/cameras/camera.second/stream/master_playlist.m3u8')
        ui.hls[0].emit({ type: 'network' })
        assert.equal(ui.home.frame.video, ui.hls[1].video)
        ui.stop()
        ui.change('camera.first')
        await setImmediate()
        assert.equal(ui.hls.length, 2)
    }
})

test('unsupported MSE and module failures allow native HLS, and codec incompatibility skips recovery', async () => {
    for (const options of [{ mse: false }, { load: async () => { throw Error('private') } }, {}]) {
        const ui = fixture(options)
        await ui.play()
        ui.hls[0]?.emit({ type: 'media', details: 'manifestIncompatibleCodecsError' })
        assert.equal(ui.hls[0]?.recovered, undefined)
        assert.match(ui.home.frame.video.src, /camera\.first\/stream\/master_playlist\.m3u8$/)
        ui.stop()
    }
    const unsupported = fixture({ mse: false, native: '' })
    await unsupported.play()
    assert.match(unsupported.home.status.text, /不支持/)
})

test('a late HLS import cannot restart a cancelled, replaced or timed-out stream', async () => {
    for (const action of ['cancel', 'timeout', 'replace']) {
        const gate = Promise.withResolvers()
        const ui = fixture({ load: async Hls => { await gate.promise; return { default: Hls } } })
        const play = ui.play()
        if (action === 'cancel') ui.click()
        if (action === 'timeout') [...ui.timers][0].callback()
        if (action === 'replace') ui.change('camera.second')
        gate.resolve()
        await play
        await setImmediate()
        if (action === 'replace') {
            assert.equal(ui.hls.length, 1)
            assert.match(ui.hls[0].url, /camera\.second/)
        } else {
            assert.equal(ui.hls.length, 0)
            assert.equal(ui.home.section.dataset.state, action === 'timeout' ? 'error' : 'idle')
        }
    }
})
