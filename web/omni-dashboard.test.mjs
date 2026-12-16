import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs, { mkdtempSync, rmSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import { syncBuiltinESMExports } from 'node:module'
import os from 'node:os'
import { join } from 'node:path'
import { Duplex, Readable } from 'node:stream'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import sharp from 'sharp'
import { modelDir } from './voice-model.mjs'

const local = new URL('http://127.0.0.1:18765')
const lan = new URL('http://192.168.50.42:18765')
const secure = new URL('https://dashboard.example.ts.net')
const path = '/api/voice/realtime'
const preview = '/api/voice/preview'
const sample = Buffer.concat([Buffer.from('ID3'), Buffer.alloc(256, 1)])

async function dashboard(t, defaultVoice) {
    const plugins = mkdtempSync(join(os.tmpdir(), 'household-omni-'))
    t.after(() => rmSync(plugins, { recursive: true, force: true }))
    t.mock.property(process, 'env', {
        HOUSEHOLD_STATE_DB: ':memory:', HOUSEHOLD_PAGE_PORT: local.port,
        HOUSEHOLD_PLUGINS_DIR: plugins, HOUSEHOLD_SKILLS_DIR: join(plugins, 'skills'),
        HOUSEHOLD_LAN_IPV4: lan.hostname, HOUSEHOLD_PAGE_HTTPS_ORIGIN: secure.origin,
        HOUSEHOLD_HA_HTTPS_ORIGIN: secure.origin + ':8443',
        HOUSEHOLD_AGENT_API_KEY: 'mock-agent-secret',
        DASHSCOPE_API_KEY: 'mock-voice-secret', DASHSCOPE_WORKSPACE_ID: 'mock-workspace',
        ...(defaultVoice ? { HOUSEHOLD_OMNI_VOICE: defaultVoice } : {}),
    })
    const samples = []
    const fetch = t.mock.method(globalThis, 'fetch', async (url, options) => {
        if (String(url).startsWith('https://')) {
            samples.push({ url: String(url), options })
            return new Response(sample, { headers: { 'Content-Type': 'audio/mpeg', 'Content-Length': String(sample.length) } })
        }
        if (url === 'http://127.0.0.1:8123/auth/revoke') return new Response()
        assert.equal(url, 'http://127.0.0.1:8123/auth/token')
        return Response.json({ access_token: 'mock-access', refresh_token: 'mock-refresh', expires_in: 3600 })
    })
    const exists = fs.existsSync
    const lookup = t.mock.method(fs, 'existsSync', file => !String(file).startsWith(modelDir) && exists(file))
    t.after(() => {
        lookup.mock.restore()
        syncBuiltinESMExports()
    })
    const interfaces = t.mock.method(os, 'networkInterfaces', () => ({
        Ethernet: [{ family: 'IPv4', address: lan.hostname, cidr: lan.hostname + '/24' }],
    }))
    const servers = new Map()
    // Keep every upstream ws handshake pending and never open a socket.
    const abort = t.mock.fn()
    const upstream = t.mock.method(https, 'request', () => Object.assign(new EventEmitter(), {
        end() {}, setHeader() {}, abort,
    }))
    t.mock.method(http, 'request', () => assert.fail('Unexpected non-TLS request'))
    t.mock.method(http.Server.prototype, 'listen', function (port, host) {
        servers.set(host + ':' + port, this)
        return this
    })
    const signals = ['SIGINT', 'SIGTERM'].map(name => [name, process.listeners(name)])
    syncBuiltinESMExports()
    try {
        // Server configuration is captured at module initialization.
        await import('./server.mjs?defaultVoice=' + encodeURIComponent(defaultVoice ?? ''))
    } finally {
        interfaces.mock.restore()
        syncBuiltinESMExports()
        for (const [name, before] of signals) {
            for (const fn of process.listeners(name)) if (!before.includes(fn)) process.off(name, fn)
        }
    }
    return site => {
        const server = servers.get(site === lan ? lan.host : local.host)
        const headers = { host: site.host, origin: site.origin }
        if (site === secure) headers['x-forwarded-proto'] = 'https'
        const remoteAddress = site === lan ? '192.168.50.12' : local.hostname

        function send(url, cookie, method = 'GET', extraHeaders = {}, body) {
            return new Promise(resolve => {
                const request = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : [])
                Object.assign(request, { url, method, socket: { remoteAddress }, headers: { ...headers, cookie, ...extraHeaders } })
                if (body) request.headers['content-type'] = 'application/json'
                const response = new http.ServerResponse(request)
                response.end = data => resolve({ status: response.statusCode, headers: response.getHeaders(), data })
                server.emit('request', request, response)
            })
        }

        async function login() {
            const attempt = await send('/auth/login')
            const state = new URL(attempt.headers.location).searchParams.get('state')
            const callback = await send('/auth/callback?state=' + state + '&code=test', attempt.headers['set-cookie'][0].split(';')[0])
            return callback.headers['set-cookie'].find(value => value.startsWith('household_session=')).split(';')[0]
        }

        function upgrade(cookie, origin = site.origin, url = path, protocol) {
            const writes = []
            const socket = new Duplex({
                read() {},
                write(chunk, encoding, done) {
                    writes.push(chunk)
                    done()
                },
            })
            t.after(() => socket.destroy())
            socket.remoteAddress = remoteAddress
            const request = new http.IncomingMessage(socket)
            request.method = 'GET'
            request.url = url
            request.headers = {
                ...headers, cookie, origin, connection: 'Upgrade', upgrade: 'websocket',
                'sec-websocket-version': '13', 'sec-websocket-key': Buffer.alloc(16).toString('base64'),
            }
            if (protocol) request.headers['sec-websocket-protocol'] = protocol
            const handled = server.emit('upgrade', request, socket, Buffer.alloc(0))
            return { handled, socket, writes, status: Number(writes[0]?.toString().split(' ')[1]) }
        }
        return { login, send, upgrade, samples, upstream, abort, fetch }
    }
}

