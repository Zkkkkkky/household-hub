import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { setImmediate } from 'node:timers/promises'
import { runInNewContext } from 'node:vm'
import { createRemoteAccess, passkeyRequest, showBrowserApproval } from './public/remote.js'
import { createRobotVideo } from './public/robot-video.js'

const html = readFileSync(new URL('./public/index.html', import.meta.url), 'utf8')
const app = readFileSync(new URL('./public/app.js', import.meta.url), 'utf8')
const origin = 'https://hub.example.com'
const stamp = 'current-session'
const local = { authenticated: true, remoteSetup: true, sessionStamp: stamp }
const guest = { remote: true, authenticated: false }
const keys = { id: 'credential', type: 'public-key', rawId: 'credential' }

class Element extends EventTarget {
    children = []
    dataset = {}
    hidden = true
    append(...nodes) { this.children.push(...nodes) }
    replaceChildren(...nodes) { this.children = nodes }
    setAttribute(key, value) { this[key] = value }
    removeAttribute(key) { delete this[key] }
    querySelectorAll() { return [] }
    click() { this.dispatchEvent(new Event('click')) }
    showModal() { this.open = true }
    close() { this.open = false; this.dispatchEvent(new Event('close')) }
}

test('robot streams attach the remote session stamp to the POST header only', async t => {
    const nodes = new Map()
    const byId = id => {
        if (!nodes.has(id)) nodes.set(id, new Element())
        return nodes.get(id)
    }
    const page = Object.assign(new EventTarget(), { defaultView: new EventTarget() })
    Object.assign(byId('device-dialog'), { ownerDocument: page, open: true })
    byId('robot-video-frame').getContext = () => ({})
    const request = t.mock.method(globalThis, 'fetch', async () => Response.json({}, { status: 403 }))
    const original = globalThis.createImageBitmap
    globalThis.createImageBitmap = () => assert.fail('no frames')
    t.after(() => {
        if (original) globalThis.createImageBitmap = original
        else delete globalThis.createImageBitmap
    })
    let current
    const player = createRobotVideo(byId, () => {}, null, () => current)
    t.after(() => player.stop())
    player.render({ vacuumId: 'vacuum.trial', status: 'ready' })
    byId('robot-video-toggle').click()
    await setImmediate()
    assert.equal(request.mock.calls[0].arguments[1].headers, undefined)
    current = stamp
    byId('robot-video-toggle').click()
    await setImmediate()
    const [url, options] = request.mock.calls[1].arguments
    assert.equal(url, '/api/robot-video/vacuum.trial')
    assert.equal(options.method, 'POST')
    assert.equal(options.body, undefined)
    assert.deepEqual(options.headers, { 'X-Dashboard-Session': stamp })
})

function fixture({ hash = '', handler, signedIn = false, userAgent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
    hints = {}, framed = false, secure = true, approval = false } = {}) {
    const nodes = new Map()
    const byId = id => {
        assert.ok(html.includes('id="' + id + '"'), id)
        if (!nodes.has(id)) nodes.set(id, new Element())
        return nodes.get(id)
    }
    let timer, expired, reloaded, assigned, replaced
    const calls = []
    const page = {
        location: {
            protocol: secure ? 'https:' : 'http:', pathname: '/', search: '', hash,
            assign(value) { assigned = value },
            reload() { reloaded = true },
        },
        document: { createElement: () => new Element(), body: { classList: { toggle() {} } } },
        history: { replaceState(_data, _title, url) { replaced = url } },
        setTimeout(callback) { timer = callback },
        clearTimeout() { timer = null },
        isSecureContext: secure,
        confirm: () => true,
        PublicKeyCredential: {
            parseCreationOptionsFromJSON: options => ({ ...options, parsed: 'create' }),
            parseRequestOptionsFromJSON: options => ({ ...options, parsed: 'get' }),
        },
        navigator: { userAgent, ...hints, credentials: {
            async create({ publicKey }) {
                assert.equal(publicKey.parsed, 'create')
                return { toJSON: () => keys }
            },
            async get({ publicKey }) {
                assert.equal(publicKey.parsed, 'get')
                return { toJSON: () => keys }
            },
        } },
    }
    const events = {}
    page.top = framed ? {} : page
    page.addEventListener = (type, listener) => { events[type] = listener }
    if (approval) {
        page.location = new URL(origin)
        return { page, byId, events, get: id => byId('remote-' + id) }
    }
    let launch
    const browser = byId('remote-browser')
    const listen = browser.addEventListener.bind(browser)
    browser.addEventListener = (type, listener) => {
        if (type === 'click') launch = listener
        listen(type, listener)
    }
    const ui = createRemoteAccess({
        page, byId, sessionStamp: () => signedIn ? stamp : null,
        onExpired() { expired = true },
        signOut() { signedIn = false; ui.render(guest) },
        jsonRequest(path, options) {
            const data = options?.body ? JSON.parse(options.body) : undefined
            calls.push({ path, data })
            if (path === '/api/session') {
                assert.equal(options.cache, 'no-store')
                assert.equal(options.method, undefined)
            } else if (options) {
                assert.equal(options.method, 'POST')
                assert.equal(options.headers['Content-Type'], 'application/json')
                assert.equal(options.redirect, 'error')
            }
            return handler?.(path, data)
        },
    })
    return {
        ...ui, page, byId, calls, events, launch: () => launch({ isTrusted: true }), get: id => byId('remote-' + id),
        get expired() { return expired }, get timer() { return timer },
        get reloaded() { return reloaded }, get assigned() { return assigned }, get replaced() { return replaced },
    }
}

