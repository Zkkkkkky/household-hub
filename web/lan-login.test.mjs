import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import http from 'node:http'
import { syncBuiltinESMExports } from 'node:module'
import os from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { lanSubnet } from './lan-access.mjs'

const local = '127.0.0.1'
const lan = '192.168.50.42'
const port = 18765
const sites = [
    { bind: local, page: `http://${local}:${port}`, ha: `http://${local}:8123` },
    { bind: lan, page: `http://${lan}:${port}`, ha: `http://${lan}:8123` },
    { bind: local, page: 'https://home.example.ts.net', ha: 'https://home.example.ts.net:8443' },
]

test('LAN access requires a configured local private address and uses its actual prefix', () => {
    const network = (address, prefix) => ({
        Ethernet: [{ family: 'IPv4', internal: false, address, cidr: `${address}/${prefix}` }],
    })
    const subnet = lanSubnet(lan, network(lan, 26))
    assert.equal(subnet.check('192.168.50.61'), true)
    assert.equal(subnet.check('192.168.50.65'), false)
    assert.equal(lanSubnet(lan, network('192.168.50.43', 24)), null)
    assert.equal(lanSubnet(lan, network(lan, 8)), null)
    for (const address of ['0.0.0.0', '127.0.0.1', '100.64.1.2', '198.51.100.1', 'localhost', '::']) {
        assert.equal(lanSubnet(address, network(address, 24)), null)
    }
})

async function dashboard(t) {
    const plugins = mkdtempSync(join(os.tmpdir(), 'household-lan-test-'))
    t.after(() => rmSync(plugins, { recursive: true, force: true }))
    t.mock.property(process, 'env', {
        ...process.env,
        HOUSEHOLD_PAGE_PORT: String(port),
        HOUSEHOLD_LAN_IPV4: lan,
        HOUSEHOLD_LAN_TLS_DIR: '',
        HOUSEHOLD_PAGE_HTTPS_ORIGIN: sites[2].page,
        HOUSEHOLD_HA_HTTPS_ORIGIN: sites[2].ha,
        HOUSEHOLD_HA_DAEMON_TOKEN: '',
        HOUSEHOLD_STATE_DB: ':memory:',
        HOUSEHOLD_PLUGINS_DIR: plugins,
    })
    const interfaces = t.mock.method(os, 'networkInterfaces', () => ({
        Ethernet: [{ family: 'IPv4', internal: false, address: lan, netmask: '255.255.255.0', cidr: `${lan}/24` }],
    }))
    const servers = new Map()
    t.mock.method(http.Server.prototype, 'listen', function (value, address) {
        const options = typeof value === 'object' ? value : { port: value, host: address }
        servers.set(`${options.host}:${options.port}`, this)
        return this
    })
    const signals = ['SIGTERM', 'SIGINT'].map((name) => [name, process.listeners(name)])
    syncBuiltinESMExports()
    try {
        await import('./server.mjs')
    } finally {
        interfaces.mock.restore()
        syncBuiltinESMExports()
        for (const [name, previous] of signals) {
            for (const fn of process.listeners(name)) if (!previous.includes(fn)) process.off(name, fn)
        }
    }
    assert.deepEqual([...servers.keys()].sort(), [`${local}:${port}`, `${lan}:${port}`, `${lan}:8123`].sort())

    return ({ bind, page, remoteAddress, localPort = port }, path, headers = {}, method = 'GET') => new Promise((resolve) => {
        const request = new http.IncomingMessage({
            localAddress: bind, localPort, remoteAddress: remoteAddress ?? (bind === lan ? '192.168.50.12' : local),
        })
        request.url = path
        request.method = method
        request.headers = { host: new URL(page).host, ...headers }
        const response = new http.ServerResponse(request)
        response.end = (body) => resolve({
            status: response.statusCode, body,
            location: response.getHeader('location'),
            cookies: response.getHeader('set-cookie') ?? [],
        })
        servers.get(`${bind}:${localPort}`).emit('request', request, response)
    })
}