test('snapshot consent requires a current login, exact origin, secure transport and explicit camera', async t => {
    const forSite = await dashboard(t, 'vision-auth')
    const wifi = forSite(lan)
    const wifiCookie = await wifi.login()
    const wifiSession = JSON.parse((await wifi.send('/api/session', wifiCookie)).data)
    assert.equal(wifiSession.visionConfigured, false)
    const message = '请看看摄像头'
    assert.equal((await wifi.send('/api/chat', wifiCookie, 'POST', {}, {
        message, sessionStamp: wifiSession.sessionStamp,
    })).status, 403)
    assert.equal((await wifi.send('/api/vision', wifiCookie, 'POST')).status, 403)
    const { login, send, upstream, fetch } = forSite(secure)
    const cookie = await login()
    const { sessionStamp, visionConfigured } = JSON.parse((await send('/api/session', cookie)).data)
    assert.equal(visionConfigured, true)
    assert.equal((await send('/vision.js')).status, 200)
    const input = { message: '窗边有猫吗？', entityId: 'camera.onvif', sessionStamp }
    const request = (data, headers) => send('/api/vision', cookie, 'POST', headers, data)
    const count = fetch.mock.callCount()
    const chat = (headers, stamp = sessionStamp) => send('/api/chat', cookie, 'POST', headers, { message, sessionStamp: stamp })
    assert.equal((await chat({ 'sec-fetch-site': 'cross-site' })).status, 403)
    assert.equal((await chat({ origin: local.origin })).status, 403)
    assert.equal((await chat({}, 'stale')).status, 401)
    assert.equal((await chat({}, null)).status, 401)
    assert.equal((await send('/api/vision', undefined, 'POST', {}, input)).status, 401)
    assert.equal((await request(input, { origin: local.origin })).status, 403)
    assert.equal((await request(input, { 'sec-fetch-site': 'cross-site' })).status, 403)
    assert.equal((await request({ ...input, sessionStamp: 'stale' })).status, 401)
    for (const patch of [{ entityId: '../x' }, { image: 'upload' }, { entityId: 'vacuum.test' },
        { message: '' }, { message: 'x'.repeat(1001) }, { entityId: 'camera.onvif?url=x' }]) {
        assert.equal((await request({ ...input, ...patch })).status, 400)
    }
    assert.equal(fetch.mock.callCount(), count)
    assert.equal(upstream.mock.callCount(), 0)
})