const newApp = 'Mobile HouseholdAndroid/1 HouseholdBrowserLogin/1'
const appGuest = { ...guest, androidBrowserLogin: true }
const state = 'A'.repeat(43)
const pkce = 'B'.repeat(42) + 'A'
const code = 'C'.repeat(42) + 'A'

test('trusting a private desktop is opt-in and only changes the final ordinary passkey verification', async () => {
    assert.match(html, /信任此电脑，30 天内免重复验证/)
    assert.match(html, /仅限私人电脑.*退出登录或锁定账号.*后台撤销/)
    assert.doesNotMatch(html.match(/<input id="remote-remember"[^>]*>/)[0], /checked/)
    for (const remember of [false, true]) {
        const ui = fixture({ handler: path => path.endsWith('/options') ? { options: {}, challengeId: 'sign' } : { ok: true } })
        ui.render(guest)
        assert.equal(ui.get('trust').hidden, false)
        assert.equal(ui.get('remember').checked, false)
        ui.get('remember').checked = remember
        ui.get('authenticate').click()
        assert.equal(ui.get('remember').disabled, true)
        await setImmediate()
        assert.deepEqual(ui.calls, [
            { path: '/api/remote/login/options', data: {} },
            { path: '/api/remote/login/verify', data: { challengeId: 'sign', credential: keys, ...(remember && { rememberComputer: true }) } },
        ])
        assert.ok(ui.reloaded)
    }
})

test('pairing links, phones, tablets, embedded pages and App flows cannot request or resume desktop trust', async () => {
    const resume = { ...guest, remoteResume: true }
    for (const options of [
        { hash: '#pair=one-time' }, { hash: '#app-login=' + state + '.' + pkce },
        { userAgent: 'Mobile Safari' }, { userAgent: 'Android' }, { userAgent: 'iPad' },
        { userAgent: newApp }, { userAgent: 'HouseholdAndroid/1' }, { userAgent: 'HouseholdBrowserLogin/1' },
        { hints: { userAgentData: { mobile: true } } }, { userAgent: 'Macintosh', hints: { maxTouchPoints: 5 } },
        { framed: true }, { secure: false },
    ]) {
        const ui = fixture({ ...options, handler: path => path.endsWith('/options') ? { options: {}, challengeId: 'id' } : { ok: true } })
        assert.equal(await ui.resume(resume), resume)
        assert.deepEqual(ui.calls, [])
        ui.render(resume)
        assert.equal(ui.get('trust').hidden, true)
        ui.get('remember').checked = true
        ui.get('authenticate').click()
        await setImmediate()
        for (const { data } of ui.calls) assert.equal(data.rememberComputer, undefined)
    }
    for (const session of [guest, { ...local, remoteResume: true }, { ...resume, authenticated: true }]) {
        const ui = fixture()
        assert.equal(await ui.resume(session), session)
        assert.deepEqual(ui.calls, [])
    }
})

test('a remembered desktop exchanges once, rereads the authenticated session and clears expiry notes on logout', async () => {
    const guestSession = { ...guest, remoteResume: true }
    const signedIn = { remote: true, authenticated: true, sessionStamp: stamp,
        trustedComputerUntil: Date.now() + 86400000, trustedComputerId: '1234abcd' }
    const ui = fixture({ hash: '#devices', handler: path => path === '/api/session' ? signedIn : { ok: true } })
    assert.equal(await ui.resume(guestSession), signedIn)
    assert.equal(await ui.resume(guestSession), guestSession)
    assert.deepEqual(ui.calls, [
        { path: '/api/remote/login/verify', data: { flow: 'remembered' } },
        { path: '/api/session', data: undefined },
    ])
    assert.equal(ui.reloaded, undefined)
    ui.render(signedIn)
    assert.equal(ui.get('entry').hidden, true)
    assert.equal(ui.get('computer-status').hidden, false)
    assert.match(ui.get('computer-status').textContent, /受信任至.*编号 1234abcd.*锁定账号/)
    assert.match(ui.byId('sign-out').title, /取消此电脑的信任/)
    assert.match(ui.byId('chat-sign-out').textContent, /取消此电脑的信任/)
    ui.render({ ...signedIn, trustedComputerUntil: Date.now() - 1 })
    assert.equal(ui.get('computer-status').hidden, true)
    ui.render(signedIn)
    ui.render(guestSession)
    assert.equal(ui.get('entry').hidden, false)
    assert.equal(ui.get('remember').checked, false)
    assert.equal(ui.get('computer-status').textContent, '')
    assert.equal(ui.byId('chat-sign-out').textContent, '退出连接')
    assert.equal(ui.calls.length, 2)
})

