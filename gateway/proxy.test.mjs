import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { connect } from 'node:http2'
import { request } from 'node:https'
import { createRequire } from 'node:module'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { probe } from './gateway.mjs'
import { prepareTestProxy } from './test-proxy.mjs'

const binary = process.env.HOUSEHOLD_TEST_CADDY
const loopback = '127.0.0.1'
const host = 'hub.example.com'

for (const authority of [host, host + ':8443']) {
    test('real Caddy TLS, authority, streaming, abort and WebSocket on ' + authority, {
        skip: !binary && 'Set HOUSEHOLD_TEST_CADDY to a local Caddy executable',
        timeout: 25_000,
    }, t => checkProxy(t, authority))
}

async function checkProxy(t, authority) {
    const origin = 'https://' + authority
    const otherAuthority = authority === host ? host + ':8443' : host
    const otherOrigin = 'https://' + otherAuthority
    const { WebSocket, WebSocketServer } = createRequire(new URL('../web/package.json', import.meta.url))('ws')
    const { listenDashboard, remoteSite } = await import('../web/network/sites.mjs')
    const cleanup = []
    t.after(async () => {
        for (const release of cleanup.reverse()) await release()
    })
    const dashboard = { HOUSEHOLD_REMOTE_ORIGIN: origin, HOUSEHOLD_REMOTE_SECRET: randomBytes(32).toString('hex') }
    const startProxy = prepareTestProxy(t, binary, dashboard)
    const calls = new WebSocketServer({ noServer: true })
    const seen = []
    const aborted = []
    const previews = ['/api/direct/tplink/1/live.mjpeg', '/api/direct/tplink/2/live.mjpeg', '/api/direct/kudouding/live.mjpeg']
    const previewHeaders = { Cookie: '__Host-remote-test=fake', 'X-Dashboard-Session': 'test-session', 'Sec-Fetch-Site': 'same-origin' }
    let forwarded = 0
    let session = { authenticated: false, remote: true }
    const upstream = listenDashboard(remoteSite(dashboard, { sites: new Map() }), (req, res, site) => {
        forwarded++
        if (!site?.remote) return res.writeHead(421).end()
        seen.push({ headers: req.headers, path: req.url })
        if (req.url === '/api/session') return res.end(JSON.stringify(session))
        if (previews.includes(req.url) && req.headers.cookie !== previewHeaders.Cookie) return res.writeHead(401).end()
        const streamType = new Map([
            ['/api/events', 'text/event-stream'], ['/api/chat', 'application/x-ndjson'],
            ['/api/robot-video/vacuum.demo', 'multipart/x-mixed-replace; boundary=frame'],
            ...previews.map(path => [path, 'multipart/x-mixed-replace; boundary=frame']),
        ]).get(req.url)
        if (!streamType) return res.end('remote')
        res.on('close', () => aborted.push(req.url))
        res.writeHead(200, { 'Content-Type': streamType })
        res.write('first\n')
        // Do not finish. A buffering proxy would deadlock until the test timeout.
    }, (req, socket, head, site) => {
        forwarded++
        if (!site?.remote) return socket.destroy()
        seen.push({ headers: req.headers, path: req.url })
        calls.handleUpgrade(req, socket, head, client => client.on('message', message => client.send(message)))
    })
    upstream.listen(0, loopback)
    await once(upstream, 'listening')
    cleanup.push(() => {
        for (const client of calls.clients) client.terminate()
        calls.close()
        upstream.closeAllConnections()
        upstream.close()
    })
    const { port, ca } = await startProxy(upstream.address().port)
    assert.equal(seen.at(-1).headers.host, authority)
    assert.equal(await probe(otherAuthority, { port, ca }), false, 'Reject a healthy service on another public port')
    assert.equal(await probe(authority, { port }), false, 'Never trust an untrusted certificate')
    session = { authenticated: false }
    assert.equal(await probe(authority, { port, ca }), false, 'Reject a local-only listener')
    session = { authenticated: false, remote: true }

    function send(path, method = 'GET', headers = {}, streaming = false) {
        return new Promise((resolve, reject) => {
            const req = request({
                method, path, hostname: loopback, servername: host, port, ca, agent: false,
                headers: { Host: authority, ...headers }, signal: AbortSignal.timeout(2500),
            }, res => {
                if (!streaming) {
                    res.resume()
                    return resolve(res.statusCode)
                }
                res.once('data', first => {
                    resolve(first.toString())
                    res.destroy()
                })
            })
            req.once('error', reject)
            req.end()
        })
    }
    // HTTP/2 browsers send :authority; TLS server names never include a port.
    const h2 = connect('https://' + loopback + ':' + port, { servername: host, ca })
    cleanup.push(() => h2.destroy())
    await once(h2, 'connect')
    assert.equal(h2.socket.servername, host)
    async function sessionOverH2(requestAuthority) {
        const stream = h2.request({ ':path': '/api/session', ':authority': requestAuthority })
        stream.resume()
        const [headers] = await once(stream, 'response')
        return headers[':status']
    }
    assert.equal(await sessionOverH2(authority), 200)
    assert.equal(seen.at(-1).headers.host, authority)
    const beforeDenied = forwarded
    assert.equal(await sessionOverH2(otherAuthority), 421)
    for (const path of ['/auth/login', '/api/health', '/household-lan.cer', '/api/plugins', '/api/remote/bind',
        '/api/voice/realtime', '/api/cameras/camera.demo/stream/invalid', '/api/devices/control']) {
        assert.equal(await send(path), 404, path)
    }
    assert.equal(await send('/api/chat', 'POST', { Origin: 'https://other.example.com' }), 404)
    for (const path of ['/api/remote/login/options', '/api/voice/access', '/api/robot-video/vacuum.demo']) {
        assert.equal(await send(path, 'POST', { Origin: otherOrigin }), 404, path)
    }
    assert.equal(await send('/api/remote/login/verify', 'POST'), 404)
    assert.equal(await send('/api/remote/revoke', 'POST', { Origin: origin }), 404)
    for (const path of ['/api/phone/options', '/api/phone/verify']) {
        assert.equal(await send(path), 404)
        assert.equal(await send(path, 'POST'), 404)
        assert.equal(await send(path, 'POST', { Origin: otherOrigin }), 404)
        assert.equal(await send(path + '?key=test', 'POST', { Origin: origin }), 404)
    }
    assert.equal(await send('/api/phone/revoke', 'POST', { Origin: origin }), 404)
    for (const path of previews) {
        assert.equal(await send(path), 404)
        for (const method of ['POST', 'HEAD', 'PUT']) {
            assert.equal(await send(path, method, { ...previewHeaders, Origin: origin }), 404)
        }
        for (const suffix of ['?channel=2', '?', '/']) {
            assert.equal(await send(path + suffix, 'GET', previewHeaders), 404, path + suffix)
        }
    }
    for (const path of ['/api/direct/tplink/3/live.mjpeg',
        '/api/direct/tplink/%31/live.mjpeg', '/api/direct/tplink/ptz', '/api/direct/tplink/activity',
        '/api/direct/kudouding/ptz', '/api/direct/kudouding/original.mp4', '/api/direct/kudouding/%6cive.mjpeg',
        '/api/direct/kudouding//live.mjpeg', '/api/direct/kudouding/1/../live.mjpeg', '/api/direct/haimababi/live.mjpeg']) {
        assert.equal(await send(path, 'GET', previewHeaders), 404, path)
    }
    for (const path of ['/api/direct/tplink/ptz', '/api/direct/kudouding/ptz']) {
        assert.equal(await send(path, 'POST', { ...previewHeaders, Origin: origin }), 404)
    }
    assert.equal(await send('/api/session', 'GET', { Host: 'other.example.com' }), 421)
    assert.equal(await send('/api/session', 'GET', { Host: otherAuthority }), 421)
    assert.equal(await send('/api/session', 'GET', { Host: host + ':19443' }), 421)
    function voiceSocket(requestHost, requestOrigin) {
        const socket = new WebSocket('wss://127.0.0.1:' + port + '/api/voice/realtime?personal=1', 'household-memory.example', {
            servername: host, ca, origin: requestOrigin, headers: { Host: requestHost, Cookie: '__Host-remote-test=fake' },
        })
        cleanup.push(() => socket.terminate())
        return socket
    }
    await assert.rejects(once(voiceSocket(authority, otherOrigin), 'open'), /Unexpected server response: 404/)
    await assert.rejects(once(voiceSocket(otherAuthority, origin), 'open'), /Unexpected server response: 421/)
    assert.equal(forwarded, beforeDenied, 'Caddy must deny these requests before contacting Node')

    const hls = '/api/cameras/camera.demo/stream/segment/9.1.m4s?part=3&token=demo%2Btest'
    assert.equal(await send(hls, 'GET', {
        'X-Household-Gateway': 'forged', 'X-Forwarded-Proto': 'http', 'X-Forwarded-For': '192.0.2.1',
        'X-Forwarded-Host': 'other.example.com', 'X-Real-IP': '192.0.2.1', Forwarded: 'for=192.0.2.1',
    }), 200)
    const last = seen.at(-1)
    assert.equal(last.path, hls)
    assert.equal(last.headers.host, authority)
    assert.equal(last.headers['x-forwarded-proto'], 'https')
    for (const key of ['x-forwarded-for', 'x-forwarded-host', 'x-real-ip', 'forwarded']) {
        assert.equal(last.headers[key], undefined)
    }
    assert.equal(await send('/phone.js'), 200)
    for (const path of ['/api/actions/decision', '/api/voice/access', '/api/voice/memory-access', '/api/remote/login/verify',
        '/api/remote/register/options', '/api/phone/options', '/api/phone/verify']) {
        assert.equal(await send(path, 'POST', { Origin: origin }), 200)
    }
    for (const path of previews) {
        assert.equal(await send(path, 'GET', { 'X-Dashboard-Session': 'probe' }), 401)
    }
    for (const path of ['/api/events', '/api/chat', '/api/robot-video/vacuum.demo', ...previews]) {
        const method = path === '/api/events' || previews.includes(path) ? 'GET' : 'POST'
        const headers = previews.includes(path) ? previewHeaders : { Origin: origin }
        assert.equal(await send(path, method, headers, true), 'first\n')
        if (previews.includes(path)) {
            assert.equal(seen.at(-1).path, path)
            for (const [key, value] of Object.entries(headers)) assert.equal(seen.at(-1).headers[key.toLowerCase()], value)
        }
        for (let i = 0; i < 20 && !aborted.includes(path); i++) await sleep(25)
        assert.ok(aborted.includes(path), 'Upstream must stop after disconnect ' + path)
    }
    const ws = voiceSocket(authority, origin)
    await once(ws, 'open')
    assert.equal(ws.protocol, 'household-memory.example')
    assert.equal(seen.at(-1).headers.host, authority)
    assert.equal(seen.at(-1).headers.origin, origin)
    assert.equal(seen.at(-1).headers.cookie, '__Host-remote-test=fake')
    assert.equal(seen.at(-1).path, '/api/voice/realtime?personal=1')
    const echo = once(ws, 'message')
    ws.send('voice')
    assert.equal((await echo)[0].toString(), 'voice')
    ws.close()
    await once(ws, 'close')
}