test('the dashboard rechecks the HA registry, releases its single frame and aborts a pending model request on logout',
    { timeout: 8000 }, async t => {
        const camera = { entity_id: 'camera.onvif', device_id: 'device', platform: 'onvif' }
        const registry = {
            get_states: [{ entity_id: camera.entity_id, state: 'idle' }],
            'config/device_registry/list': [{ id: 'device' }],
            'config/entity_registry/list': [camera],
            'config/area_registry/list': [],
            get_config: { components: [] },
        }
        class RegistrySocket extends EventTarget {
            constructor() {
                super()
                this.queue({ type: 'auth_required' })
            }
            queue(value) {
                queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(value) })))
            }
            send(data) {
                const { id, type, access_token } = JSON.parse(data)
                if (type === 'auth') {
                    assert.equal(access_token, 'mock-access')
                    return this.queue({ type: 'auth_ok' })
                }
                this.queue({ id, type: 'result', success: true, result: registry[type] })
            }
            close() {}
        }
        t.mock.property(globalThis, 'WebSocket', RegistrySocket)
        const { login, send, fetch, upstream, abort } = (await dashboard(t, 'vision-frame'))(local)
        const cookie = await login()
        const { sessionStamp } = JSON.parse((await send('/api/session', cookie)).data)
        const ask = entityId => send('/api/vision', cookie, 'POST', {}, { entityId, sessionStamp, message: '测试' })
        assert.equal((await ask('camera.unrelated')).status, 404)
        assert.equal(upstream.mock.callCount(), 0)
        const jpeg = await sharp({ create: { width: 64, height: 48, channels: 3, background: 'blue' } }).jpeg().toBuffer()
        const started = Promise.withResolvers()
        upstream.mock.mockImplementation(() => {
            started.resolve()
            return Object.assign(new EventEmitter(), { end() {}, setHeader() {}, abort })
        })
        let frameSignal
        fetch.mock.mockImplementationOnce((url, options) => {
            assert.equal(url, 'http://127.0.0.1:8123/api/camera_proxy/camera.onvif')
            assert.equal(options.headers.Authorization, 'Bearer mock-access')
            frameSignal = options.signal
            return new Response(jpeg, { headers: { 'content-type': 'image/jpeg' } })
        })
        // A normal message goes straight to the authorized camera, even in
        // thinking mode. Never accept a camera ID selected by the model/client.
        const pending = send('/api/chat', cookie, 'POST', { accept: 'application/x-ndjson' }, {
            sessionStamp, message: '请帮我看看摄像头，猫在哪？', thinking: true, entityId: 'camera.unrelated',
        })
        await started.promise
        assert.ok(frameSignal.aborted)
        assert.equal((await ask(camera.entity_id)).status, 409)
        assert.equal((await send('/api/logout', cookie, 'POST')).status, 200)
        const interrupted = await pending
        assert.equal(interrupted.status, 401)
        assert.doesNotMatch(interrupted.data, /mock-access|mock-voice-secret|mock-workspace|base64/)
        assert.equal(abort.mock.callCount(), 1)
    })

function mockIdentity(t) {
    class IdentitySocket extends EventTarget {
        constructor() {
            super()
            this.queue({ type: 'auth_required' })
        }
        queue(message) {
            queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(message) })))
        }
        send(json) {
            const { id, type } = JSON.parse(json)
            if (type === 'auth') return this.queue({ type: 'auth_ok' })
            assert.equal(type, 'auth/current_user')
            this.queue({ type: 'result', id, success: true, result: { id: 'alpha', is_admin: true } })
        }
        close() {}
    }
    t.mock.method(globalThis, 'WebSocket', function () { return new IdentitySocket() })
}

async function ordinaryGrant(send, cookie) {
    const { sessionStamp } = JSON.parse((await send('/api/session', cookie)).data)
    const issued = await send('/api/voice/access', cookie, 'POST', {}, { sessionStamp })
    assert.equal(issued.status, 200)
    const { protocol } = JSON.parse(issued.data)
    assert.match(protocol, /^household-voice\.[a-zA-Z0-9_-]{43}$/)
    return protocol
}