test('when a second tab wins the cookie exchange the browser rechecks once without replaying it', async () => {
    const session = { ...guest, remoteResume: true }
    const current = { remote: true, authenticated: true, sessionStamp: stamp }
    for (const status of [403, 409]) {
        const ui = fixture({ handler(path) {
            if (path === '/api/session') return current
            throw Object.assign(new Error('another tab'), { status })
        } })
        assert.equal(await ui.resume(session), current)
        assert.equal(await ui.resume(session), session)
        assert.deepEqual(ui.calls.map(({ path }) => path), ['/api/remote/login/verify', '/api/session'])
        assert.equal(ui.reloaded, undefined)
    }
})

test('expired, revoked, unreachable and unconfirmed desktop logins fall back to passkeys without retry loops', async () => {
    const session = { ...guest, remoteResume: true }
    for (const failure of [403, 409, 0, 500, 'guest', 'missing-stamp', 'wrong-entry']) {
        const ui = fixture({ handler(path, data) {
            if (data?.flow === 'remembered' && typeof failure === 'number') {
                throw Object.assign(new Error('private'), { status: failure })
            }
            if (path === '/api/session') return failure === 'guest' ? session : failure === 'missing-stamp'
                ? { ...session, authenticated: true } : failure === 'wrong-entry' ? local : guest
            return path.endsWith('/options') ? { options: {}, challengeId: 'manual' } : { ok: true }
        } })
        assert.equal(await ui.resume(session), session)
        ui.render(session)
        ui.render(session)
        assert.equal(await ui.resume(session), session)
        assert.equal(ui.calls.filter(call => call.data?.flow === 'remembered').length, 1)
        assert.equal(ui.calls.filter(call => call.path === '/api/session').length, [0, 500].includes(failure) ? 0 : 1)
        assert.equal(ui.reloaded, undefined)
        assert.equal(ui.get('entry').hidden, false)
        assert.match(ui.get('error').textContent, /通行密钥/)
        assert.doesNotMatch(ui.get('error').textContent, /private/)
        ui.get('authenticate').click()
        await setImmediate()
        assert.deepEqual(ui.calls.at(-1), { path: '/api/remote/login/verify', data: { challengeId: 'manual', credential: keys } })
        assert.ok(ui.reloaded)
    }
})

test('dashboard startup revalidates the private account after resume and keeps locked or mismatched accounts covered', async () => {
    const startup = app.slice(app.indexOf('function appLoginMode('),
        app.indexOf('    if (state.session?.authenticated && !state.session.remote && state.session.agentChoices'))
        .replaceAll("await import('./account.js')", 'accountModule')
    for (const mode of ['unlocked', 'locked', 'other-account', 'android', 'pair']) {
        const initial = { ...guest, remoteResume: true }
        const restored = { authenticated: true, accounts: true, remote: true, sessionStamp: stamp }
        const ui = fixture({
            hash: mode === 'pair' ? '#pair=single-use' : '#devices',
            userAgent: mode === 'android' ? newApp : undefined,
            handler: path => path === '/api/session' ? restored : { ok: true },
        })
        let modules = 0
        let prompts = 0
        const context = {
            state: {}, URLSearchParams, AbortSignal, location: ui.page.location, byId: ui.byId,
            androidShell: mode === 'android', accountEvents: null, thinkingMode: {}, autoSpeak: {}, remoteAccess: undefined,
            loadRemoteAccess() { modules++; context.remoteAccess = ui },
            accountModule: { createAccount: ({ profile }) => ({ ...profile, preferences: {}, open() { prompts++ } }) },
            switchAccount() { assert.fail('no redirect during startup') },
            async jsonRequest(path, options) {
                if (path === '/api/session') return initial
                assert.equal(path, '/api/account')
                assert.equal(options.headers['X-Dashboard-Session'], stamp)
                return { sessionStamp: mode === 'other-account' ? 'other' : stamp, locked: mode === 'locked' }
            },
        }
        await runInNewContext('let account, pendingStamp;\n' + startup + '\n}\nstart()', context)
        assert.equal(context.state.sessionError, undefined)
        assert.equal(modules, 1)
        if (mode === 'android' || mode === 'pair') {
            assert.deepEqual(ui.calls, [])
            assert.equal(context.state.session, initial)
        } else {
            assert.deepEqual(ui.calls.map(call => call.path), ['/api/remote/login/verify', '/api/session'])
            if (mode === 'unlocked') assert.equal(context.state.session, restored)
            else {
                assert.equal(context.state.session, undefined)
                assert.equal(ui.byId('dashboard').hidden, true)
                assert.equal(prompts, 1)
            }
        }
    }
})

