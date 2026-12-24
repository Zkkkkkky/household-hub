import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { runInNewContext } from 'node:vm'
import { jpegFrames } from './public/robot-video.js'
import { cameraChatAccess, createCameraPtz } from './public/camera-ptz.js'

// Exercise the dashboard's actual handlers without running its login or polling code.
const source = readFileSync(new URL('./public/app.js', import.meta.url), 'utf8')
const player = source.slice(source.indexOf('function setCameraState('), source.indexOf('function renderHomeCamera('))
    .replace("import('/vendor/hls.js')", 'loadHls()')
const listeners = source.slice(source.indexOf('for (const view of [homeCamera, detailCamera]) {'),
    source.indexOf("window.addEventListener('pageshow'"))
const cameraChat = source.slice(source.indexOf('function renderCameraChat()'), source.indexOf('function renderSession()'))
const verify = source.slice(source.indexOf('async function verifySession()'), source.indexOf('function appLoginMode('))
const refresh = source.slice(source.indexOf("refreshButton.addEventListener('click'"), source.indexOf("detailRefresh.addEventListener('click'"))
const resume = source.slice(source.indexOf('async function resumePage()'), source.indexOf("accountEvents?.addEventListener('message'"))

function fixture({ native = 'maybe', mse = true, load, fetch, decode, session, android = false,
    page = 'devices', singlePanel = !android } = {}) {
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
            section: { dataset: {} }, title: {}, status: {}, live: {}, toggle: new EventTarget(),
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
    home.renderPtz = stamp => { home.ptz = stamp }
    const haimababi = view()
    const direct = {
        section: {}, title: {}, toggle: new EventTarget(), live: {}, grid: {}, tabs: {},
        choices: Object.fromEntries(['tplink','home','haimababi','all'].map(name => [
            name, Object.assign(new EventTarget(), { setAttribute() {} }),
        ])),
        lenses: [1, 2].map(channel => ({ ...view(), channel })),
        renderPtz(stamp) { direct.ptz = stamp },
    }
    const state = { session }
    const workspace = { dataset: { page } }
    const refreshButton = new EventTarget()
    const nodes = new Map()
    const byId = id => {
        if (!nodes.has(id)) nodes.set(id, {})
        return nodes.get(id)
    }
    let current = session
    const controls = runInNewContext(`
        let homeCameraAutoplay = true, pendingStamp, resuming = false
        ${source.match(/^const androidShell = .+$/m)[0]}
        ${cameraChat}
        ${player}
        ${listeners};
        ${verify}
        ${refresh}
        ${resume}
        function renderSession() { renderCameraDeck() }
        function clearConnection() {
            state.session = { authenticated: false, remote: state.session.remote }
            stopAllCameras()
            renderSession()
        }
        renderCameraDeck();
        autoplayDualCamera();
        if (state.session?.remote && homeCamera.direct) autoplayHomeCamera();
        ({ play: () => playCamera(homeCamera), stop: () => stopCamera(homeCamera),
            autoplay: autoplayDualCamera, resumePage,
            renderDirect: renderCameraDeck, removeDirect: removeTplinkCamera, stopHa: stopHaCameras,
            render: (entities, cameraSourceGroups) => renderCameraView(homeCamera, { id: 'camera', entities, cameraSourceGroups }) })
    `, {
        state, tplinkCamera: direct, cameraDeck: direct, haimababiCamera: haimababi, androidShell: android,
        byId, cameraChatAccess, cameraPrompt: byId('camera-prompt'), voice: {}, refreshButton,
        jsonRequest: async path => { assert.equal(path, '/api/session'); return current },
        persona: { render() {} }, catalog: null, transferPanel: { hidden: true }, loadDevices() {},
        refreshHistory() {}, refreshProactive() {}, refreshPendingActions() {},
        homeCamera: home, detailCamera: view(), robotVideo: { stop() {} },
        showNotice: (node, text) => { node.text = text },
        Date: { now: () => now },
        document, singlePanelLayout: { matches: singlePanel }, stopChatAudio() {},
        workspace, workbench: { hidden: ['memory', 'capabilities'].includes(page) }, detailDialog: {}, resumeCheck: { close() {} },
        navigator: { userAgent: android ? 'Mobile HouseholdAndroid/1' : 'Browser' },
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
        ...controls, byId, state, direct, home, haimababi, hls, videos, timers, draws, closed, timings, advance: ms => { now += ms },
        async refresh(session) {
            current = session
            refreshButton.dispatchEvent(new Event('click'))
            await setImmediate()
        },
        resume(session) {
            current = session
            document.hidden = false
            return controls.resumePage()
        },
        tab(name) { direct.choices[name].dispatchEvent(new Event('click')) },
        clickHaima() { haimababi.toggle.dispatchEvent(new Event('click')) },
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
    if (!ui.home.direct) {
        ui.home.profiles.value = ''
        ui.render([first])
    }
    return { ...ui, calls }
}

const local = { authenticated: true, tplinkCamera: true, sessionStamp: 'current' }

test('酷豆丁 plays directly without HA, retains its quality across HA resets and never opens an HA stream', async () => {
    for (const android of [false, true]) {
        const session = { authenticated: true, sessionStamp: 'local', kudoudingCamera: true }
        const ui = compatible({ session, android })
        assert.equal(ui.home.section.hidden, false)
        assert.equal(ui.direct.tabs.hidden, true)
        assert.equal(ui.home.title.textContent, '酷豆丁摄像头')
        assert.equal(ui.home.canInspect, true)
        assert.deepEqual(ui.home.profiles.options.map(o => o.textContent), ['流畅', '原画'])
        assert.equal(ui.home.profiles.value, 'smooth')
        ui.click()
        await setImmediate()
        const [{ url, init, controller }] = ui.calls
        assert.equal(url, '/api/direct/kudouding/live.mjpeg')
        assert.equal(init.headers['X-Dashboard-Session'], 'local')
        controller.enqueue(packet)
        await setImmediate()
        assert.equal(ui.draws.length, 1)
        ui.stopHa()
        ui.renderDirect([])
        session.kudoudingCameraName = '游戏区'
        ui.renderDirect([{ id: 'other', name: '门口', entities: [first] }])
        assert.equal(ui.home.title.textContent, '游戏区')
        assert.equal(init.signal.aborted, false)
        ui.change('original')
        assert.equal(init.signal.aborted, true)
        const [video] = ui.videos
        assert.equal(video.src, '/api/direct/kudouding/original.mp4')
        assert.equal(video.crossOrigin, 'use-credentials')
        video.dispatchEvent(new Event('playing'))
        ui.stopHa()
        ui.renderDirect([])
        assert.equal(ui.home.section.dataset.state, 'playing')
        assert.equal(ui.home.profiles.value, 'original')
        video.dispatchEvent(new Event('error'))
        assert.match(ui.home.status.text, /流畅/)
        assert.equal(video.src, undefined)
        ui.change('smooth')
        assert.equal(ui.calls.length, 2)
        assert.equal(ui.calls[1].url, url)
        ui.hide()
        assert.equal(ui.calls[1].init.signal.aborted, true)
        assert.equal(ui.hls.length, 0)
    }
})

test('酷豆丁 requires a current grant and loses both local playback modes on revocation', async () => {
    const session = { ...local, tplinkAutoplay: false, kudoudingCamera: true }
    for (const remote of [false, true]) {
        for (const invalid of [{ sessionStamp: '' }, { authenticated: false }, { kudoudingCamera: false }, { kudoudingCamera: undefined }]) {
            const ui = fixture({ session: { ...session, remote, ...invalid } })
            assert.equal(ui.home.section.hidden, true)
            assert.equal(ui.direct.choices.home.hidden, true)
            ui.change('original')
            ui.click()
            assert.equal(ui.videos.length, 0)
        }
    }
    for (const mode of ['smooth', 'original']) {
        const ui = compatible({ session: { ...session } })
        ui.change(mode)
        ui.tab('home')
        await setImmediate()
        assert.ok(ui.home.feed)
        ui.state.session.kudoudingCamera = false
        ui.renderDirect()
        assert.equal(ui.home.section.hidden, true)
        assert.equal(ui.home.canInspect, false)
        assert.equal(ui.home.profiles.options.length, 0)
        assert.equal(ui.home.feed, null)
        if (mode === 'smooth') assert.equal(ui.calls[0].init.signal.aborted, true)
        else assert.equal(ui.videos[0].src, undefined)
    }
    for (const status of [403, 404, 503]) {
        const ui = fixture({ session: { ...session, haimababiCamera: true }, fetch: async () => new Response('private', { status }) })
        ui.tab('home')
        await setImmediate()
        assert.equal(ui.home.section.hidden, status !== 503)
        if (status === 503) assert.equal(ui.home.toggle.textContent, '重试')
        assert.doesNotMatch(ui.home.status.text, /private|Home Assistant/)
        assert.equal(ui.state.session.tplinkCamera, true)
        assert.equal(ui.state.session.haimababiCamera, true)
        assert.equal(ui.timers.size, 0)
        assert.equal(ui.hls.length, 0)
    }
})

test('酷豆丁 PTZ requires an authorized direct preview with visible pixels in either quality', async () => {
    const session = { ...local, cameraLayout: 'all', tplinkPtz: true, kudoudingCamera: true, kudoudingPtz: true }
    const ui = compatible({ session })
    ui.click()
    await setImmediate()
    assert.equal(ui.home.ptz, null)
    for (const call of ui.calls) call.controller.enqueue(packet)
    await setImmediate()
    assert.equal(ui.home.ptz, 'current')
    assert.equal(ui.direct.ptz, 'current')
    session.kudoudingPtz = false
    ui.renderDirect()
    assert.equal(ui.home.ptz, null)
    assert.equal(ui.direct.ptz, 'current')
    session.kudoudingPtz = true
    ui.renderDirect()
    assert.equal(ui.home.ptz, 'current')
    ui.change('original')
    assert.equal(ui.home.ptz, null)
    const [video] = ui.videos
    video.dispatchEvent(new Event('playing'))
    assert.equal(ui.home.ptz, 'current')
    video.dispatchEvent(new Event('pause'))
    assert.equal(ui.home.ptz, null)
    video.dispatchEvent(new Event('playing'))
    assert.equal(ui.home.ptz, 'current')
    ui.tab('tplink')
    assert.equal(ui.home.ptz, null)
    assert.equal(ui.direct.ptz, 'current')
    ui.hide()
    const backup = compatible({ session: { ...session, kudoudingCamera: false, tplinkCamera: false } })
    backup.click()
    backup.calls[0].controller.enqueue(packet)
    await setImmediate()
    assert.equal(backup.home.ptz, null)
    backup.stop()
})

test('camera chat hints only name individually permitted PTZ devices on the current entry', () => {
    const session = { ...local, agentConfigured: true, agentCamera: 'ptz', tplinkPtz: true, kudoudingCamera: true, kudoudingPtz: true }
    const names = changes => cameraChatAccess({ ...session, ...changes }).ptzNames
    assert.deepEqual(names({}), ['TP-LINK 云台', '酷豆丁云台'])
    assert.deepEqual(names({ tplinkPtz: false }), ['酷豆丁云台'])
    assert.deepEqual(names({ kudoudingCamera: false }), ['TP-LINK 云台'])
    for (const change of [{ agentCamera: 'read' }, { remote: true }, { authenticated: false }, { agentConfigured: false }]) {
        assert.deepEqual(names(change), [])
    }
})

test('酷豆丁 allows Stop to interrupt a step, ignores stale probes and never queues or replays movement', async () => {
    const keys = ['left', 'up', 'stop', 'down', 'right'].map(ptz => Object.assign(new EventTarget(), { dataset: { ptz } }))
    const retry = new EventTarget(), notice = {}, requests = []
    const panel = { append() {}, querySelectorAll: () => keys, querySelector: key => key === '.ptz-message' ? notice : retry }
    const render = createCameraPtz({
        camera: 'kudouding', byId: id => id === 'kudouding-ptz' ? panel : { content: { cloneNode() {} } },
        jsonRequest(url, init) {
            assert.equal(url, '/api/direct/kudouding/ptz')
            const work = Promise.withResolvers()
            requests.push({ init, ...work })
            return work.promise
        },
    })
    const click = key => keys.find(button => button.dataset.ptz === key).dispatchEvent(new Event('click'))
    const ready = { supported: true, method: 'continuous', axes: ['pan', 'tilt'] }
    render('first')
    assert.equal(requests[0].init.method, undefined)
    assert.ok(keys.every(button => button.disabled))
    render('next')
    assert.ok(requests[0].init.signal.aborted)
    requests[0].resolve(ready)
    await setImmediate()
    click('up')
    assert.equal(requests.length, 2)
    requests[1].resolve(ready)
    await setImmediate()
    click('left')
    click('right')
    assert.equal(requests.length, 3)
    assert.deepEqual(keys.filter(button => !button.disabled).map(b => b.dataset.ptz), ['stop'])
    click('stop')
    click('stop')
    assert.equal(requests.length, 4)
    assert.ok(requests[2].init.signal.aborted)
    assert.equal(requests[3].init.headers['X-Dashboard-Session'], 'next')
    assert.deepEqual(JSON.parse(requests[3].init.body), { sessionStamp: 'next', action: 'stop' })
    requests[2].resolve({ ok: true })
    requests[3].reject(Object.assign(new Error('private'), { status: 403 }))
    await setImmediate()
    assert.ok(keys.every(button => button.disabled))
    assert.doesNotMatch(notice.textContent, /private/)
    render(null)
    assert.ok(panel.hidden)
    assert.equal(requests.length, 4)
})

test('direct camera aliases follow the current grant without changing sources or starting playback', () => {
    for (const android of [false, true]) {
        const session = { ...local, tplinkAutoplay: false, haimababiCamera: true, tplinkCameraName: '客厅双眼', haimababiCameraName: '睡眠区' }
        const ui = compatible({ session, android })
        assert.equal(ui.direct.choices.tplink.textContent, '客厅双眼')
        assert.equal(ui.direct.title.textContent, '客厅双眼 · 直连')
        assert.equal(ui.direct.choices.haimababi.textContent, '睡眠区')
        assert.equal(ui.haimababi.title.textContent, '睡眠区')
        ui.removeDirect()
        assert.equal(ui.state.session.tplinkCameraName, undefined)
        assert.equal(ui.direct.choices.tplink.title, 'TP-LINK 双摄')
        session.haimababiCamera = false
        ui.renderDirect()
        assert.equal(ui.direct.choices.haimababi.title, '海马爸比')
        assert.equal(ui.haimababi.title.textContent, '海马爸比智慧')
        assert.equal(ui.calls.length, 0)
    }
})

test('海马爸比 is an independent, manually started source even without HA or TP-LINK', async () => {
    const session = { authenticated: true, sessionStamp: 'here', haimababiCamera: true }
    for (const invalid of [{ remote: true }, { sessionStamp: '' }, { authenticated: false }, { haimababiCamera: false }]) {
        const ui = compatible({ session: { ...session, ...invalid } })
        assert.equal(ui.haimababi.section.hidden, true)
        ui.clickHaima()
        assert.equal(ui.calls.length, 0)
    }
    for (const reason of ['hidden', 'logout', 'revoked']) {
        const ui = compatible({ session: { ...session }, android: reason === 'hidden' })
        assert.equal(ui.haimababi.section.hidden, false)
        assert.equal(ui.direct.tabs.hidden, true)
        assert.equal(ui.calls.length, 0)
        ui.clickHaima()
        await setImmediate()
        const [{ init, controller, url }] = ui.calls
        assert.equal(url, '/api/direct/haimababi/live.mjpeg')
        assert.equal(init.headers['X-Dashboard-Session'], session.sessionStamp)
        assert.equal(init.cache, 'no-store')
        controller.enqueue(packet)
        await setImmediate()
        assert.equal(ui.draws.length, 1)
        // A later inventory refresh can add the home camera without replacing this feed.
        ui.renderDirect()
        assert.equal(ui.haimababi.section.hidden, false)
        assert.equal(ui.direct.tabs.hidden, false)
        assert.equal(ui.direct.choices.tplink.hidden, true)
        assert.equal(ui.home.section.hidden, true)
        if (reason === 'hidden') ui.hide()
        else {
            if (reason === 'revoked') ui.state.session.haimababiCamera = false
            else ui.state.signingOut = true
            ui.renderDirect()
            assert.equal(ui.haimababi.section.hidden, true)
        }
        assert.equal(init.signal.aborted, true)
        assert.ok(!ui.haimababi.frame.video)
        assert.equal(ui.calls.length, 1)
    }
})

test('a failed 海马爸比 feed cannot disable TP-LINK or expose upstream error details', async () => {
    for (const status of [403, 404, 503]) {
        const session = { ...local, haimababiCamera: true }
        const ui = fixture({ session, fetch: async () => new Response('private', { status }) })
        ui.tab('haimababi')
        await setImmediate()
        assert.equal(ui.haimababi.section.hidden, status !== 503)
        if (status === 503) assert.equal(ui.haimababi.toggle.textContent, '重试')
        assert.doesNotMatch(ui.haimababi.status.text, /private/)
        assert.equal(session.tplinkCamera, true)
        assert.equal(ui.timers.size, 0)
        assert.equal(ui.hls.length, 0)
    }
})

test('TP-LINK autoplays both lenses on entry, retries just the failed feed, and clears both on hide', async () => {
    const ui = compatible({ session: { ...local, tplinkPtz: true } })
    assert.equal(ui.direct.section.hidden, false)
    ui.renderDirect()
    ui.autoplay()
    await setImmediate()
    assert.equal(ui.calls.length, 2)
    for (const [index, call] of ui.calls.entries()) {
        assert.equal(call.url, '/api/direct/tplink/' + (index + 1) + '/live.mjpeg')
        assert.equal(call.init.headers['X-Dashboard-Session'], 'current')
        assert.equal(call.init.cache, 'no-store')
        call.controller.enqueue(packet)
    }
    await setImmediate()
    assert.equal(ui.draws.length, 2)
    assert.equal(ui.direct.ptz, 'current')
    assert.ok(ui.direct.lenses.every(lens => lens.section.dataset.state === 'playing'))
    ui.calls[1].controller.close()
    await setImmediate()
    ui.autoplay()
    assert.equal(ui.calls.length, 2)
    assert.equal(ui.direct.lenses[1].toggle.hidden, false)
    ui.direct.lenses[1].toggle.dispatchEvent(new Event('click'))
    assert.equal(ui.calls.length, 3)
    assert.equal(ui.calls[2].url, '/api/direct/tplink/2/live.mjpeg')
    assert.equal(ui.calls[0].init.signal.aborted, false)
    ui.hide()
    assert.ok(ui.calls.every(call => call.init.signal.aborted))
    assert.ok(ui.direct.lenses.every(lens => !lens.frame.video))
    assert.equal(ui.direct.ptz, null)
    assert.equal(ui.hls.length, 0)
})

test('TP-LINK waits for a visible device board and respects both manual mode and Stop', () => {
    for (const page of ['memory', 'capabilities', 'agent']) {
        const ui = compatible({ session: { ...local }, android: true, singlePanel: true, page })
        assert.equal(ui.calls.length, 0)
    }
    for (const tplinkAutoplay of [true, false]) {
        const ui = compatible({ session: { ...local, tplinkAutoplay }, page: 'agent', singlePanel: false })
        assert.equal(ui.calls.length, tplinkAutoplay ? 2 : 0)
        if (!tplinkAutoplay) ui.clickDirect()
        assert.equal(ui.direct.toggle.textContent, '停止双摄')
        ui.clickDirect()
        ui.renderDirect()
        ui.autoplay()
        assert.equal(ui.direct.toggle.textContent, '播放双摄')
        assert.equal(ui.calls.length, 2)
        assert.ok(ui.calls.every(call => call.init.signal.aborted))
    }
})

test('switching between TP-LINK and an authorized HA source only releases hidden feeds', async () => {
    for (const remote of [false, true]) {
        const ui = compatible({ session: { ...local, remote } })
        ui.renderDirect()
        assert.equal(ui.home.section.hidden, true)
        ui.tab('all')
        await setImmediate()
        assert.equal(ui.calls.length, 3)
        assert.ok(ui.calls.every(call => !call.init.signal.aborted))
        ui.tab('home')
        assert.deepEqual(ui.calls.map(call => call.init.signal.aborted), [true, true, false])
        ui.tab('tplink')
        assert.deepEqual(ui.calls.map(call => call.init.signal.aborted), [true, true, true, false, false])
        ui.clickDirect()
        assert.ok(ui.calls.every(call => call.init.signal.aborted))
    }
})

test('the camera shortcuts track each local vision grant independently of live preview on desktop and Android', async () => {
    for (const android of [false, true]) {
        const session = { ...local, agentConfigured: true, agentCamera: 'read', visionConfigured: true,
            kudoudingCamera: true, haimababiCamera: true, tplinkVision: true }
        const ui = compatible({ session, android, singlePanel: android })
        const ask = id => !ui.byId(id + '-camera-ask').hidden
        assert.deepEqual(['tplink', 'home', 'haimababi'].map(ask), [true, false, false])
        await ui.refresh({ ...session, tplinkVision: false, kudoudingVision: true, haimababiVision: true })
        assert.deepEqual(['tplink', 'home', 'haimababi'].map(ask), [false, true, true])
        assert.doesNotMatch(ui.byId('camera-prompt').textContent, /双摄/)
        assert.equal(ui.calls.length, 2)
        assert.ok(ui.calls.every(call => !call.init.signal.aborted))
        ui.hide()
    }
})

test('a remote TP-LINK grant plays only the two preview feeds on desktop and Android', async () => {
    for (const android of [false, true]) {
        const session = { ...local, remote: true, tplinkCameraName: '双镜头', tplinkAutoplay: true,
            tplinkPtz: true, tplinkVision: true, haimababiCamera: true,
            agentConfigured: true, agentCamera: 'read', visionConfigured: true }
        const ui = compatible({ session, android, singlePanel: android })
        assert.equal(ui.direct.section.hidden, false)
        assert.equal(ui.direct.title.textContent, '双镜头 · 远程预览')
        ui.renderDirect([])
        assert.equal(ui.home.section.hidden, true)
        assert.equal(ui.direct.tabs.hidden, true)
        assert.equal(ui.haimababi.section.hidden, true)
        assert.equal(ui.byId('tplink-camera-ask').hidden, true)
        assert.equal(ui.byId('camera-prompt').hidden, true)
        assert.deepEqual(ui.calls.map(call => call.url), ['/api/direct/tplink/1/live.mjpeg', '/api/direct/tplink/2/live.mjpeg'])
        for (const { init, controller } of ui.calls) {
            assert.equal(init.headers['X-Dashboard-Session'], 'current')
            assert.equal(init.credentials, 'same-origin')
            assert.equal(init.redirect, 'error')
            assert.equal(init.cache, 'no-store')
            controller.enqueue(packet)
        }
        await setImmediate()
        assert.equal(ui.draws.length, 2)
        assert.equal(ui.direct.ptz, null)
        ui.hide()
        assert.ok(ui.calls.every(call => call.init.signal.aborted))
        assert.ok(ui.direct.lenses.every(lens => !lens.frame.video))
        await ui.resume({ ...session, tplinkCameraName: '新名称' })
        assert.equal(ui.direct.title.textContent, '新名称 · 远程预览')
        assert.equal(ui.calls.length, 4)
        await ui.refresh({ ...session, tplinkCamera: false })
        assert.equal(ui.direct.section.hidden, true)
        assert.equal(ui.state.session.tplinkCameraName, undefined)
        assert.ok(ui.calls.every(call => call.init.signal.aborted))
        assert.ok(ui.direct.lenses.every(lens => !lens.frame.video))
    }
})

test('remote 酷豆丁 offers manual MJPEG only and rechecks the grant before resuming on desktop and Android', async () => {
    for (const android of [false, true]) {
        const session = { authenticated: true, remote: true, sessionStamp: 'remote', kudoudingCamera: true,
            kudoudingCameraName: '儿童房', kudoudingPtz: true, kudoudingVision: true,
            agentConfigured: true, agentCamera: 'ptz', visionConfigured: true }
        const ui = compatible({ session: { ...session }, android, singlePanel: android })
        assert.equal(ui.home.section.hidden, false)
        assert.equal(ui.direct.tabs.hidden, true)
        assert.equal(ui.home.title.textContent, '儿童房 · 远程预览')
        assert.equal(ui.home.canInspect, false)
        assert.equal(ui.byId('home-camera-ask').hidden, true)
        assert.equal(ui.byId('camera-prompt').hidden, true)
        assert.equal(ui.byId('vision-ptz-info').hidden, true)
        assert.equal(ui.home.profile.hidden, true)
        assert.deepEqual(ui.home.profiles.options.map(option => option.value), ['smooth'])
        ui.change('original')
        ui.click()
        assert.equal(ui.videos.length, 0)
        ui.change('smooth')
        ui.hide()
        await ui.resume(session)
        assert.equal(ui.calls.length, 0)
        ui.click()
        const [{ url, init, controller }] = ui.calls
        assert.equal(url, '/api/direct/kudouding/live.mjpeg')
        assert.equal(init.headers['X-Dashboard-Session'], 'remote')
        assert.equal(init.credentials, 'same-origin')
        assert.equal(init.redirect, 'error')
        assert.equal(init.cache, 'no-store')
        controller.enqueue(packet)
        await setImmediate()
        assert.equal(ui.draws.length, 1)
        assert.equal(ui.home.ptz, null)
        ui.hide()
        assert.ok(init.signal.aborted)
        assert.equal(ui.home.frame.video, undefined)
        await ui.resume({ ...session, kudoudingCameraName: '新名称' })
        assert.equal(ui.home.title.textContent, '新名称 · 远程预览')
        assert.deepEqual(ui.calls.map(call => call.url), [url, url])
        ui.click()
        ui.hide()
        await ui.resume(session)
        assert.equal(ui.calls.length, 2)
        ui.click()
        ui.hide()
        await ui.resume({ ...session, kudoudingCamera: false })
        assert.equal(ui.calls.length, 3)
        assert.ok(ui.calls.every(call => call.init.signal.aborted))
        assert.equal(ui.home.section.hidden, true)
        assert.equal(ui.state.session.kudoudingCameraName, undefined)
        assert.equal(ui.home.profiles.options.length, 0)
        await ui.refresh(session)
        assert.equal(ui.home.section.hidden, false)
        assert.equal(ui.calls.length, 3)
        assert.equal(ui.hls.length, 0)
    }
})

test('remote camera tabs and side-by-side preview keep independent grants on desktop and Android', async () => {
    for (const android of [false, true]) {
        const session = { ...local, remote: true, kudoudingCamera: true, kudoudingCameraName: '窗边' }
        const ui = compatible({ session: { ...session }, android, singlePanel: android })
        assert.equal(ui.direct.tabs.hidden, false)
        assert.equal(ui.direct.choices.home.textContent, '窗边')
        assert.equal(ui.home.section.hidden, true)
        assert.equal(ui.calls.length, 2)
        ui.tab('home')
        assert.deepEqual(ui.calls.map(call => call.init.signal.aborted), [true, true, false])
        assert.equal(ui.calls[2].url, '/api/direct/kudouding/live.mjpeg')
        ui.tab('all')
        assert.equal(ui.calls.length, 5)
        ui.renderDirect([])
        assert.ok(ui.calls.slice(2).every(call => !call.init.signal.aborted))
        await ui.refresh({ ...session, kudoudingCamera: false })
        assert.ok(ui.calls[2].init.signal.aborted)
        assert.equal(ui.home.frame.video, undefined)
        assert.equal(ui.home.section.hidden, true)
        assert.ok(ui.calls.slice(3).every(call => !call.init.signal.aborted))
        await ui.refresh({ ...session, tplinkCamera: false })
        assert.ok(ui.calls.every(call => call.init.signal.aborted))
        assert.equal(ui.home.section.hidden, false)
        assert.equal(ui.direct.section.hidden, true)
        ui.click()
        ui.state.signingOut = true
        ui.renderDirect()
        assert.equal(ui.calls.length, 6)
        assert.ok(ui.calls[5].init.signal.aborted)
        assert.equal(ui.home.section.hidden, true)
    }
})

test('separate remote HA and 酷豆丁 grants never carry playback across a source change', async () => {
    const session = { authenticated: true, remote: true, sessionStamp: 'remote' }
    const devices = [{ id: 'ha-camera', name: '门口', entities: [first] }]
    const ui = compatible({ session: { ...session } })
    ui.renderDirect(devices)
    assert.equal(ui.home.deviceId, 'ha-camera')
    ui.click()
    assert.equal(ui.calls[0].url, '/api/cameras/camera.first/stream/live.mjpeg')
    await ui.refresh({ ...session, kudoudingCamera: true })
    assert.ok(ui.calls[0].init.signal.aborted)
    assert.equal(ui.calls.length, 1)
    ui.renderDirect(devices)
    assert.equal(ui.home.deviceId, null)
    assert.equal(ui.home.title.textContent, '酷豆丁摄像头 · 远程预览')
    ui.click()
    assert.equal(ui.calls[1].url, '/api/direct/kudouding/live.mjpeg')
    await ui.refresh(session)
    assert.ok(ui.calls[1].init.signal.aborted)
    ui.renderDirect(devices)
    assert.equal(ui.home.deviceId, 'ha-camera')
    assert.equal(ui.home.title.textContent, '门口')
    ui.hide()
    await ui.resume(session)
    assert.equal(ui.calls.length, 2)
})

test('remote 酷豆丁 clears expired sessions, drops revoked grants and permits retry on transient failures', async () => {
    for (const status of [401, 403, 404, 503]) {
        const ui = fixture({
            session: { ...local, remote: true, tplinkAutoplay: false, kudoudingCamera: true, kudoudingCameraName: '窗边' },
            fetch: async () => new Response('secret', { status }),
        })
        ui.tab('home')
        await setImmediate()
        assert.equal(ui.state.session.authenticated, status !== 401)
        assert.equal(ui.home.section.hidden, status !== 503)
        assert.equal(ui.direct.section.hidden, status === 401 || status === 503)
        if (status === 503) assert.equal(ui.home.toggle.textContent, '重试')
        else assert.equal(ui.state.session.kudoudingCameraName, undefined)
        assert.equal(ui.home.frame.video, undefined)
        assert.doesNotMatch(ui.home.status.text, /secret/)
        assert.equal(ui.timers.size, 0)
    }
})

test('remote TP-LINK respects manual mode, Stop, visible pages and revocation during backgrounding', async () => {
    const session = { ...local, remote: true, tplinkAutoplay: false }
    const narrow = compatible({ session: { ...session, tplinkAutoplay: true }, android: true, singlePanel: true, page: 'agent' })
    assert.equal(narrow.calls.length, 0)
    for (const android of [false, true]) {
        const ui = compatible({ session: { ...session, tplinkCamera: false }, android, singlePanel: android })
        assert.equal(ui.direct.section.hidden, true)
        await ui.refresh(session)
        assert.equal(ui.direct.section.hidden, false)
        assert.equal(ui.calls.length, 0)
        ui.clickDirect()
        assert.equal(ui.calls.length, 2)
        ui.clickDirect()
        ui.hide()
        await ui.resume({ ...session, tplinkAutoplay: true })
        assert.equal(ui.calls.length, 2)
        ui.clickDirect()
        assert.equal(ui.calls.length, 4)
        ui.hide()
        await ui.resume({ ...session, tplinkCamera: false })
        ui.clickDirect()
        assert.equal(ui.calls.length, 4)
        assert.ok(ui.calls.every(call => call.init.signal.aborted))
        assert.equal(ui.direct.section.hidden, true)
    }
})

test('TP-LINK refuses missing grants or stale sessions, never falls back to HA and clears video on logout', async () => {
    for (const remote of [false, true]) {
        for (const invalid of [{ tplinkCamera: undefined }, { tplinkCamera: false }, { authenticated: false }, { sessionStamp: '' }]) {
            const ui = compatible({ session: { ...local, remote, ...invalid } })
            assert.equal(ui.direct.section.hidden, true)
            ui.clickDirect()
            assert.equal(ui.calls.length, 0)
        }
        const ui = compatible({ session: { ...local, remote } })
        await setImmediate()
        ui.state.signingOut = true
        ui.renderDirect()
        assert.ok(ui.calls.every(call => call.init.signal.aborted))
        assert.equal(ui.direct.section.hidden, true)
    }
})

test('TP-LINK clears the current view and activity if the camera becomes unavailable', async () => {
    const ui = compatible({ session: { ...local, childActivity: { last: { text: 'private' } } } })
    await setImmediate()
    ui.removeDirect()
    assert.equal(ui.calls[0].init.signal.aborted, true)
    assert.equal(ui.direct.section.hidden, true)
    assert.ok(ui.direct.lenses.every(lens => !lens.frame.video))
    assert.equal(ui.state.session.childActivity, undefined)
    ui.clickDirect()
    assert.equal(ui.calls.length, 2)
})

test('TP-LINK clears access on remote login expiry or loss of permission without exposing error payloads', async () => {
    for (const [remote, status] of [[false, 403], [false, 404], [true, 401], [true, 403], [true, 404]]) {
        const ui = fixture({
            session: { ...local, remote },
            fetch: async () => new Response('secret', { status }),
        })
        await setImmediate()
        if (status === 401) assert.equal(ui.state.session.authenticated, false)
        else assert.equal(ui.state.session.tplinkCamera, false)
        assert.equal(ui.direct.section.hidden, true)
        assert.ok(ui.direct.lenses.every(lens => !lens.frame.video))
        for (const lens of ui.direct.lenses) assert.doesNotMatch(lens.status.text, /secret/)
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

test('camera quality choices merge only verified aliases and keep every distinct available feed', () => {
    const ui = compatible()
    const third = { ...first, id: 'camera.third', name: 'PROFILE_002' }
    const groups = [[first.id, third.id]]
    const labels = () => ui.home.profiles.options.map(option => option.textContent)
    ui.render([first, third])
    assert.deepEqual(labels(), ['视频源 1 · 流畅', '视频源 1 · 原画', '视频源 3 · 流畅', '视频源 3 · 原画'])
    ui.render([first, third], groups)
    assert.deepEqual(labels(), ['流畅', '原画'])
    assert.deepEqual(ui.home.profiles.options.map(option => option.value), ['mjpeg:camera.first', 'camera.first'])
    ui.render([first, third, { ...first, id: 'camera.second', name: 'PROFILE_001' }], groups)
    assert.deepEqual(labels(), ['视频源 1 · 流畅', '视频源 1 · 原画', '视频源 2 · 流畅', '视频源 2 · 原画'])
    ui.render([first, { ...third, compatibleVideo: false }], groups)
    assert.deepEqual(labels(), ['视频源 1 · 流畅', '视频源 1 · 原画', '视频源 3'])
})

test('an authorized alternate keeps playing as its alias recovers and stops on access loss', async () => {
    for (const android of [false, true]) {
        const ui = compatible({ android })
        const third = { ...first, id: 'camera.third', name: 'PROFILE_002' }
        const groups = [[first.id, third.id]]
        ui.render([third])
        assert.equal(ui.home.profiles.value, 'mjpeg:camera.third')
        const playing = ui.play()
        await setImmediate()
        assert.equal(ui.calls[0].url, '/api/cameras/camera.third/stream/live.mjpeg')
        ui.render([{ ...first, state: 'unavailable' }, third], groups)
        ui.render([first, third], groups)
        assert.equal(ui.home.profiles.value, 'mjpeg:camera.third')
        assert.equal(ui.calls[0].init.signal.aborted, false)
        ui.change('camera.third')
        await playing
        await setImmediate()
        assert.equal(ui.hls[0].url, '/api/cameras/camera.third/stream/master_playlist.m3u8')
        ui.render([first, third], groups)
        assert.equal(ui.home.profiles.value, 'camera.third')
        assert.equal(ui.home.profiles.options.length, 2)
        ui.render([first])
        assert.equal(ui.hls[0].destroyed, true)
        assert.equal(ui.home.profiles.value, 'mjpeg:camera.first')
        assert.equal(ui.calls.length, 1)
    }
})

test('only eligible cameras offer compatible video first, with independent HLS selection preserved on refresh', async () => {
    const ui = compatible()
    const second = { ...first, id: 'camera.second', name: 'PROFILE_1', compatibleVideo: false }
    ui.render([first, second, { ...first, id: 'camera.off', state: 'off' }])
    assert.deepEqual(ui.home.profiles.options.map(item => item.textContent), ['视频源 1 · 流畅', '视频源 1 · 原画', '视频源 2'])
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

test('the Android shell releases wide-screen video while backgrounded or choosing a different connection', async () => {
    const ui = fixture({ android: true })
    await ui.play()
    assert.ok(ui.home.feed)
    ui.hide()
    assert.ok(!ui.home.feed)
    assert.equal(ui.home.section.dataset.state, 'idle')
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