test('Omni upgrades are origin-bound and stop on logout', { timeout: 10000 }, async t => {
    mockIdentity(t)
    const forSite = await dashboard(t)
    const wifi = forSite(lan)
    const wifiCookie = await wifi.login()
    assert.equal(JSON.parse((await wifi.send('/api/session', wifiCookie)).data).omniConfigured, false)
    const plaintext = wifi.upgrade(wifiCookie)
    assert.ok(!plaintext.handled || plaintext.status === 403 || plaintext.socket.destroyed)

    const { login, send, upgrade, samples, upstream, abort } = forSite(local)
    assert.deepEqual(JSON.parse((await send('/api/session')).data), { authenticated: false })
    assert.equal(upgrade().status, 401)
    assert.equal(upgrade(undefined, local.origin, path + '?voice=Sunny').status, 401)
    assert.equal((await send(preview + '?voice=Sunny')).status, 401)
    const cookie = await login()
    const session = await send('/api/session', cookie)
    const { omniConfigured, omniDefaultVoice, omniVoices } = JSON.parse(session.data)
    assert.equal(omniConfigured, true)
    assert.equal(omniDefaultVoice, 'Tina')
    assert.equal(omniVoices.find(voice => voice.id === 'Sunny')?.name, '四川晴儿')
    assert.ok(omniVoices.some(voice => voice.id === 'Tina'))
    assert.ok(omniVoices.some(voice => voice.id === 'Liora Mira'))
    assert.equal(new Set(omniVoices.map(voice => voice.id)).size, omniVoices.length)
    assert.doesNotMatch(session.data, /mock-voice-secret|mock-workspace|mock-agent-secret/)
    assert.equal(upgrade(cookie, secure.origin).status, 403)
    assert.equal(upgrade(cookie, secure.origin, path + '?voice=Sunny').status, 403)
    assert.equal(upgrade(cookie, local.origin + '/').status, 403)
    for (const query of [
        '?', '?key=test', '?voice', '?voice=', '?voice=%20', '?voice=Unknown',
        '?voice=Sunny&voice=Tina', '?voice=Sunny&voice=Sunny', '?voice=Sunny&key=x',
    ]) {
        assert.equal(upgrade(cookie, local.origin, path + query).status, 404, query)
        assert.equal((await send(preview + query, cookie)).status, 404, query)
    }
    assert.equal(samples.length, 0)
    const mobile = forSite(secure)
    assert.equal(mobile.upgrade(cookie).status, 401)
    assert.equal(upstream.mock.callCount(), 0)

    assert.equal(upgrade(cookie).status, 403)
    const grant = await ordinaryGrant(send, cookie)
    assert.equal(upgrade(cookie, local.origin, path + '?personal=1', grant).status, 403)
    const active = upgrade(cookie, local.origin, path, grant)
    assert.equal(active.status, 101)
    assert.equal(upgrade(cookie).status, 409)
    assert.equal(upstream.mock.callCount(), 1)
    const phoneCookie = await mobile.login()
    assert.equal(mobile.upgrade(phoneCookie, secure.origin, path, grant).status, 403)
    assert.equal(mobile.upgrade(phoneCookie, secure.origin, path + '?voice=Liora%20Mira', await ordinaryGrant(mobile.send, phoneCookie)).status, 101)
    assert.equal(upstream.mock.callCount(), 2)
    assert.equal((await send('/api/logout', cookie, 'POST')).status, 200)
    await setImmediate()
    assert.ok(active.socket.destroyed || active.writes.some(chunk => chunk[0] === 0x88))
    assert.equal(abort.mock.callCount(), 1)
    assert.equal(upgrade(cookie).status, 401)
    assert.equal(mobile.upgrade(phoneCookie).status, 409)
    assert.equal(mobile.upgrade(phoneCookie, secure.origin, path + '?voice=Liora+Mira').status, 409)
    assert.equal((await mobile.send('/api/logout', phoneCookie, 'POST')).status, 200)
    assert.equal(abort.mock.callCount(), 2)
})