function openDashboard({ userAgent, session, current }) {
    const ui = fixture({ userAgent })
    const state = { session, generation: 1, snapshot: { devices: [{}] } }
    const noop = () => {}
    const requests = []
    let reloads = 0, stopped = 0, cleared = 0
    ui.byId('task-form').reset = noop
    const context = {
        state, remoteAccess: ui, byId: ui.byId, AbortSignal, location: { reload() { reloads++ } },
        androidShell: userAgent === newApp, accountEvents: null, pendingStamp: undefined, account: null,
        document: { hidden: false }, resuming: false, resumeCheck: new Element(), coverPage: noop,
        deviceGeneration: 0, scheduleRevision: 0, historyRevision: 0, persona: { reset: noop, render: noop },
        picker: null, catalog: null, systemPanel: null, speech: null, proactive: null, transfers: null,
        capabilities: null, memoryCenter: null, transferPanel: new Element(), detailDialog: new Element(),
        chatSettings: new Element(), toolsToggle: new Element(), controlFeedback: new Map(), controlDrafts: new Map(),
        pagePositions: new Map(), historyError: {}, thinkingMode: {}, messageInput: {}, deviceSearch: {}, autoSpeak: {},
        reminderToastTitle: {}, reminderToastBody: {}, reminderToast: {}, robotVideo: { render: noop, stop: noop },
        stopChatAudio: noop, closeEventStream: noop, showNotice: noop, renderPatrol: noop, renderPlugins: noop,
        renderPendingActions: noop, renderSchedules: noop, renderSkills: noop, renderHomeCamera: noop, renderDevices: noop,
        stopAllCameras() { stopped++ }, resetThread() { cleared++ },
        renderSession() { ui.render(state.session) },
        async jsonRequest(path) { requests.push(path); return current },
    }
    context.renderSession()
    const section = (start, end) => app.slice(app.indexOf(start), app.indexOf(end, app.indexOf(start)))
    runInNewContext([
        section('function clearConnection(', 'function resetDeviceView('),
        section('function switchAccount(', 'function appLoginMode('),
        section('async function disconnect()', 'function markNavigation('),
        section('async function resumePage()', "accountEvents?.addEventListener('message'"),
    ].join('\n'), context)
    function assertCleared() {
        assert.equal(state.session.authenticated, false)
        assert.equal(state.snapshot, null)
        assert.ok(ui.byId('dashboard').hidden)
        assert.ok(ui.get('computer-status').hidden)
        assert.ok(stopped)
        assert.equal(cleared, 1)
    }
    return { ...context, ui, requests, assertCleared, get reloads() { return reloads } }
}

test('an open trusted tab clears its private dashboard and reloads once after confirmed session expiry', async () => {
    const session = { remote: true, authenticated: true, sessionStamp: stamp, trustedComputerUntil: Date.now() + 86400000 }
    const current = { ...guest, remoteResume: true }
    for (const mode of ['resume', 'stream', 'both']) {
        const tab = openDashboard({ session, current })
        const checks = mode === 'stream' ? [] : [tab.resumePage(), tab.verifySession()]
        if (mode !== 'resume') {
            tab.clearConnection('expired')
            tab.clearConnection('expired')
            tab.assertCleared()
        }
        await Promise.all(checks)
        await tab.resumePage()
        tab.assertCleared()
        assert.deepEqual(tab.requests, ['/api/session'])
        assert.equal(tab.reloads, 1)
    }
})

test('logout, locking, revocation, device errors and ineligible tabs do not trigger desktop recovery', async () => {
    const active = { remote: true, authenticated: true, sessionStamp: stamp, trustedComputerUntil: Date.now() + 86400000 }
    const current = { ...guest, remoteResume: true }
    for (const scenario of [
        { session: active, current: guest },
        { session: active, current: active, device: true },
        { session: { ...active, trustedComputerUntil: undefined } },
        { session: { ...active, trustedComputerUntil: Date.now() - 1 } },
        { session: active, userAgent: newApp },
        { session: active, userAgent: 'Mobile Safari' },
    ]) {
        const tab = openDashboard({ current, ...scenario })
        if (scenario.device) tab.clearConnection('expired')
        else await tab.resumePage()
        await setImmediate()
        tab.assertCleared()
        assert.deepEqual(tab.requests, ['/api/session'])
        assert.equal(tab.reloads, 0)
    }
    const signedOut = openDashboard({ session: active, current })
    await signedOut.disconnect()
    signedOut.assertCleared()
    assert.deepEqual(signedOut.requests, ['/api/logout'])
    assert.equal(signedOut.reloads, 0)
    const locked = openDashboard({ session: active, current })
    locked.switchAccount()
    locked.assertCleared()
    assert.deepEqual(locked.requests, [])
    assert.equal(locked.reloads, 1, 'normal switch only')
})

