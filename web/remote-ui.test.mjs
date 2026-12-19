import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { setImmediate } from 'node:timers/promises'
import { createRemoteAccess, passkeyRequest } from './public/remote.js'
import { createRobotVideo } from './public/robot-video.js'

const html = readFileSync(new URL('./public/index.html', import.meta.url), 'utf8')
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

function fixture({ hash = '', handler, signedIn = false } = {}) {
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
            pathname: '/', search: '', hash,
            assign(value) { assigned = value },
            reload() { reloaded = true },
        },
        document: { createElement: () => new Element(), body: { classList: { toggle() {} } } },
        history: { replaceState(_data, _title, url) { replaced = url } },
        setTimeout(callback) { timer = callback },
        clearTimeout() { timer = null },
        isSecureContext: true,
        confirm: () => true,
        PublicKeyCredential: {
            parseCreationOptionsFromJSON: options => ({ ...options, parsed: 'create' }),
            parseRequestOptionsFromJSON: options => ({ ...options, parsed: 'get' }),
        },
        navigator: { credentials: {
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
    const ui = createRemoteAccess({
        page, byId, sessionStamp: () => signedIn ? stamp : null,
        onExpired() { expired = true },
        signOut() { signedIn = false; ui.render(guest) },
        jsonRequest(path, options) {
            const data = options ? JSON.parse(options.body) : undefined
            calls.push({ path, data })
            if (options) {
                assert.equal(options.method, 'POST')
                assert.equal(options.headers['Content-Type'], 'application/json')
                assert.equal(options.redirect, 'error')
            }
            return handler?.(path, data)
        },
    })
    return {
        ...ui, page, byId, calls, get: id => byId('remote-' + id),
        get expired() { return expired }, get timer() { return timer },
        get reloaded() { return reloaded }, get assigned() { return assigned }, get replaced() { return replaced },
    }
}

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