test('personal voice needs a fresh session-specific grant and honors revocation across logins', { timeout: 10000 }, async t => {
    mockIdentity(t)
    const { send, upgrade, login, upstream, abort } = (await dashboard(t, 'Tina'))(local)
    const access = '/api/voice/memory-access'
    const personal = path + '?voice=Sunny&personal=1'
    const first = await login()
    const second = await login()
    const stamp = async cookie => JSON.parse((await send('/api/session', cookie)).data).sessionStamp
    const sessionStamp = await stamp(first)
    const grant = () => send(access, first, 'POST', {}, { sessionStamp })
    const authorize = async () => {
        const response = await grant()
        assert.equal(response.status, 200)
        const { protocol } = JSON.parse(response.data)
        assert.match(protocol, /^household-memory\.[a-zA-Z0-9_-]{43}$/)
        return protocol
    }
    const connect = protocol => upgrade(first, local.origin, personal, protocol)
    const allow = async voiceMemory => send('/api/memories', second, 'POST', {}, {
        action: 'settings', sessionStamp: await stamp(second), voiceMemory,
    })
    assert.equal((await send(access, undefined, 'POST')).status, 401)
    assert.equal((await send(access, second, 'POST', {}, { sessionStamp })).status, 401)
    assert.equal((await grant()).status, 403)
    assert.equal(upgrade(first, local.origin, personal).status, 403)
    for (const suffix of ['?personal=0', '?personal=1&personal=1', '?personal=1&other=1']) {
        assert.equal(upgrade(first, local.origin, path + suffix).status, 404)
    }
    assert.equal((await allow(true)).status, 200)
    assert.equal(JSON.parse((await send('/api/chat/history', first)).data).voiceMemory, true)
    const expired = await authorize()
    const otherTab = await send(access, second, 'POST', {}, { sessionStamp: await stamp(second) })
    assert.equal(otherTab.status, 200)
    assert.equal(upgrade(second, local.origin, personal, expired).status, 403)
    assert.equal(connect(JSON.parse(otherTab.data).protocol).status, 403)
    const later = Date.now() + 31000
    const clock = t.mock.method(Date, 'now', () => later)
    assert.equal(connect(expired).status, 403)
    clock.mock.restore()
    const revoked = await authorize()
    assert.equal((await allow(false)).status, 200)
    assert.equal((await allow(true)).status, 200)
    assert.equal(connect(revoked).status, 403)
    assert.equal(upstream.mock.callCount(), 0)
    const stale = await authorize()
    const fresh = await authorize()
    assert.equal(connect(stale).status, 403)
    assert.equal(connect().status, 403)
    const active = connect(fresh)
    assert.equal(active.status, 101)
    assert.ok(active.writes[0].toString().includes('Sec-WebSocket-Protocol: ' + fresh))
    assert.equal((await grant()).status, 409)
    assert.equal((await allow(false)).status, 200)
    await setImmediate()
    assert.ok(active.socket.destroyed || active.writes.some(chunk => chunk[0] === 0x88))
    assert.equal(abort.mock.callCount(), 1)
    assert.equal((await allow(true)).status, 200)
    assert.equal(connect(fresh).status, 403)
    assert.equal(upgrade(first, local.origin, path, await ordinaryGrant(send, first)).status, 101)
    assert.equal((await send('/api/logout', first, 'POST')).status, 200)
})

test('Omni previews serve the official audio and support browser range requests', async t => {
    const { login, send, samples, fetch } = (await dashboard(t, 'Sunny'))(local)
    const cookie = await login()
    assert.equal(JSON.parse((await send('/api/session', cookie)).data).omniDefaultVoice, 'Sunny')
    const url = preview + '?voice=Sunny'
    const full = await send(url, cookie)
    assert.equal(full.status, 200)
    assert.equal(full.headers['content-type'], 'audio/mpeg')
    assert.deepEqual(full.data, sample)
    assert.equal(samples[0].url, 'https://g-adoc.alcasset.com/media/maas_docs/sfm-cn/common/audios/6a4b3c2d1e0f9c82.mp3')
    assert.equal(samples[0].options.redirect, 'error')
    const headers = new Headers(samples[0].options.headers)
    assert.ok(!headers.has('authorization') && !headers.has('cookie'))
    const range = await send(url, cookie, 'GET', { range: 'bytes=0-10' })
    assert.equal(range.status, 206)
    assert.equal(range.headers['content-range'], 'bytes 0-10/' + sample.length)
    assert.deepEqual(range.data, sample.subarray(0, 11))
    const beyond = await send(url, cookie, 'GET', { range: 'bytes=' + sample.length + '-' })
    assert.equal(beyond.status, 416)
    assert.equal(beyond.headers['content-range'], 'bytes */' + sample.length)
    assert.equal(samples.length, 1)
    assert.equal((await send(url)).status, 401)

    const retryUrl = preview + '?voice=Tina'
    fetch.mock.mockImplementationOnce(async () => new Response(null, { status: 503 }))
    assert.equal((await send(retryUrl, cookie)).status, 502)
    const retry = await send(retryUrl, cookie)
    assert.equal(retry.status, 200)
    assert.deepEqual(retry.data, sample)
    assert.equal(samples.length, 2)
})

test('custom Omni voice identifiers stay on the server', async t => {
    const privateId = 'private-voice-123'
    const { login, send, upgrade } = (await dashboard(t, privateId))(local)
    const cookie = await login()
    const session = await send('/api/session', cookie)
    assert.equal(JSON.parse(session.data).omniDefaultVoice, null)
    assert.ok(!session.data.includes(privateId))
    assert.equal(upgrade(cookie, local.origin, path + '?voice=' + privateId).status, 404)
    assert.equal((await send(preview + '?voice=' + privateId, cookie)).status, 404)
})