test('a live session updates its trusted computer number and drops stale trust on revocation', async () => {
    const session = { remote: true, authenticated: true, sessionStamp: stamp }
    const current = { ...session, trustedComputerUntil: Date.now() + 86400000, trustedComputerId: '1234abcd' }
    const tab = openDashboard({ session, current })
    assert.equal(await tab.verifySession(), true)
    assert.match(tab.ui.get('computer-status').textContent, /编号 1234abcd/)
    delete current.trustedComputerUntil
    delete current.trustedComputerId
    assert.equal(await tab.verifySession(), true)
    assert.equal(tab.ui.get('computer-status').textContent, '')
    tab.clearConnection('expired')
    tab.assertCleared()
    assert.deepEqual(tab.requests, ['/api/session', '/api/session'])
    assert.equal(tab.reloads, 0)
})

test('only an enabled anonymous remote App with native support offers the browser action', () => {
    for (const [userAgent, session, hash] of [
        ['HouseholdAndroid/1', appGuest], ['Browser', appGuest], [newApp, guest],
        [newApp, local], [newApp, appGuest, '#pair=token'], [newApp, { ...appGuest, authenticated: true }],
    ]) {
        const ui = fixture({ userAgent, hash })
        ui.render(session)
        assert.ok(ui.get('browser').hidden)
    }
    const ui = fixture({ hash: '#devices', userAgent: newApp })
    ui.render(appGuest)
    assert.equal(ui.replaced, '/')
    assert.equal(ui.get('browser').hidden, false)
    assert.equal(ui.get('authenticate').hidden, false)
})

test('only a pending trusted native message may redeem a single code in the original App', async () => {
    const ui = fixture({ userAgent: newApp, handler: () => ({ ok: true }) })
    const payload = { type: 'household-browser-login', state, code, verifier: pkce }
    const event = { isTrusted: true, source: null, data: JSON.stringify(payload) }
    ui.render(appGuest)
    await ui.events.message(event)
    ui.launch()
    for (const changes of [{ isTrusted: false }, { source: {} }, { data: 'bad' }, { data: 'x'.repeat(513) },
        { data: JSON.stringify({ ...payload, state: 'bad' }) }, { data: JSON.stringify({ ...payload, type: 'other' }) }]) {
        await ui.events.message({ ...event, ...changes })
    }
    assert.deepEqual(ui.calls, [])
    await Promise.all([ui.events.message(event), ui.events.message(event)])
    assert.deepEqual(ui.calls, [{ path: '/api/remote/login/verify', data: { flow: 'redeem', state, code, verifier: pkce } }])
    assert.ok(ui.reloaded)
})

test('an unreadable key in the new App points to its enabled browser action without automatic redirection', async () => {
    const ui = fixture({ userAgent: newApp, handler: () => ({ options: {}, challengeId: 'id' }) })
    ui.page.navigator.credentials.get = async () => { throw new DOMException('', 'NotReadableError') }
    ui.render(appGuest)
    ui.get('authenticate').click()
    await setImmediate()
    assert.match(ui.get('error').textContent, /用系统浏览器验证/)
    assert.equal(ui.get('browser').hidden, false)
    assert.equal(ui.assigned, undefined)
    assert.equal(ui.calls.length, 1)
})

test('browser approval signs only a fresh, separate challenge and never sends browser cookies', async () => {
    const ui = fixture({ approval: true })
    const { page, byId, events } = ui
    const requests = []
    const jsonRequest = async (path, options) => {
        requests.push({ path, data: JSON.parse(options.body), cookies: options.credentials })
        return path.endsWith('options') ? { flow: 'browser', challengeId: 'id', options: { rpId: page.location.hostname } } : { state, code }
    }
    showBrowserApproval({ byId, page, fragment: '#app-login=' + state + '.' + pkce, jsonRequest })
    assert.equal(ui.get('phone-code').textContent, pkce.slice(0, 6))
    assert.equal(requests.length, 0)
    ui.get('authenticate').click()
    ui.get('authenticate').click()
    await setImmediate()
    assert.deepEqual(requests, [
        { path: '/api/remote/login/options', data: { flow: 'browser', state, challenge: pkce }, cookies: 'omit' },
        { path: '/api/remote/login/verify', data: { flow: 'browser', challengeId: 'id', credential: keys }, cookies: 'omit' },
    ])
    assert.equal(ui.get('return').href, 'intent://login/' + state + '/' + code + '#Intent;scheme=cn.household.hub;package=cn.household.hub;end')
    assert.equal(ui.get('alternate').href, 'cn.household.hub://login/' + state + '/' + code)
    assert.equal(ui.reloaded, undefined)
    events.pagehide()
    assert.ok(ui.get('return').hidden && ui.get('alternate').hidden)
    assert.equal(ui.get('return').href, undefined)
    assert.equal(ui.get('alternate').href, undefined)
})

