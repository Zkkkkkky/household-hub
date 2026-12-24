import assert from 'node:assert/strict'
import { testAccountPanel } from './account-test-helpers.mjs'
import { deviceNameKey } from './devices/names.mjs'
import { EventEmitter } from 'node:events'
import fs, { mkdtempSync, rmSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import { registerHooks, syncBuiltinESMExports } from 'node:module'
import os from 'node:os'
import { join } from 'node:path'
import { Duplex, Readable } from 'node:stream'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import sharp from 'sharp'
import { WebSocket } from 'ws'
import { modelDir } from './voice-model.mjs'
import { profileEdits } from './model-profiles.mjs'

const local = new URL('http://127.0.0.1:18765')
const lan = new URL('http://192.168.50.42:18765')
const secure = new URL('https://dashboard.example.ts.net')
const path = '/api/voice/realtime'
const preview = '/api/voice/preview'
const recognize = '/api/voice/recognize'
const synthesize = '/api/voice/synthesize'
const pcm = Buffer.alloc(8000, 1)
const recording = { 'content-type': 'audio/pcm;rate=16000;channels=1' }
const sample = Buffer.concat([Buffer.from('RIFF\0\0\0\0WAVE'), Buffer.alloc(256, 1)])

async function dashboard(t, defaultVoice, agentKey = 'mock-agent-secret', speechKey = 'mock-voice-secret', env = {}) {
    const plugins = mkdtempSync(join(os.tmpdir(), 'household-omni-'))
    t.after(() => rmSync(plugins, { recursive: true, force: true }))
    t.mock.property(process, 'env', {
        // tmpdir() also reads the mocked environment. Scope uploads to the
        // fixture, including on Windows where a missing TEMP fell back to
        // a relative "undefined\\temp" under the working directory.
        TEMP: plugins, TMP: plugins, TMPDIR: plugins,
        HOUSEHOLD_STATE_DB: ':memory:', HOUSEHOLD_PAGE_PORT: local.port,
        HOUSEHOLD_PLUGINS_DIR: plugins, HOUSEHOLD_SKILLS_DIR: join(plugins, 'skills'),
        HOUSEHOLD_LAN_IPV4: lan.hostname, HOUSEHOLD_PAGE_HTTPS_ORIGIN: secure.origin,
        HOUSEHOLD_HA_HTTPS_ORIGIN: secure.origin + ':8443',
        HOUSEHOLD_AGENT_API_KEY: agentKey, HOUSEHOLD_AGENT_MODEL: 'deepseek-flash',
        DASHSCOPE_API_KEY: speechKey, DASHSCOPE_WORKSPACE_ID: 'mock-workspace',
        ...(defaultVoice ? { HOUSEHOLD_OMNI_VOICE: defaultVoice } : {}),
        ...env,
    })
    const samples = []
    const fetch = t.mock.method(globalThis, 'fetch', async (url, options) => {
        if (String(url).startsWith('https://')) {
            samples.push({ url: String(url), options })
            return new Response(sample, { headers: { 'Content-Type': 'audio/x-wav', 'Content-Length': String(sample.length) } })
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
                const binary = Buffer.isBuffer(body)
                const request = Readable.from(body ? [binary ? body : Buffer.from(JSON.stringify(body))] : [])
                Object.assign(request, { url, method, socket: { remoteAddress }, headers: { ...headers, cookie, ...extraHeaders } })
                if (body && !binary) request.headers['content-type'] = 'application/json'
                const response = new http.ServerResponse(request)
                const chunks = []
                response.write = data => { chunks.push(Buffer.from(data)); return true }
                response.end = data => {
                    if (chunks.length && data) chunks.push(Buffer.from(data))
                    resolve({ status: response.statusCode, headers: response.getHeaders(), data: chunks.length ? Buffer.concat(chunks) : data })
                }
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

async function mockedDashboard(t, name, url, modules, ...options) {
    // Only this server instance imports the substitutes, even if other tests
    // import the same camera or model modules during startup.
    const parent = new URL('./server.mjs?defaultVoice=' + name, import.meta.url).href
    const hook = registerHooks({
        resolve(specifier, context, next) {
            if (context.parentURL === parent && modules.includes(specifier)) return { url, shortCircuit: true }
            return next(specifier, context)
        },
    })
    try {
        return await dashboard(t, name, ...options)
    } finally {
        hook.deregister()
    }
}

function complete(delta, finish = 'stop') {
    const event = { choices: [{ index: 0, delta, finish_reason: finish }] }
    return new Response('data: ' + JSON.stringify(event) + '\n\ndata: [DONE]\n\n',
        { headers: { 'Content-Type': 'text/event-stream' } })
}

test('two accounts on one HA login see separate devices in the browser and in multi-turn tool results', async t => {
    const lamps = ['顶灯', '落地灯']
    const fixture = lamps.map((name, i) => ({ id: 'lamp' + i, name, area_id: 'test' }))
    const entities = fixture.map(({ id }) => ({ device_id: id, entity_id: 'light.' + id, original_name: '灯' }))
    mockIdentity(t, {
        get_states: entities.map(({ entity_id }, i) => ({ entity_id, state: i ? 'on' : 'off', attributes: {} })),
        get_config: { components: [] }, 'config/device_registry/list': fixture,
        'config/entity_registry/list': entities, 'config/area_registry/list': [{ area_id: 'test', name: '书房' }],
    })
    const panel = testAccountPanel(t, () => ({ devices: fixture.map(({ id, name }) => ({
        id: deviceNameKey('ha', id), originalName: name, room: '书房', capabilities: ['visible', 'control'],
        defaults: ['visible', 'control'],
    })) }))
    const { send, login, fetch } = (await dashboard(t, 'sibling-access'))(secure)
    const credentials = ['甲', '乙'].map(name => ({ name, password: 'only-test-password' }))
    const first = await login()
    const profile = async cookie => JSON.parse((await send('/api/account', cookie)).data)
    await profile(first)
    for (const account of credentials) await panel({ op: 'create', ...account })
    const { owner, version } = (await panel()).accounts.find(row => row.name === '乙')
    const update = (revision, firstRule, secondRule) => panel({ op: 'saveDeviceAccess', owner, version, revision,
        scope: 'home', changes: { [deviceNameKey('ha', 'lamp0')]: firstRule, [deviceNameKey('ha', 'lamp1')]: secondRule } })
    await update(0, [], ['visible'])
    async function unlock(cookie, account) {
        const { sessionStamp } = await profile(cookie)
        const result = await send('/api/account', cookie, 'POST', {}, { ...account, sessionStamp, action: 'login' })
        assert.equal(result.status, 200)
        return result.headers['set-cookie'].split(';')[0]
    }
    const alice = await unlock(first, credentials[0])
    const bob = await unlock(await login(), credentials[1])
    const devices = async cookie => JSON.parse((await send('/api/devices', cookie)).data)
    assert.equal((await devices(alice)).devices.length, 2)
    const limited = await devices(bob)
    assert.deepEqual(limited.devices.map(d => d.name), ['落地灯'])
    assert.equal(limited.devices[0].controlBlocked, true)
    assert.deepEqual(JSON.parse((await send('/api/plugins', bob)).data).plugins, [])
    assert.equal((await send('/api/plugins/action', bob, 'POST', {}, { action: 'enable', id: 'test' })).status, 403)
    assert.equal((await send('/api/patrol/ack', bob, 'POST', {}, { id: 'test' })).status, 403)
    const tools = JSON.parse((await send('/api/capabilities', bob)).data).tools
    assert.ok(tools.some(tool => tool.id === 'read_home_device'))
    assert.ok(!tools.some(tool => tool.source === 'plugin' || tool.id === 'inspect_butler_runtime'))
    assert.equal((await send('/api/account', bob, 'POST', {}, { action: 'saveDeviceAccess',
        sessionStamp: limited.sessionStamp })).status, 400)
    const observations = []
    fetch.mock.mockImplementation(async (_, options) => {
        const { messages } = JSON.parse(options.body)
        const last = messages.at(-1)
        if (last.role === 'user') return complete({ tool_calls: [{ index: 0, id: 'read' + observations.length,
            type: 'function', function: { name: 'read_home_device', arguments: JSON.stringify({ room: '书房' }) } }] }, 'tool_calls')
        assert.equal(last.role, 'tool')
        const { devices } = JSON.parse(last.content)
        observations.push(devices.map(d => d.name))
        return complete({ content: devices.map(d => d.name + d.entities[0].state).join('、') })
    })
    const ask = async (message, sessionStamp) => JSON.parse((await send('/api/chat', bob, 'POST', {}, {
        message, sessionStamp,
    })).data).answer
    assert.match(await ask('书房都亮着哪些灯？', limited.sessionStamp), /落地灯on/)
    await update(1, ['visible'], [])
    const revised = await devices(bob)
    assert.notEqual(revised.sessionStamp, limited.sessionStamp)
    assert.equal((await send('/api/devices', bob, 'GET', { 'x-dashboard-session': limited.sessionStamp })).status, 401)
    assert.deepEqual(revised.devices.map(d => d.name), ['顶灯'])
    assert.match(await ask('现在再看看呢？', revised.sessionStamp), /顶灯off/)
    assert.deepEqual(observations, [['落地灯'], ['顶灯']])
    assert.equal((await devices(alice)).devices.length, 2)
})

test('the same member can transfer across secure sites and ask the main agent for private status only', async t => {
    mockIdentity(t)
    const sites = await dashboard(t, 'transfer')
    const home = sites(local)
    assert.equal((await home.send('/api/health')).headers['x-household-transfers'], '1')
    assert.equal((await home.send('/api/transfers')).status, 401)
    const wifi = sites(lan)
    const plain = await wifi.login()
    assert.equal(JSON.parse((await wifi.send('/api/session', plain)).data).transfers, undefined)
    assert.equal((await wifi.send('/api/transfers', plain)).status, 403)
    assert.equal((await wifi.send('/transfers.js', plain)).status, 404)
    const { login, send, fetch } = sites(secure)
    const cookie = await login()
    const { sessionStamp, transfers } = JSON.parse((await send('/api/session', cookie)).data)
    assert.equal(transfers, true)
    const headers = { 'x-dashboard-session': sessionStamp }
    const binary = Buffer.from('private-content-5')
    const upload = await send('/api/transfers', cookie, 'POST', {
        ...headers, 'x-file-name': 'private-name.txt', 'content-length': String(binary.length),
        'content-type': 'application/octet-stream',
    }, binary)
    assert.equal(upload.status, 201)
    assert.ok(fs.readdirSync(os.tmpdir()).some(name => name.startsWith('household-transfers-')))
    const { file } = JSON.parse(upload.data)
    const desktop = await home.login()
    const desktopStamp = JSON.parse((await home.send('/api/session', desktop)).data).sessionStamp
    const list = await home.send('/api/transfers', desktop, 'GET', { 'x-dashboard-session': desktopStamp })
    assert.deepEqual(JSON.parse(list.data).files, [file])
    assert.match((await send('/api/capabilities', cookie)).data, /read_transfer_status/)
    const ask = async message => JSON.parse((await send('/api/chat', cookie, 'POST', {}, { message, sessionStamp })).data)
    fetch.mock.mockImplementationOnce(async () => complete({ content: '我不能查看中转站。' }))
    await ask('手机传过来的东西到了吗？')
    const prompts = []
    fetch.mock.mockImplementation(async (_, options) => {
        const body = JSON.parse(options.body)
        prompts.push(body)
        const last = body.messages.at(-1)
        const call = (name, args) => complete({ tool_calls: [{ index: 0, id: 'lookup' + prompts.length,
            type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, 'tool_calls')
        if (last.role === 'user') return call('read_transfer_status', {})
        if (prompts.length === 2) {
            const stats = JSON.parse(last.content)
            return call('calculate', { expression: stats.quotaBytes + '-' + stats.usedBytes })
        }
        return complete({ content: '剩余字节数为 ' + JSON.parse(last.content).result })
    })
    const reply = await ask('再帮我看看，传完还剩多少空间？')
    assert.deepEqual(reply.tools, ['read_transfer_status', 'calculate'])
    assert.ok(prompts[0].tools.some(tool => tool.function.name === 'read_transfer_status'))
    assert.doesNotMatch(JSON.stringify(prompts), /private-name|private-content/)
    const result = JSON.parse(prompts[1].messages.at(-1).content)
    assert.equal(result.count, 1)
    assert.equal(result.nextExpiry, file.expiresAt)
    assert.equal(result.usedBytes, binary.length)
    assert.equal(reply.answer, '剩余字节数为 ' + (1024 ** 3 - binary.length))
    assert.doesNotMatch((await send('/api/chat/history', cookie)).data, /剩余字节数|还剩多少空间/)
    assert.equal((await send('/api/transfers/' + file.id + '/delete', cookie, 'POST', headers)).status, 200)
})

test('model choices need a private login and a configured alternative can replace an empty default', async t => {
    mockIdentity(t)
    const selection = { provider: 'openai', model: 'gpt-5.4-mini' }
    const sites = await dashboard(t, 'model-private', '', 'mock-voice-key', profileEdits('openai', {
        api: 'openai-completions', baseUrl: 'https://models.invalid/v1', model: selection.model, apiKey: 'mock-api-key',
    }))
    for (const site of [lan, secure]) {
        const { send, login } = sites(site)
        const cookie = await login()
        const { sessionStamp, agentChoices } = JSON.parse((await send('/api/account', cookie)).data)
        const change = input => send('/api/chat/model', cookie, 'POST', {}, { sessionStamp, ...input })
        if (site === lan) {
            assert.equal(agentChoices, undefined)
            assert.equal((await change(selection)).status, 403)
        } else {
            assert.ok(agentChoices.find(item => item.id === 'openai').configured)
            assert.equal((await send('/model-picker.js', cookie)).status, 200)
            const result = await change(selection)
            assert.equal(result.status, 200)
            assert.equal(JSON.parse(result.data).omniConfigured, true)
            const reset = await change({ provider: '', model: '' })
            assert.equal(JSON.parse(reset.data).agentConfigured, false)
            assert.equal(JSON.parse(reset.data).omniConfigured, false)
        }
    }
})

test('disabled transfer service hides the UI, status tool and HTTP endpoints', async t => {
    mockIdentity(t)
    const sites = await dashboard(t, 'transfer-off', '', '', { HOUSEHOLD_TRANSFER_ENABLED: '0' })
    const { login, send } = sites(local)
    const cookie = await login()
    await send('/api/account', cookie)
    assert.equal((await send('/api/health')).headers['x-household-transfers'], '0')
    assert.equal(JSON.parse((await send('/api/session', cookie)).data).transfers, undefined)
    assert.equal((await send('/transfers.js', cookie)).status, 404)
    assert.equal((await send('/api/transfers', cookie)).status, 403)
    assert.doesNotMatch((await send('/api/capabilities', cookie)).data, /read_transfer_status/)
})

test('LAN cards and multi-turn chat use the same scoped readings, even after a previous denial', async t => {
    mockIdentity(t, { get_states: [], get_config: { components: [] }, 'config/device_registry/list': [],
        'config/entity_registry/list': [], 'config/area_registry/list': [] })
    const module = new URL('./devices/lan-status.mjs', import.meta.url).href
    const url = 'data:text/javascript,' + encodeURIComponent(`
        export * from '${module}'
        import { createLanStatus as create } from '${module}'
        export const createPs5Wake = () => ({ current: () => null, async refresh() {} })
        export const createLanStatus = options => create({ ...options, probe: async () => [
            { kind: 'ps5', index: 0, status: '待机中', detail: '待机响应', reachable: true },
            { kind: 'uu', index: 0, status: '热点可见', detail: '未知是否加速', reachable: true, signalPct: 62 },
            { kind: 'gateway', index: 0, status: '部分响应', detail: '1/2 次', reachable: true, latencyMs: 4 },
        ] })
    `)
    const sites = await mockedDashboard(t, 'lan-fixture', url, ['./devices/lan-status.mjs', './devices/ps5-wake.mjs'], 'mock-agent-secret', '',
        { HOUSEHOLD_LAN_PS5: '1', HOUSEHOLD_LAN_UU_SSID: 'fixture-wifi', HOUSEHOLD_LAN_GATEWAYS: '192.168.50.1' })
    const { login, send, fetch } = sites(secure)
    const cookie = await login()
    const { sessionStamp, lanStatus } = JSON.parse((await send('/api/session', cookie)).data)
    assert.equal(lanStatus, true)
    const capabilities = async (send, cookie) => JSON.parse((await send('/api/capabilities', cookie)).data).tools
        .some(tool => tool.id === 'read_lan_status')
    assert.equal(await capabilities(send, cookie), true)
    const data = (await send('/api/devices', cookie)).data
    assert.doesNotMatch(String(data), /fixture-wifi|192\.168\.50\.1/)
    assert.deepEqual(JSON.parse(data).devices.map(d => d.lanStatus.status), ['待机中', '热点可见', '部分响应'])
    const plain = sites(lan)
    const other = await plain.login()
    assert.equal(JSON.parse((await plain.send('/api/session', other)).data).lanStatus, undefined)
    assert.equal(await capabilities(plain.send, other), false)
    assert.equal(JSON.parse((await plain.send('/api/devices', other)).data).devices.length, 0)
    const ask = async message => JSON.parse((await send('/api/chat', cookie, 'POST', {}, { message, sessionStamp })).data)
    const previous = '我无法查看这里的游戏设备。'
    fetch.mock.mockImplementationOnce(async () => complete({ content: previous }))
    assert.equal((await ask('能看看主机吗？')).answer, previous)
    const calls = [['read_lan_status', {}], ['read_home_device', { device: '加速器' }]]
    const results = []
    fetch.mock.mockImplementation(async (_, options) => {
        const { messages, tools } = JSON.parse(options.body)
        assert.ok(tools.some(tool => tool.function.name === 'read_lan_status'))
        const last = messages.at(-1)
        if (last.role === 'user') {
            const [name, args] = calls.shift()
            return complete({ tool_calls: [{ index: 0, id: 'device' + results.length,
                type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, 'tool_calls')
        }
        assert.equal(last.role, 'tool')
        assert.doesNotMatch(last.content, /fixture-wifi|192\.168\.50\.1/)
        const { devices } = JSON.parse(last.content)
        results.push(devices)
        const content = devices.length === 1 ? devices[0].lanStatus.signalPct + '%' :
            devices.map(d => d.name + d.status).join('，')
        return complete({ content })
    })
    assert.match((await ask('刚才串流掉了，家里这几台情况如何？')).answer, /PS5待机中.*电信主网关部分响应/)
    assert.equal((await ask('那盒子信号多强？')).answer, '62%')
    assert.equal(results[0][1].signalPct, results[1][0].lanStatus.signalPct)
})

test('a paired console accepts one scoped dashboard operation or an explicit chat tool and loses both on revocation', async t => {
    mockIdentity(t, { get_states: [], get_config: { components: [] }, 'config/device_registry/list': [],
        'config/entity_registry/list': [], 'config/area_registry/list': [] })
    const module = new URL('./devices/lan-status.mjs', import.meta.url).href
    const url = 'data:text/javascript,' + encodeURIComponent(`
        export * from '${module}'
        import { createLanStatus as create } from '${module}'
        export const fixture = { binding: { revision: 'fixture', remote: false }, count: 0, asleep: true }
        export const createPs5Wake = () => ({
            current: () => fixture.binding, async refresh() {},
            async wake(target, check) {
                check()
                fixture.count++
                fixture.asleep = false
                return { status: 'updated', message: '已开机' }
            }
        })
        export const createLanStatus = options => create({ ...options, probe: async () => [
            { kind: 'ps5', index: 0, status: fixture.asleep ? '待机中' : '已开机', detail: '状态回读',
                reachable: true, canWake: fixture.asleep },
        ] })
    `)
    const { fixture } = await import(url)
    const sites = await mockedDashboard(t, 'ps5-fixture', url, ['./devices/lan-status.mjs', './devices/ps5-wake.mjs'],
        'mock-agent-secret', '', { HOUSEHOLD_LAN_PS5: '1' })
    const { login, send, fetch } = sites(secure)
    const cookie = await login()
    const { sessionStamp } = JSON.parse((await send('/api/session', cookie)).data)
    const read = async () => JSON.parse((await send('/api/devices', cookie)).data).devices[0]
    const initial = await read()
    assert.ok(initial.lanStatus.canWake)
    const request = { sessionStamp, deviceId: initial.id, operationId: 'console-000000000001', action: 'wake' }
    const wake = extra => send('/api/devices/control', cookie, 'POST', {}, { ...request, ...extra })
    assert.equal((await wake({ deviceId: 'stale' })).status, 403)
    assert.equal((await wake({ host: 'other' })).status, 403)
    assert.equal((await wake({ sessionStamp: 'old' })).status, 403)
    assert.equal(fixture.count, 0)
    assert.equal(JSON.parse((await wake()).data).status, 'updated')
    assert.equal(JSON.parse((await wake()).data).replayed, true)
    assert.equal(fixture.count, 1)
    assert.equal((await read()).lanStatus.status, '已开机')
    fixture.asleep = true
    const ask = async message => JSON.parse((await send('/api/chat', cookie, 'POST', {}, { message, sessionStamp })).data)
    fetch.mock.mockImplementation(async (_, options) => {
        const { messages, tools } = JSON.parse(options.body)
        assert.equal(tools.some(t => t.function.name === 'wake_ps5'), !!fixture.binding)
        const last = messages.at(-1)
        if (!fixture.binding) return complete({ content: '当前无唤醒工具。' })
        if (last.role === 'user') return complete({ tool_calls: [{ index: 0, id: 'wake1',
            type: 'function', function: { name: 'wake_ps5', arguments: '{}' } }] }, 'tool_calls')
        return complete({ content: JSON.parse(last.content).message })
    })
    assert.equal((await ask('我要串流了，帮我叫醒那台游戏机。')).answer, '已开机')
    assert.equal(fixture.count, 2)
    fixture.binding = null
    assert.equal((await wake()).status, 403)
    assert.equal((await ask('还能唤醒吗？')).answer, '当前无唤醒工具。')
    assert.equal(fixture.count, 2)
})

test('PS5 center uses real scoped tools across turns and only a fresh dashboard confirmation can interrupt play', async t => {
    mockIdentity(t, { get_states: [], get_config: { components: [] }, 'config/device_registry/list': [],
        'config/entity_registry/list': [], 'config/area_registry/list': [] })
    const lanModule = new URL('./devices/lan-status.mjs', import.meta.url).href
    const url = 'data:text/javascript,' + encodeURIComponent(`
        export * from '${lanModule}'
        import { createLanStatus as create } from '${lanModule}'
        export const fixture = { binding: { revision: 'v1', standby: true }, count: 0, game: 'Demo Game' }
        export const createPs5Wake = () => ({
            current: () => fixture.binding, async refresh() {},
            async standby(target, check) {
                check()
                fixture.count++
                return { status: 'updated', message: '主机已待机' }
            }
        })
        export const createPsnDirect = () => ({ revision: () => 'fixture', read: async () => ({
            status: 'ok', gameTitle: fixture.game, trophies: { platinum: 4, gold: 12, silver: 100, bronze: 200 },
            accountId: 'private-id', coverUrl: 'http://localhost/unsafe'
        }) })
        export const createLanStatus = options => create({ ...options, probe: async () => [
            { kind: 'ps5', index: 0, status: fixture.count ? '待机中' : '已开机', detail: '状态回读', reachable: true },
            { kind: 'gateway', index: 0, status: '部分响应', latencyMs: 9, reachable: true }
        ] })
    `)
    const { fixture } = await import(url)
    const sites = await mockedDashboard(t, 'game-fixture', url, ['./devices/lan-status.mjs', './devices/ps5-wake.mjs',
        './devices/psn-direct.mjs'], 'mock-agent-secret', '', { HOUSEHOLD_LAN_PS5: '1', HOUSEHOLD_GAME_PSN: '1',
        HOUSEHOLD_LAN_GATEWAYS: '192.168.50.1' })
    const { login, send, fetch } = sites(secure)
    const cookie = await login()
    const { sessionStamp } = JSON.parse((await send('/api/session', cookie)).data)
    const headers = { 'x-dashboard-session': sessionStamp }
    const devices = (await send('/api/devices', cookie)).data
    assert.doesNotMatch(devices, /private-id|Demo Game/)
    const [console] = JSON.parse(devices).devices
    assert.ok(console.lanStatus.gameCenter && console.lanStatus.canStandby)
    const path = '/api/ps5/center?deviceId=' + console.id
    const center = async () => JSON.parse((await send(path, cookie, 'GET', headers)).data)
    assert.equal((await send(path)).status, 401)
    assert.equal((await send(path, cookie)).status, 403)
    assert.equal((await send(path + '&x=1', cookie, 'GET', headers)).status, 403)
    assert.equal((await send(path.replace('center', 'cover'), cookie, 'GET', headers)).status, 403)
    assert.equal((await center()).psn.gameTitle, fixture.game)
    const ask = async message => JSON.parse((await send('/api/chat', cookie, 'POST', {}, { message, sessionStamp })).data)
    const first = '我无法获取游戏信息。'
    fetch.mock.mockImplementationOnce(async () => complete({ content: first }))
    assert.equal((await ask('最近玩的是什么？')).answer, first)
    const calls = ['read_lan_status', 'read_ps5_center', 'read_ps5_center', 'request_ps5_standby']
    const outputs = []
    fetch.mock.mockImplementation(async (_, options) => {
        const { messages, tools } = JSON.parse(options.body)
        const last = messages.at(-1)
        if (last.role === 'tool') {
            assert.doesNotMatch(last.content, /private-id|unsafe|confirmationId|192\.168\./)
            const data = JSON.parse(last.content)
            outputs.push(data)
            if (!data.devices) return complete({ content: data.message ?? data.psn.gameTitle + ' ' + data.psn.trophies.gold })
            assert.equal(data.devices[1].latencyMs, 9)
        } else assert.doesNotMatch(JSON.stringify(messages), /Demo Game/)
        const name = calls.shift()
        assert.ok(tools.some(t => t.function.name === name))
        return complete({ tool_calls: [{ index: 0, id: 'game' + calls.length, type: 'function',
            function: { name, arguments: '{}' } }] }, 'tool_calls')
    })
    const reply = await ask('再看一下网络和我现在玩的游戏，还有几个金杯？')
    assert.equal(reply.answer, 'Demo Game 12')
    assert.deepEqual(reply.tools, ['read_lan_status', 'read_ps5_center'])
    assert.equal(outputs[1].network.gateways[0].latencyMs, 9)
    fixture.game = 'Another Game'
    assert.equal((await ask('PS5 现在换游戏了吗？')).answer, 'Another Game 12')
    assert.doesNotMatch((await send('/api/chat/history', cookie)).data, /Demo Game|Another Game/)
    assert.match((await ask('玩好了，帮我把游戏机切到待机吧。')).answer, /尚未执行/)
    assert.equal((await center()).pendingStandby, true)
    const post = (action, operationId, extra = {}) => send('/api/devices/control', cookie, 'POST', {},
        { sessionStamp, deviceId: console.id, action, operationId, ...extra })
    const op = 'operation-00000001'
    assert.equal((await post('standby', op)).status, 403)
    assert.equal((await post('prepare_standby', op, { extra: true })).status, 403)
    const { confirmationId } = JSON.parse((await post('prepare_standby', op)).data)
    assert.ok(confirmationId)
    assert.equal(fixture.count, 0)
    assert.equal((await post('standby', op + 'a', { confirmationId: 'other' })).status, 409)
    assert.equal(JSON.parse((await post('standby', op + 'b', { confirmationId })).data).status, 'updated')
    assert.equal((await post('standby', op + 'c', { confirmationId })).status, 409)
    assert.equal(fixture.count, 1)
    assert.equal((await center()).power.status, '待机中')
    fixture.binding = null
    assert.equal((await send(path, cookie, 'GET', headers)).status, 403)
})

test('HTTPS chat drives camera tools from the model and gives it the results for reasoning and follow-ups', async t => {
    mockIdentity(t)
    const url = 'data:text/javascript,' + encodeURIComponent(
        'export const camera = {}, vision = {}; export const createTplinkCamera = () => camera, createOmniVision = () => vision')
    const { camera, vision } = await import(url)
    const frame = { jpeg: Buffer.from('mock-collage'), channels: [1, 2] }
    camera.describe = () => ({ tplinkCamera: true })
    camera.authorization = () => 'fixture'
    camera.capture = t.mock.fn(async () => frame)
    camera.ptz = t.mock.fn(async () => ({ ok: true }))
    vision.configured = true
    vision.scene = t.mock.fn(async (input, message, signal, beforeUpload) => {
        signal.throwIfAborted()
        beforeUpload()
        assert.equal(input, frame)
        return { presence: '有人', description: '蓝色积木旁有人', answer: '有人' }
    })
    const forSite = await mockedDashboard(t, 'agent-camera-fixture', url,
        ['./devices/tplink-camera.mjs', './aliyun-vision.mjs'], 'mock-agent-secret', '', { HOUSEHOLD_RUNTIME_MODE: 'hybrid' })
    const { login, send, fetch, upstream } = forSite(secure)
    const cookie = await login()
    const { sessionStamp, agentCamera, visionMinutes, tplinkAutoplay } = JSON.parse((await send('/api/session', cookie)).data)
    assert.equal(tplinkAutoplay, true)
    assert.equal(agentCamera, 'ptz')
    assert.equal(visionMinutes, 5)
    const ask = (message, stamp = sessionStamp, headers = {}) => send('/api/chat', cookie, 'POST', headers, { message, sessionStamp: stamp })
    assert.equal((await ask('看看', 'stale')).status, 401)
    assert.equal((await ask('看看', sessionStamp, { origin: lan.origin })).status, 403)
    assert.equal((await ask('看看', sessionStamp, { 'sec-fetch-site': 'cross-site' })).status, 403)
    // Reproduce an earlier ungrounded refusal in the same login. Inspect the
    // serialized provider request: an SDK may fold mid-conversation messages.
    const previous = '我没有摄像头画面权限，也没取过任何画面。'
    fetch.mock.mockImplementationOnce(async () => complete({ content: previous }))
    assert.equal(JSON.parse((await ask('你都看到些什么')).data).answer, previous)
    assert.equal(camera.capture.mock.callCount(), 0)
    const steps = [
        ['inspect_camera', {}], ['control_ptz', { camera: 'tplink', action: 'left' }],
        ['inspect_camera', { camera: 'tplink' }], '转动后，画面里仍能看到人。',
        ['recall_observation', {}], '刚才旁边还有蓝色积木。',
        ['inspect_camera', {}], '现在看到了人。', '普通回答',
    ]
    const requests = []
    fetch.mock.mockImplementation(async (_, options) => {
        requests.push(JSON.parse(options.body))
        const step = steps.shift()
        if (typeof step === 'string') return complete({ content: step })
        const [name, args] = step
        return complete({ tool_calls: [{ index: 0, id: 'tool' + requests.length, type: 'function',
            function: { name, arguments: JSON.stringify(args) } }] }, 'tool_calls')
    })
    const first = await ask('那边的情况怎样？帮我往左挪一点再核实。')
    assert.equal(first.status, 200, String(first.data))
    const latest = requests[0].messages.slice(-3)
    assert.deepEqual(latest.map(item => item.role), ['assistant', 'system', 'user'])
    assert.equal(latest[0].content, previous)
    assert.match(latest[1].content, /已获准使用 inspect_camera/)
    assert.doesNotMatch(latest[1].content, /我没有摄像头画面权限/)
    assert.ok(requests[0].tools.some(tool => tool.function.name === 'inspect_camera'))
    assert.equal(JSON.parse(first.data).answer, '转动后，画面里仍能看到人。')
    assert.equal(JSON.parse(first.data).cameraLabel, 'TP-LINK 双摄')
    assert.equal(camera.ptz.mock.calls[0].arguments[1], 'left')
    assert.equal(camera.capture.mock.callCount(), 2)
    assert.match(JSON.stringify(requests[1].messages.at(-1)), /蓝色积木/)
    assert.match(JSON.stringify(requests[2].messages.at(-1)), /acknowledged/)
    assert.match(JSON.stringify(requests[3].messages.at(-1)), /蓝色积木/)
    const follow = await ask('还有什么呢？')
    assert.equal(JSON.parse(follow.data).answer, '刚才旁边还有蓝色积木。')
    assert.match(requests[4].messages.at(-2).content, /recall_observation/)
    assert.doesNotMatch(JSON.stringify(requests[4]), /蓝色积木|往左挪一点/)
    assert.match(JSON.stringify(requests[5].messages.at(-1)), /蓝色积木/)
    assert.equal(camera.capture.mock.callCount(), 2)
    assert.equal(JSON.parse((await ask('这会儿呢')).data).answer, '现在看到了人。')
    assert.equal(camera.capture.mock.callCount(), 3)
    assert.equal(vision.scene.mock.callCount(), 3)
    assert.equal(upstream.mock.callCount(), 0)
    assert.doesNotMatch(JSON.stringify(requests), /mock-collage|mock-access|mock-voice-secret/)
    const switched = await send('/api/chat/model', cookie, 'POST', {}, { sessionStamp, provider: 'deepseek', model: 'another' })
    assert.equal(switched.status, 200)
    steps.push('普通回答')
    await ask('刚才的画面呢？')
    assert.equal(requests.at(-1).model, 'another')
    assert.ok(!requests.at(-1).tools.some(tool => tool.function.name === 'recall_observation'))
    assert.doesNotMatch(JSON.stringify(requests.at(-1).messages), /蓝色积木/)
    await send('/api/chat', cookie, 'POST', {}, { message: '家里现在有人没' })
    assert.ok(!requests.at(-1).tools.some(tool => /camera|ptz|observation/.test(tool.function.name)))
    assert.doesNotMatch(JSON.stringify(requests.at(-1).messages), /已获准使用 inspect_camera|双摄已配对/)
    assert.equal(camera.capture.mock.callCount(), 3)
})

test('manual TP-LINK playback keeps the camera available and only advertises the preference to authorized sessions', async t => {
    mockIdentity(t)
    const url = 'data:text/javascript,' + encodeURIComponent(
        'export const camera = {}; export const createTplinkCamera = () => camera')
    const { camera } = await import(url)
    camera.authorization = () => 'fixture'
    const sites = await mockedDashboard(t, 'manual-dual', url, ['./devices/tplink-camera.mjs'], '', '',
        { HOUSEHOLD_RUNTIME_MODE: 'hybrid', HOUSEHOLD_TPLINK_AUTOPLAY: '0' })
    const { login, send } = sites(secure)
    const cookie = await login()
    const session = async () => JSON.parse((await send('/api/session', cookie)).data)
    const manual = await session()
    assert.equal(manual.tplinkCamera, true)
    assert.equal(manual.tplinkAutoplay, false)
    camera.authorization = () => null
    const revoked = await session()
    assert.equal(revoked.tplinkCamera, undefined)
    assert.equal(revoked.tplinkAutoplay, undefined)
})

test('an SC-AI28 grant follows the current member on HTTPS, disappears on lock and cannot be used from HTTP LAN', async t => {
    mockIdentity(t)
    const panel = testAccountPanel(t)
    const moduleUrl = 'data:text/javascript,' + encodeURIComponent(
        'export const source = {}; export const createHaimababiProvider = () => source')
    const { source } = await import(moduleUrl)
    source.version = () => 'test-grant'
    source.stream = t.mock.fn(() => Object.assign(new EventEmitter(), {
        stdout: Readable.from([Buffer.from('--frame\r\nContent-Type: image/jpeg\r\nContent-Length: 4\r\n\r\nABCD\r\n')]),
        kill() {},
    }))
    const sites = await mockedDashboard(t, 'haimababi-only', moduleUrl, ['./devices/providers/haimababi.mjs'],
        '', '', { HOUSEHOLD_RUNTIME_MODE: 'hybrid' })
    const { login, send } = sites(secure)
    const cookie = await login()
    const session = async token => JSON.parse((await send('/api/session', token)).data)
    const preview = (token, stamp) => send('/api/direct/haimababi/live.mjpeg', token, 'GET', { 'x-dashboard-session': stamp })
    const original = await session(cookie)
    assert.equal(original.haimababiCamera, true)
    assert.doesNotMatch(JSON.stringify(original), /test-grant/)
    assert.equal(source.stream.mock.callCount(), 0)
    assert.equal((await preview(cookie, 'stale')).status, 401)
    const wifi = sites(lan)
    const insecure = JSON.parse((await wifi.send('/api/session', await wifi.login())).data)
    assert.equal(insecure.haimababiCamera, undefined)
    const account = { name: '镜头测试', password: 'test-login-only' }
    await panel({ op: 'create', ...account })
    const locked = await session(cookie)
    assert.equal(locked.haimababiCamera, undefined)
    assert.equal((await preview(cookie, locked.sessionStamp)).status, 403)
    assert.equal(source.stream.mock.callCount(), 0)
    const unlocked = await send('/api/account', cookie, 'POST', {}, { action: 'login', sessionStamp: locked.sessionStamp, ...account })
    const active = unlocked.headers['set-cookie'].split(';')[0]
    const { sessionStamp, haimababiCamera } = await session(active)
    assert.equal(haimababiCamera, true)
    const response = await preview(active, sessionStamp)
    assert.equal(response.status, 200)
    assert.match(response.data.toString(), /ABCD/)
    assert.equal(source.stream.mock.callCount(), 1)
    source.version = () => null
    assert.equal((await session(active)).haimababiCamera, undefined)
    assert.equal((await preview(active, sessionStamp)).status, 404)
    assert.equal(source.stream.mock.callCount(), 1)
})

test('snapshot consent requires a current login, exact origin, secure transport and explicit camera', async t => {
    const forSite = await dashboard(t, 'vision-auth')
    const wifi = forSite(lan)
    const wifiCookie = await wifi.login()
    const wifiSession = JSON.parse((await wifi.send('/api/session', wifiCookie)).data)
    assert.equal(wifiSession.visionConfigured, false)
    const message = '请看看摄像头'
    assert.equal(wifiSession.agentCamera, 'off')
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
        const pending = ask(camera.entity_id)
        await started.promise
        assert.ok(frameSignal.aborted)
        assert.equal((await ask(camera.entity_id)).status, 409)
        assert.equal((await send('/api/logout', cookie, 'POST')).status, 200)
        const interrupted = await pending
        assert.equal(interrupted.status, 401)
        assert.doesNotMatch(interrupted.data, /mock-access|mock-voice-secret|mock-workspace|base64/)
        assert.equal(abort.mock.callCount(), 1)
    })

function mockIdentity(t, registry = {}) {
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
            if (Object.hasOwn(registry, type)) return this.queue({ type: 'result', id, success: true, result: registry[type] })
            assert.equal(type, 'auth/current_user')
            this.queue({ type: 'result', id, success: true, result: { id: 'alpha', is_admin: true } })
        }
        close() {}
    }
    t.mock.method(globalThis, 'WebSocket', function () { return new IdentitySocket() })
}

// dashboard() already blocks every real HTTPS handshake. Drive the provider
// protocol locally, leaving the dashboard routes, ASR and TTS clients intact.
function mockSpeech(t, transcript) {
    const sent = []
    const on = WebSocket.prototype.on
    const emit = (socket, type, fields) => queueMicrotask(() =>
        socket.emit('message', Buffer.from(JSON.stringify({ type, ...fields }))))
    t.mock.method(WebSocket.prototype, 'on', function (type, listener) {
        if (type === 'message') emit(this, 'session.created')
        return on.call(this, type, listener)
    })
    t.mock.method(WebSocket.prototype, 'send', function (data) {
        const event = JSON.parse(data)
        sent.push(event)
        if (event.type === 'session.update') emit(this, 'session.updated')
        if (event.type === 'input_audio_buffer.commit') {
            // The manual endpoint returns a single transcription without item_id.
            emit(this, 'input_audio_buffer.committed')
            emit(this, 'conversation.item.created')
            emit(this, 'conversation.item.input_audio_transcription.text', { text: '中间结果' })
            emit(this, 'conversation.item.input_audio_transcription.completed', { transcript })
        }
        if (event.type === 'input_text_buffer.append') {
            emit(this, 'response.audio.delta', { delta: 'AQI=' })
            emit(this, 'response.audio.delta', { delta: 'AwQ=' })
        }
        if (event.type === 'session.finish') emit(this, 'session.finished')
    })
    return sent
}

test('chat audio requires HTTPS or loopback, a matching origin and the current login stamp', async t => {
    mockIdentity(t)
    const forSite = await dashboard(t, 'chat-audio-authorization')
    const wifi = forSite(lan)
    const wifiCookie = await wifi.login()
    const wifiSession = JSON.parse((await wifi.send('/api/session', wifiCookie)).data)
    assert.equal(wifiSession.asrConfigured, false)
    assert.equal(wifiSession.ttsConfigured, false)
    const { login, send, upstream } = forSite(secure)
    const cookie = await login()
    const { sessionStamp, voiceConfigured, asrConfigured, ttsConfigured } = JSON.parse((await send('/api/session', cookie)).data)
    assert.equal(voiceConfigured, false) // The local dictation package isn't installed.
    assert.equal(asrConfigured, true)
    assert.equal(ttsConfigured, true)
    assert.equal((await send('/chat-speech.js')).status, 200)
    for (const route of [recognize, synthesize]) {
        const headers = route === recognize ? { ...recording, 'x-dashboard-session': sessionStamp } : {}
        const input = route === recognize ? pcm : { sessionStamp, speechId: 'unknown' }
        assert.equal((await wifi.send(route, wifiCookie, 'POST')).status, 403)
        assert.equal((await send(route, undefined, 'POST', headers, input)).status, 401)
        assert.equal((await send(route + '?extra=1', cookie, 'POST', headers, input)).status, 403)
        for (const other of [{ origin: local.origin }, { 'sec-fetch-site': 'cross-site' }]) {
            assert.equal((await send(route, cookie, 'POST', { ...headers, ...other }, input)).status, 403)
        }
        for (const stamp of [undefined, 'stale']) {
            const result = route === recognize
                ? await send(route, cookie, 'POST', { ...recording, 'x-dashboard-session': stamp }, pcm)
                : await send(route, cookie, 'POST', {}, { ...input, sessionStamp: stamp })
            assert.equal(result.status, 401)
        }
    }
    const asr = (data, headers) => send(recognize, cookie, 'POST', { ...recording, 'x-dashboard-session': sessionStamp, ...headers }, data)
    assert.equal((await asr(pcm, { 'content-type': 'audio/webm' })).status, 415)
    assert.equal((await asr(Buffer.alloc(100))).status, 400)
    assert.equal((await asr(Buffer.alloc(8000))).status, 422)
    assert.equal((await asr(Buffer.alloc(960002))).status, 413)
    assert.equal(upstream.mock.callCount(), 0)
})

test('missing speech credentials disable both chat audio endpoints without disabling text chat', async t => {
    mockIdentity(t)
    const { login, send, upstream } = (await dashboard(t, 'chat-no-key', undefined, ''))(local)
    const cookie = await login()
    const { sessionStamp, agentConfigured, asrConfigured, ttsConfigured } = JSON.parse((await send('/api/session', cookie)).data)
    assert.equal(agentConfigured, true)
    assert.equal(asrConfigured, false)
    assert.equal(ttsConfigured, false)
    const headers = { ...recording, 'x-dashboard-session': sessionStamp }
    assert.equal((await send(recognize, cookie, 'POST', headers, pcm)).status, 503)
    assert.equal((await send(synthesize, cookie, 'POST', {}, { sessionStamp, speechId: 'unknown' })).status, 503)
    assert.equal(upstream.mock.callCount(), 0)
})

test('logging out cancels pending speech recognition and a second upload cannot displace it', { timeout: 5000 }, async t => {
    mockIdentity(t)
    const { login, send, upstream, abort } = (await dashboard(t, 'asr-logout'))(local)
    const cookie = await login()
    const { sessionStamp } = JSON.parse((await send('/api/session', cookie)).data)
    const started = Promise.withResolvers()
    upstream.mock.mockImplementationOnce(() => {
        started.resolve()
        return Object.assign(new EventEmitter(), { end() {}, setHeader() {}, abort })
    })
    const upload = () => send(recognize, cookie, 'POST', { ...recording, 'x-dashboard-session': sessionStamp }, pcm)
    const first = upload()
    await started.promise
    assert.equal((await upload()).status, 429)
    assert.equal(upstream.mock.callCount(), 1)
    assert.equal((await send('/api/logout', cookie, 'POST')).status, 200)
    const interrupted = await first
    assert.equal(interrupted.status, 403)
    assert.doesNotMatch(interrupted.data, /mock-access|mock-voice-secret|mock-workspace|base64/)
    assert.equal(abort.mock.callCount(), 1)
})

test('one recording becomes text and only the same login can play the requested final chat answer once',
    { timeout: 8000 }, async t => {
        mockIdentity(t)
        const { login, send, upstream, fetch } = (await dashboard(t, 'chat-speech'))(local)
        const cookie = await login()
        const other = await login()
        const stamp = async owner => JSON.parse((await send('/api/session', owner)).data).sessionStamp
        const sessionStamp = await stamp(cookie)
        const events = mockSpeech(t, '你好。')
        const result = await send(recognize, cookie, 'POST', { ...recording, 'x-dashboard-session': sessionStamp }, pcm)
        assert.equal(result.status, 200)
        const transcript = JSON.parse(result.data)
        assert.deepEqual(transcript, { text: '你好。' })
        assert.equal(events.find(e => e.type === 'input_audio_buffer.append').audio, pcm.toString('base64'))
        assert.equal(upstream.mock.callCount(), 1)
        assert.match(upstream.mock.calls[0].arguments[0].path, /model=qwen3-asr-flash-realtime$/)

        const chat = async (speak, thinking = false) => {
            const delta = { content: '我在。', reasoning_content: 'private-data' }
            const event = { choices: [{ index: 0, delta, finish_reason: 'stop' }] }
            fetch.mock.mockImplementationOnce(async () => new Response('data: ' + JSON.stringify(event) + '\n\ndata: [DONE]\n\n',
                { headers: { 'Content-Type': 'text/event-stream' } }))
            const reply = await send('/api/chat', cookie, 'POST', { accept: 'application/x-ndjson' }, {
                sessionStamp, message: transcript.text, speak, thinking,
            })
            assert.equal(reply.status, 200)
            if (thinking) {
                const chunks = reply.data.toString().trim().split('\n').map(line => JSON.parse(line))
                assert.equal(chunks.at(-1).type, 'result')
                assert.ok(chunks.slice(0, -1).every(chunk => !chunk.speechId))
                return chunks.at(-1)
            }
            return JSON.parse(reply.data)
        }
        assert.equal((await chat(false)).speechId, undefined)
        const { answer, speechId } = await chat(true)
        assert.equal(answer, '我在。')
        assert.ok(speechId)
        const payload = { sessionStamp, speechId, voice: 'Sunny' }
        const play = (patch, owner = cookie) => send(synthesize, owner, 'POST', {}, { ...payload, ...patch })
        assert.equal((await play({ sessionStamp: await stamp(other) }, other)).status, 410)
        assert.equal((await play({ text: '任意文字' })).status, 400)
        assert.equal((await play({ voice: 'unknown' })).status, 400)
        assert.equal(upstream.mock.callCount(), 1)
        const audio = await play()
        assert.equal(audio.status, 200)
        assert.equal(audio.headers['content-type'], 'audio/pcm;rate=24000;channels=1')
        assert.equal(audio.headers['cache-control'], 'no-store')
        assert.deepEqual(audio.data, Buffer.from([1, 2, 3, 4]))
        assert.equal(events.findLast(e => e.type === 'session.update').session.voice, 'Sunny')
        assert.deepEqual(events.filter(e => e.type === 'input_text_buffer.append').map(e => e.text), [answer])
        assert.equal((await play()).status, 410)
        assert.equal(upstream.mock.callCount(), 2)
        assert.match(upstream.mock.calls[1].arguments[0].path, /model=qwen3-tts-flash-realtime$/)
        const streamed = await chat(true, true)
        assert.ok(streamed.speechId && streamed.speechId !== speechId)
        assert.equal(streamed.answer, answer)
        assert.equal(upstream.mock.callCount(), 2) // Issuing a ticket alone must never start TTS.
    })

async function ordinaryGrant(send, cookie) {
    const { sessionStamp } = JSON.parse((await send('/api/session', cookie)).data)
    const issued = await send('/api/voice/access', cookie, 'POST', {}, { sessionStamp })
    assert.equal(issued.status, 200)
    const { protocol } = JSON.parse(issued.data)
    assert.match(protocol, /^household-voice\.[a-zA-Z0-9_-]{43}$/)
    return protocol
}

test('without the text model, voice access fails closed while independent vision stays available', async t => {
    mockIdentity(t)
    const { login, send, upgrade, upstream } = (await dashboard(t, 'no-model', ''))(local)
    const cookie = await login()
    const session = JSON.parse((await send('/api/session', cookie)).data)
    assert.equal(session.omniConfigured, false)
    assert.equal(session.visionConfigured, true)
    assert.equal((await send('/api/voice/access', cookie, 'POST', {}, { sessionStamp: session.sessionStamp })).status, 503)
    assert.equal(upgrade(cookie).status, 503)
    assert.equal(upstream.mock.callCount(), 0)
})

test('voice upgrades are origin-bound and stop on logout', { timeout: 10000 }, async t => {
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
    const { omniConfigured, omniDefaultVoice, omniVoices, callModel } = JSON.parse(session.data)
    assert.equal(callModel, 'deepseek-flash')
    assert.equal(omniConfigured, true)
    assert.equal(omniDefaultVoice, 'Cherry')
    assert.equal(omniVoices.find(voice => voice.id === 'Sunny')?.name, '四川晴儿')
    assert.ok(omniVoices.some(voice => voice.id === 'Cherry'))
    assert.ok(omniVoices.some(voice => voice.id === 'Eldric Sage'))
    assert.equal(omniVoices.length, 48)
    assert.equal(new Set(omniVoices.map(voice => voice.id)).size, omniVoices.length)
    assert.doesNotMatch(session.data, /mock-voice-secret|mock-workspace|mock-agent-secret/)
    assert.equal(upgrade(cookie, secure.origin).status, 403)
    assert.equal(upgrade(cookie, secure.origin, path + '?voice=Sunny').status, 403)
    assert.equal(upgrade(cookie, local.origin + '/').status, 403)
    for (const query of [
        '?', '?key=test', '?voice', '?voice=', '?voice=%20', '?voice=Unknown',
        '?voice=Tina', '?voice=Liora+Mira', '?voice=Sunny&voice=Cherry', '?voice=Sunny&voice=Sunny', '?voice=Sunny&key=x',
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
    assert.match(upstream.mock.calls[0].arguments[0].path, /model=qwen3-asr-flash-realtime$/)
    const phoneCookie = await mobile.login()
    assert.equal(mobile.upgrade(phoneCookie, secure.origin, path, grant).status, 403)
    assert.equal(mobile.upgrade(phoneCookie, secure.origin, path + '?voice=Eldric%20Sage', await ordinaryGrant(mobile.send, phoneCookie)).status, 101)
    assert.equal(upstream.mock.callCount(), 2)
    assert.equal((await send('/api/logout', cookie, 'POST')).status, 200)
    await setImmediate()
    assert.ok(active.socket.destroyed || active.writes.some(chunk => chunk[0] === 0x88))
    assert.equal(abort.mock.callCount(), 1)
    assert.equal(upgrade(cookie).status, 401)
    assert.equal(mobile.upgrade(phoneCookie).status, 409)
    assert.equal(mobile.upgrade(phoneCookie, secure.origin, path + '?voice=Eldric+Sage').status, 409)
    assert.equal((await mobile.send('/api/logout', phoneCookie, 'POST')).status, 200)
    assert.equal(abort.mock.callCount(), 2)
})

test('personal real-time captions and typed chat share the dashboard transcript in both directions', { timeout: 8000 }, async t => {
    mockIdentity(t)
    const sites = await dashboard(t, 'voice-chat-history', undefined, undefined, {
        ...profileEdits('openai', { apiKey: 'mock-voice-chat-key', baseUrl: 'https://mock-voice-chat.invalid/v1',
            model: 'gpt-5.4-mini', api: 'openai-completions' }),
    })
    const { send, upgrade, login, fetch } = sites(local)
    const cookie = await login()
    const { sessionStamp } = JSON.parse((await send('/api/session', cookie)).data)
    const post = (route, body) => send(route, cookie, 'POST', {}, { sessionStamp, ...body })
    const prompts = []
    const models = []
    const reply = content => fetch.mock.mockImplementationOnce(async (url, options) => {
        const payload = JSON.parse(options.body)
        prompts.push(payload.messages)
        models.push(payload.model)
        if (payload.model === 'gpt-5.4-mini') {
            assert.equal(url, 'https://mock-voice-chat.invalid/v1/chat/completions')
            assert.equal(new Headers(options.headers).get('authorization'), 'Bearer mock-voice-chat-key')
        }
        const event = { choices: [{ index: 0, delta: { content }, finish_reason: 'stop' }] }
        return new Response('data: ' + JSON.stringify(event) + '\n\ndata: [DONE]\n\n',
            { headers: { 'Content-Type': 'text/event-stream' } })
    })
    assert.equal((await post('/api/memories', { action: 'settings', voiceMemory: true })).status, 200)
    reply('选蓝色的纸。')
    assert.equal((await post('/api/chat', { message: '我想折一只纸鹤。' })).status, 200)
    const route = '/api/chat/model'
    const selection = { provider: 'openai', model: 'gpt-5.4-mini' }
    const oldGrant = JSON.parse((await post('/api/voice/memory-access')).data)
    assert.equal((await post(route, selection)).status, 200)
    assert.equal(upgrade(cookie, local.origin, path + '?personal=1', oldGrant.protocol).status, 403)

    // Simulate the speech provider only. The grant, socket upgrade, text
    // model adapter, archive and history endpoint use their normal paths.
    const on = WebSocket.prototype.on
    const sendFrame = WebSocket.prototype.send
    let recognition
    const final = Promise.withResolvers()
    t.mock.method(WebSocket.prototype, 'on', function (name, handler) {
        if (name === 'message' && this.url?.includes('model=qwen3-asr')) {
            recognition = this
            Object.defineProperty(this, 'readyState', { value: WebSocket.OPEN, configurable: true })
            // The mock provider never established an actual TCP connection.
            t.mock.method(this, 'close', function () {
                delete this.readyState
                WebSocket.prototype.close.call(this)
            })
        }
        return on.call(this, name, handler)
    })
    t.mock.method(WebSocket.prototype, 'send', function (data, ...args) {
        if (this === recognition) return
        const event = JSON.parse(data)
        if (event.type === 'notice' || event.type === 'error') final.reject(new Error(event.message))
        if (event.role === 'assistant' && event.final) final.resolve(event.text)
        return sendFrame.call(this, data, ...args)
    })
    const { protocol } = JSON.parse((await post('/api/voice/memory-access')).data)
    const call = upgrade(cookie, local.origin, path + '?personal=1', protocol)
    assert.equal(call.status, 101)
    assert.equal((await post(route, { provider: '', model: '' })).status, 409)
    const emit = (type, fields = {}) => recognition.emit('message', Buffer.from(JSON.stringify({ type, ...fields })))
    emit('session.created')
    emit('session.updated')
    reply('先把蓝纸对折。')
    const item = { item_id: 'unique-utterance' }
    emit('input_audio_buffer.speech_started', item)
    emit('conversation.item.input_audio_transcription.text', { ...item, text: '未完成的转写' })
    emit('input_audio_buffer.speech_stopped', item)
    const utterance = { ...item, transcript: '接下来怎么折？' }
    emit('conversation.item.input_audio_transcription.completed', utterance)
    emit('conversation.item.input_audio_transcription.completed', utterance)
    assert.equal(await final.promise, '先把蓝纸对折。')
    assert.match(JSON.stringify(prompts[1]), /折一只纸鹤.*选蓝色的纸.*接下来怎么折/)
    const history = JSON.parse((await send('/api/chat/history', cookie)).data)
    assert.deepEqual(history.turns.map(turn => turn.source), ['text', 'text', 'voice', 'voice'])
    assert.deepEqual(history.turns.slice(-2).map(turn => turn.content), ['接下来怎么折？', '先把蓝纸对折。'])
    call.socket.destroy()
    await setImmediate()
    reply('再沿对角线折。')
    assert.equal((await post('/api/chat', { message: '然后呢？' })).status, 200)
    assert.equal(prompts.length, 3)
    assert.deepEqual(models, ['deepseek-flash', 'gpt-5.4-mini', 'gpt-5.4-mini'])
    assert.match(JSON.stringify(prompts[2]), /先把蓝纸对折.*然后呢/)
    assert.doesNotMatch(JSON.stringify(prompts), /未完成的转写/)
})

test('all web entry points including loopback refuse account administration while mobile login works', async t => {
    mockIdentity(t)
    const panel = testAccountPanel(t)
    const forSite = await dashboard(t, 'account-control-only')
    const desktop = forSite(local)
    const phone = forSite(secure)
    const wifi = forSite(lan)
    const direct = await desktop.login()
    const mobile = await phone.login()
    const plain = await wifi.login()
    const profile = async (site, cookie, headers = {}) =>
        JSON.parse((await site.send('/api/account', cookie, 'GET', headers)).data)
    const account = { name: '小禾', password: 'assistant-test-key' }
    const request = async (site, cookie, action, fields, headers = {}) => {
        const { sessionStamp } = await profile(site, cookie, headers)
        return site.send('/api/account', cookie, 'POST', headers, { sessionStamp, action, ...fields })
    }
    for (const [site, cookie, headers] of [
        [desktop, direct, {}],
        [phone, mobile, { 'x-forwarded-for': '127.0.0.1' }],
        [wifi, plain, {}],
        [desktop, direct, { forwarded: 'for=192.168.1.8' }],
        [desktop, direct, { 'x-real-ip': '192.168.1.8' }],
    ]) {
        assert.equal((await profile(site, cookie, headers)).canCreate, undefined)
        for (const action of ['list', 'create', 'reset', 'delete']) {
            assert.equal((await request(site, cookie, action, account, headers)).status, 403)
        }
    }
    assert.equal((await profile(desktop, direct)).protected, false)
    await panel({ op: 'create', ...account })
    assert.equal((await profile(phone, mobile)).locked, true)
    const extra = { name: '小满', password: 'second-test-key' }
    assert.equal((await request(phone, mobile, 'create', extra)).status, 403)
    const loggedIn = await request(phone, mobile, 'login', account)
    assert.equal(loggedIn.status, 200)
    assert.equal(JSON.parse(loggedIn.data).canCreate, undefined)
    const active = loggedIn.headers['set-cookie'].split(';')[0]
    assert.equal((await request(phone, active, 'create', extra)).status, 403)
    assert.equal((await request(phone, active, 'changePassword', {
        oldPassword: account.password, password: 'changed-test-key',
    })).status, 200)
    const { owner, version } = (await panel()).accounts[0]
    await panel({ op: 'delete', owner, version })
    const empty = await profile(desktop, direct)
    assert.ok(empty.locked && empty.protected && empty.setupRequired)
    await panel({ op: 'create', ...extra })
    assert.equal((await profile(desktop, direct)).setupRequired, false)
    assert.equal((await request(desktop, direct, 'login', extra)).status, 200)
})

test('personal voice grants follow the active assistant account on a shared HA login', { timeout: 10000 }, async t => {
    mockIdentity(t)
    const panel = testAccountPanel(t)
    const { send, login, upgrade } = (await dashboard(t, 'account-voice'))(local)
    const first = { name: '小禾', password: 'voice-test-one' }
    const second = { name: '小满', password: 'voice-test-two' }
    const post = async (cookie, url, body) => {
        const { sessionStamp } = JSON.parse((await send('/api/session', cookie)).data)
        return send(url, cookie, 'POST', {}, { ...body, sessionStamp })
    }
    const switchAccount = async (cookie, action, credentials) => {
        const result = await post(cookie, '/api/account', { action, ...credentials })
        assert.equal(result.status, 200)
        return [result.headers['set-cookie']].flat().find(value => value.startsWith('household_session=')).split(';')[0]
    }
    const enable = async (cookie, voiceMemory) => {
        const result = await post(cookie, '/api/memories', { action: 'settings', voiceMemory })
        assert.equal(result.status, 200)
    }
    const grant = async (cookie, expected = 200) => {
        const result = await post(cookie, '/api/voice/memory-access', {})
        assert.equal(result.status, expected)
        return JSON.parse(result.data).protocol
    }
    const current = await login()
    await send('/api/account', current)
    await panel({ op: 'create', ...first })
    const original = await switchAccount(current, 'login', first)
    await enable(original, true)
    const oldGrant = await grant(original)
    await panel({ op: 'create', ...second })
    const phone = await switchAccount(original, 'login', second)
    const connect = protocol => upgrade(phone, local.origin, path + '?personal=1', protocol)
    assert.equal(connect(oldGrant).status, 403)
    await grant(phone, 403)
    await enable(phone, true)
    const fresh = await grant(phone)
    const tablet = await switchAccount(await login(), 'login', first)
    await enable(tablet, false)
    const active = connect(fresh)
    assert.equal(active.status, 101)
    const { owner, version } = (await panel()).accounts.find(row => row.name === second.name)
    await panel({ op: 'reset', owner, version, password: 'reset-from-pc' })
    await grant(phone, 423)
    await setImmediate()
    assert.ok(active.socket.destroyed || active.writes.some(chunk => chunk[0] === 0x88))
    await grant(tablet, 403)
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

test('TTS previews serve the official WAV samples and support browser range requests', async t => {
    const { login, send, samples, fetch } = (await dashboard(t, 'Sunny'))(local)
    const cookie = await login()
    assert.equal(JSON.parse((await send('/api/session', cookie)).data).omniDefaultVoice, 'Sunny')
    const url = preview + '?voice=Sunny'
    const full = await send(url, cookie)
    assert.equal(full.status, 200)
    assert.equal(full.headers['content-type'], 'audio/wav')
    assert.deepEqual(full.data, sample)
    assert.equal(samples[0].url, 'https://help-static-aliyun-doc.aliyuncs.com/file-manage-files/zh-CN/20250910/jtrktt/Sunny.wav')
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

    const retryUrl = preview + '?voice=Cherry'
    fetch.mock.mockImplementationOnce(async () => new Response(null, { status: 503 }))
    assert.equal((await send(retryUrl, cookie)).status, 502)
    fetch.mock.mockImplementationOnce(async () => new Response('not WAV', { headers: { 'Content-Type': 'audio/wav' } }))
    assert.equal((await send(retryUrl, cookie)).status, 502)
    const retry = await send(retryUrl, cookie)
    assert.equal(retry.status, 200)
    assert.deepEqual(retry.data, sample)
    assert.equal(samples.length, 2)
})

test('unsupported default voice identifiers fall back to Cherry without exposing the stale value', async t => {
    const privateId = 'private-voice-123'
    const { login, send, upgrade } = (await dashboard(t, privateId))(local)
    const cookie = await login()
    const session = await send('/api/session', cookie)
    assert.equal(JSON.parse(session.data).omniDefaultVoice, 'Cherry')
    assert.ok(!session.data.includes(privateId))
    assert.equal(upgrade(cookie, local.origin, path + '?voice=' + privateId).status, 404)
    assert.equal((await send(preview + '?voice=' + privateId, cookie)).status, 404)
})