test('LAN, loopback and Tailscale logins use separate origins and sessions', async (t) => {
    const send = await dashboard(t)
    const forwarded = { 'x-forwarded-proto': 'https' }
    const [loopback, wifi, tail] = sites
    assert.equal((await send(tail, '/auth/login')).status, 421)
    assert.equal((await send({ ...tail, bind: lan }, '/auth/login', forwarded)).status, 421)
    assert.equal((await send({ ...loopback, bind: lan }, '/auth/login')).status, 421)
    assert.equal((await send({ ...wifi, bind: local }, '/auth/login')).status, 421)
    assert.equal((await send({ ...wifi, remoteAddress: '192.168.51.12' }, '/auth/login')).status, 421)
    assert.equal((await send(wifi, '/api/logout', { origin: tail.page }, 'POST')).status, 403)
    assert.equal((await send(wifi, '/api/devices')).status, 401)
    const robotVideo = '/api/robot-video/vacuum.test'
    assert.equal((await send(loopback, robotVideo, { origin: loopback.page }, 'POST')).status, 401)
    assert.equal((await send(loopback, robotVideo)).status, 404)
    const voice = '/api/voice/transcribe'
    assert.equal((await send(loopback, voice, { origin: loopback.page }, 'POST')).status, 401)

    await t.test('HA proxy rejects other hosts and subnets and replaces untrusted headers', async (t) => {
        const ha = { bind: lan, localPort: 8123, page: wifi.ha }
        const upstream = t.mock.method(http, 'request', () => { throw new Error('offline') })
        assert.equal((await send(ha, '/', { host: 'other.example' })).status, 421)
        assert.equal((await send({ ...ha, remoteAddress: '192.168.51.12' }, '/')).status, 421)
        assert.equal(upstream.mock.callCount(), 0)
        const result = await send(ha, '/auth/providers', {
            'x-forwarded-for': '127.0.0.1', 'x-forwarded-proto': 'https', forwarded: 'for=127.0.0.1',
            cookie: 'household_oauth=test; other=ok; household_session=test; __Host-household_session=tls; __Host-household_oauth=tls',
        })
        assert.equal(result.status, 502)
        const [{ hostname, port: targetPort, headers }] = upstream.mock.calls[0].arguments
        assert.equal(hostname, local)
        assert.equal(Number(targetPort), 8123)
        assert.equal(headers['x-forwarded-for'], '192.168.50.12')
        assert.equal(headers['x-forwarded-proto'], 'http')
        assert.equal(headers.forwarded, undefined)
        assert.equal(headers.cookie.trim(), 'other=ok')
    })

    const exchange = t.mock.method(globalThis, 'fetch', async () =>
        Response.json({ access_token: 'test-access', refresh_token: 'test-refresh', expires_in: 3600 }))
    for (const site of sites) {
        const secure = site === tail
        const headers = secure ? forwarded : {}
        const login = await send(site, '/auth/login', headers)
        assert.equal(login.status, 303)
        const url = new URL(login.location)
        assert.equal(url.origin + url.pathname, `${site.ha}/auth/authorize`)
        assert.equal(url.searchParams.get('client_id'), `${site.page}/`)
        assert.equal(url.searchParams.get('redirect_uri'), `${site.page}/auth/callback`)
        assert.equal(url.searchParams.get('code_challenge_method'), 'S256')
        const state = url.searchParams.get('state')
        assert.ok(state)
        const callback = await send(site, `/auth/callback?state=${state}&code=test`, {
            ...headers, cookie: login.cookies[0].split(';')[0],
        })
        assert.equal(callback.location, '/')
        const [target, { body }] = exchange.mock.calls.at(-1).arguments
        assert.equal(target, `${loopback.ha}/auth/token`)
        assert.equal(body.get('client_id'), `${site.page}/`)
        assert.equal(createHash('sha256').update(body.get('code_verifier')).digest('base64url'),
            url.searchParams.get('code_challenge'))
        const session = callback.cookies.find((value) => value.startsWith('household_session='))
        for (const value of [login.cookies[0], session]) {
            assert.match(value, /; HttpOnly/)
            assert.match(value, /; SameSite=Lax/)
            assert.equal(value.includes('; Secure'), secure)
        }
        const cookie = session.split(';')[0]
        const videoHeaders = { ...headers, cookie, origin: site.page }
        assert.equal((await send(site, robotVideo, { ...videoHeaders, origin: 'https://other.example' }, 'POST')).status, 403)
        assert.equal((await send(site, robotVideo, { ...videoHeaders, 'sec-fetch-site': 'cross-site' }, 'POST')).status, 403)
        assert.equal((await send(site, robotVideo + '?camera=other', videoHeaders, 'POST')).status, 403)
        assert.equal((await send(site, '/api/robot-video/button.any', videoHeaders, 'POST')).status, 404)
        if (site === loopback) assert.equal((await send(site, voice, { cookie, origin: tail.page }, 'POST')).status, 403)
        if (site === wifi) assert.equal((await send(site, voice, { cookie, origin: wifi.page }, 'POST')).status, 403)
        const own = await send(site, '/api/session', { ...headers, cookie })
        assert.equal(JSON.parse(own.body).authenticated, true)
        const other = await send(site === wifi ? loopback : wifi, '/api/session', { cookie })
        assert.deepEqual(JSON.parse(other.body), { authenticated: false })
    }
})