test('invalid App links and ordinary login responses cannot request browser approval', async () => {
    const { page, byId, get } = fixture({ approval: true })
    let calls = 0
    const jsonRequest = async () => { calls++; return { options: { rpId: page.location.hostname } } }
    for (const fragment of ['#app-login=broken', '#app-login=' + state + '.' + pkce + '.extra']) {
        showBrowserApproval({ byId, page, fragment, jsonRequest })
        assert.ok(get('authenticate').hidden)
    }
    showBrowserApproval({ byId, page, fragment: '#app-login=' + state + '.' + pkce, jsonRequest })
    get('authenticate').click()
    await setImmediate()
    assert.equal(calls, 1)
    assert.ok(get('return').hidden)
    assert.match(get('error').textContent, /无法确认登录来源/)
})

test('phone removes the pairing token from history, registers once, then signs in only after a second gesture', async () => {
    const replies = [
        { options: {}, challengeId: 'enroll' }, { code: '005721' },
        { options: {}, challengeId: 'signin' }, { ok: true },
    ]
    const ui = fixture({ hash: '#pair=one-time', handler: () => replies.shift() })
    ui.render(guest)
    assert.equal(ui.replaced, '/')
    assert.equal(ui.get('entry').hidden, false)
    assert.equal(ui.byId('dashboard').hidden, true)
    assert.equal(ui.get('open').hidden, true)
    assert.deepEqual(ui.calls, [])
    ui.get('authenticate').click()
    ui.get('authenticate').click()
    await setImmediate()
    assert.equal(ui.get('phone-code').textContent, '005721')
    assert.equal(ui.reloaded, undefined)
    ui.render(guest)
    assert.equal(ui.get('phone-code').textContent, '005721')
    ui.get('authenticate').click()
    await setImmediate()
    assert.ok(ui.reloaded)
    assert.deepEqual(ui.calls, [
        { path: '/api/remote/register/options', data: { token: 'one-time' } },
        { path: '/api/remote/register/verify', data: { challengeId: 'enroll', credential: keys } },
        { path: '/api/remote/login/options', data: {} },
        { path: '/api/remote/login/verify', data: { challengeId: 'signin', credential: keys } },
    ])
})

test('passkey provider errors keep the existing binding and retry with a fresh challenge', async () => {
    for (const [agent, name, expected] of [
        ['HouseholdAndroid/1', 'NotReadableError', /Android 未能读取通行密钥.*无需解绑/],
        ['HouseholdAndroid/1', 'UnknownError', /Android 未能读取通行密钥/],
        ['Mobile', 'NotReadableError', /浏览器未能读取通行密钥/],
        ['HouseholdAndroid/1', 'NotAllowedError', /验证已取消或超时/],
    ]) {
        const replies = [{ options: {}, challengeId: 'first' }, { options: {}, challengeId: 'retry' }, { ok: true }]
        const ui = fixture({ handler: () => replies.shift() })
        ui.page.navigator.userAgent = agent
        const get = ui.page.navigator.credentials.get
        ui.page.navigator.credentials.get = async () => { throw new DOMException('provider internals', name) }
        ui.render(guest)
        ui.get('authenticate').click()
        await setImmediate()
        assert.match(ui.get('error').textContent, expected)
        assert.doesNotMatch(ui.get('error').textContent, /provider internals/)
        assert.equal(ui.get('authenticate').disabled, false)
        assert.equal(ui.get('authenticate').hidden, false)
        assert.deepEqual(ui.calls, [{ path: '/api/remote/login/options', data: {} }])
        ui.page.navigator.credentials.get = get
        ui.get('authenticate').click()
        await setImmediate()
        assert.ok(ui.reloaded)
        assert.deepEqual(ui.calls.slice(1), [
            { path: '/api/remote/login/options', data: {} },
            { path: '/api/remote/login/verify', data: { challengeId: 'retry', credential: keys } },
        ])
    }
})

test('WebView login errors show only the engine major and local authenticator capability', async () => {
    for (const [probe, status] of [
        [async () => true, '可用'], [async () => false, '不可用'],
        [async () => { throw new Error('private') }, '状态未知'],
        [() => { throw new Error('private') }, '状态未知'],
    ]) {
        const ui = fixture({ handler: () => ({ options: {}, challengeId: 'private' }) })
        ui.page.navigator.userAgent = 'private Chrome/131.0.1234.56 Mobile HouseholdAndroid/1 HouseholdTaskPush/1'
        ui.page.navigator.credentials.get = async () => { throw new DOMException('private', 'NotReadableError') }
        ui.page.PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable = function () {
            assert.equal(this, ui.page.PublicKeyCredential)
            return probe()
        }
        ui.render(guest)
        ui.get('authenticate').click()
        await setImmediate()
        const message = ui.get('error').textContent
        assert.ok(message.includes('WebView 131 · 本机验证器' + status))
        assert.doesNotMatch(message, /private|1234|Household/)
        assert.deepEqual(ui.calls, [{ path: '/api/remote/login/options', data: {} }])
        assert.equal(ui.get('authenticate').disabled, false)
    }
})

test('a pending WebView capability check times out and cannot overwrite a successful retry', async () => {
    const ui = fixture({ handler: path => path.endsWith('/options') ? { options: {}, challengeId: 'id' } : { ok: true } })
    ui.page.navigator.userAgent = 'HouseholdAndroid/1'
    const get = ui.page.navigator.credentials.get
    const pending = Promise.withResolvers()
    let checks = 0
    ui.page.PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable = () => { checks++; return pending.promise }
    ui.page.navigator.credentials.get = async () => { throw new DOMException('', 'UnknownError') }
    ui.render(guest)
    ui.get('authenticate').click()
    await setImmediate()
    ui.timer()
    await setImmediate()
    assert.match(ui.get('error').textContent, /WebView · 本机验证器状态未知/)
    ui.page.navigator.credentials.get = get
    ui.get('authenticate').click()
    await setImmediate()
    pending.resolve(false)
    await setImmediate()
    assert.equal(checks, 1)
    assert.ok(ui.reloaded)
    assert.ok(ui.get('error').hidden)
})

test('browsers, cancelled sign-ins and pairing errors do not probe the authenticator', async () => {
    for (const [agent, token, name] of [
        ['Browser', '', 'NotReadableError'], ['HouseholdAndroid/1', '', 'NotAllowedError'],
        ['HouseholdAndroid/1', 'enroll', 'UnknownError'],
    ]) {
        const { page } = fixture()
        let checks = 0
        page.navigator.userAgent = agent
        page.PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable = () => { checks++; return true }
        page.navigator.credentials.get = page.navigator.credentials.create = async () => { throw new DOMException('', name) }
        await assert.rejects(passkeyRequest(page, () => ({ options: {}, challengeId: 'id' }), token))
        assert.equal(checks, 0)
    }
})

test('a new pairing cannot silently replace the signed-in member or reuse a cancelled registration prompt', async () => {
    const ui = fixture({
        hash: '#pair=one-time', signedIn: true,
        handler: () => ({ options: {}, challengeId: 'enroll' }),
    })
    ui.page.navigator.credentials.create = async () => { throw new DOMException('cancel', 'NotAllowedError') }
    ui.render({ ...local, remote: true })
    assert.ok(ui.get('open').hidden)
    ui.get('authenticate').click()
    await setImmediate()
    assert.equal(ui.calls.length, 0)
    ui.get('authenticate').click()
    await setImmediate()
    assert.equal(ui.calls.length, 1)
    assert.ok(ui.get('authenticate').hidden)
    assert.match(ui.get('error').textContent, /重新授权/)
    ui.get('back').click()
    assert.equal(ui.get('authenticate').hidden, false)
    assert.equal(ui.get('authenticate').textContent, '使用通行密钥登录')
})

test('unsupported and insecure contexts fail before requesting a challenge', async () => {
    const ui = fixture()
    const post = () => assert.fail('must not request options')
    await assert.rejects(passkeyRequest({ ...ui.page, isSecureContext: false }, post), /HTTPS/)
    await assert.rejects(passkeyRequest({ ...ui.page, PublicKeyCredential: null }, post), /HTTPS/)
    ui.page.navigator.userAgent = 'Mobile HouseholdAndroid/1'
    await assert.rejects(passkeyRequest({ ...ui.page, PublicKeyCredential: null }, post), /Android System WebView/)
})

test('older browsers convert base64url challenge, user, exclusions, transports and signed response correctly', async () => {
    const binary = Uint8Array.from([251, 255]).buffer
    const encoded = '-_8'
    const page = { isSecureContext: true, PublicKeyCredential: {}, navigator: { credentials: {} } }
    for (const action of ['create', 'get']) {
        const register = action === 'create'
        const list = register ? 'excludeCredentials' : 'allowCredentials'
        page.navigator.credentials[action] = async ({ publicKey }) => {
            assert.deepEqual(publicKey.challenge, new Uint8Array(binary))
            assert.deepEqual(publicKey[list][0].id, new Uint8Array(binary))
            if (register) assert.deepEqual(publicKey.user.id, new Uint8Array(binary))
            const response = register
                ? { attestationObject: binary, getTransports: () => ['internal'] }
                : { signature: binary, authenticatorData: binary, userHandle: binary }
            return {
                type: 'public-key', id: encoded, rawId: binary, getClientExtensionResults: () => ({}),
                response: { clientDataJSON: binary, ...response },
            }
        }
        const outcome = await passkeyRequest(page, async (path, body) => {
            if (path.endsWith('/options')) return {
                options: { challenge: encoded, user: { id: encoded }, [list]: [{ id: encoded }] },
                challengeId: 'one',
            }
            return body.credential
        }, register ? 'token' : null)
        assert.equal(outcome.rawId, encoded)
        assert.deepEqual(outcome.response, register
            ? { clientDataJSON: encoded, attestationObject: encoded, transports: ['internal'] }
            : { clientDataJSON: encoded, signature: encoded, authenticatorData: encoded, userHandle: encoded })
    }
})

test('only local setup follows HA, displays a matching trusted link, polls, confirms, then unlinks with the current stamp', async () => {
    const pending = { pairingId: 'token', link: origin + '/#pair=token', expiresAt: Date.now() + 300_000 }
    const info = { memberName: '成员', origin, bindings: [] }
    const ui = fixture({ signedIn: true, handler(path) {
        if (path === '/api/remote/bindings') return info
        if (path.endsWith('/start')) return { url: 'https://ha.example.net/auth/authorize' }
        if (path.endsWith('/confirm')) {
            info.pending = null
            info.bindings = [{ id: 'key-id', createdAt: Date.now(), label: '家庭管家 · 示例' }]
        }
        if (path.endsWith('/unlink')) info.bindings = []
        return { ok: true }
    } })
    ui.render({ authenticated: true })
    ui.open()
    assert.equal(ui.calls.length, 0)
    ui.render(local)
    ui.open()
    await setImmediate()
    ui.get('start').click()
    await setImmediate()
    assert.equal(ui.assigned, 'https://ha.example.net/auth/authorize')
    info.pending = pending
    ui.get('refresh').click()
    await setImmediate()
    assert.equal(ui.get('link').value, pending.link)
    assert.equal(ui.get('check').hidden, true)
    assert.match(ui.get('account').textContent, /成员/)
    info.pending = { ...pending, code: '001234' }
    await ui.timer()
    assert.equal(ui.get('link').value, '')
    assert.equal(ui.get('visit').href, undefined)
    assert.equal(ui.get('local-code').textContent, '001234')
    assert.equal(ui.get('check').hidden, false)
    ui.get('confirm').click()
    await setImmediate()
    assert.equal(ui.timer, null)
    const [label, button] = ui.get('bindings').children[0].children
    assert.match(label, /家庭管家 · 示例/)
    button.click()
    await setImmediate()
    assert.deepEqual(ui.get('bindings').children, [])
    assert.deepEqual(ui.calls.filter(call => call.data), [
        { path: '/api/remote/start', data: { sessionStamp: stamp } },
        { path: '/api/remote/confirm', data: { sessionStamp: stamp, pairingId: 'token', code: '001234' } },
        { path: '/api/remote/unlink', data: { sessionStamp: stamp, id: 'key-id' } },
    ])
})

test('wrong-origin pairing, expired local session and stale polling cannot reveal or repopulate a pairing link', async () => {
    const pending = { pairingId: 'token', link: 'https://wrong.example.net/#pair=token', expiresAt: Date.now() + 1_000 }
    const info = { origin, bindings: [], pending }
    const delayed = Promise.withResolvers()
    const replies = [info, Promise.resolve(info), delayed.promise]
    const ui = fixture({ signedIn: true, handler() {
        if (!replies.length) throw Object.assign(new Error('expired'), { status: 401 })
        return replies.shift()
    } })
    ui.render(local)
    ui.open()
    await setImmediate()
    assert.match(ui.get('setup-error').textContent, /网址无效/)
    assert.equal(ui.get('visit').href, undefined)
    pending.link = origin + '/#pair=token'
    ui.get('refresh').click()
    await setImmediate()
    assert.equal(ui.get('link').value, pending.link)
    const loading = ui.timer()
    ui.get('dialog').close()
    delayed.resolve(info)
    await loading
    assert.equal(ui.get('link').value, '')
    assert.equal(ui.timer, null)
    ui.open()
    await setImmediate()
    assert.equal(ui.expired, true)
})
