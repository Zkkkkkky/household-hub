import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { PassThrough, Readable } from 'node:stream'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import sharp from 'sharp'
import { maxImageBytes } from '../aliyun-omni.mjs'
import { createMemoryStore } from '../memory-store.mjs'
import { deviceNameKey } from './names.mjs'
import { createTplinkCamera } from './tplink-camera.mjs'

const session = (sessionStamp = 'first', site = { secure: true }) => ({
    sessionStamp, site, isBound: () => true, idleUntil: Date.now() + 30_000, mustEndAt: Date.now() + 60_000,
})
const packet = Buffer.concat([
    Buffer.from('--frame\r\nContent-Type: image/jpeg\r\nContent-Length: 4\r\n\r\n'),
    Buffer.from([0xff, 0xd8, 0xff, 0xd9, 13, 10]),
])

function fixture(t, options = {}) {
    const children = []
    const provider = {
        version: () => 'v1',
        async stream(channel, version) {
            const child = Object.assign(new EventEmitter(), {
                channel, version, stdout: new PassThrough(), killed: false,
                kill() { this.killed = true; this.stdout.end() },
            })
            children.push(child)
            return child
        },
    }
    const service = createTplinkCamera({ provider, ...options })
    t.after(() => service.close())
    async function request(actor, path, { data, headers, method, input, observe } = {}) {
        const req = input ?? Readable.from(data ? [Buffer.from(JSON.stringify(data))] : [])
        req.method = method ?? (data ? 'POST' : 'GET')
        req.headers = { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin',
            'x-dashboard-session': actor?.sessionStamp, ...headers }
        const res = Object.assign(new EventEmitter(), {
            output: Buffer.alloc(0),
            writeHead(status, fields) { this.status = status; this.headers = fields; this.headersSent = true },
            write(chunk) { this.output = Buffer.concat([this.output, Buffer.from(chunk)]) },
            end(chunk) { if (chunk) this.write(chunk); this.ended = true },
            disconnect() { this.destroyed = true; this.emit('close') },
        })
        observe?.(res)
        await service.route(req, res, actor, new URL('/api/direct/tplink/' + path, 'https://home.invalid'))
        return res
    }
    const play = (actor, channel = 1, options) => request(actor, channel + '/live.mjpeg', options)
    const move = (actor, action, options) => request(actor, 'ptz', {
        data: { action, sessionStamp: actor.sessionStamp }, ...options,
    })
    return { service, provider, children, request, play, move }
}

test('local PTZ reads capabilities, sends only discrete actions and never returns provider details', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 })
    const { provider, children, request, move } = fixture(t)
    const actor = session('local', { setup: true })
    const actions = []
    provider.ptz = async (action, version, signal) => {
        actions.push([action, version, signal.aborted])
        return action === 'status' ? { supported: true, method: 'relative', axes: ['pan', 'tilt'], token: 'private' }
            : { ok: true, url: 'private' }
    }
    const capabilities = await request(actor, 'ptz')
    assert.equal(capabilities.status, 200)
    assert.deepEqual(JSON.parse(capabilities.output), { supported: true, method: 'relative', axes: ['pan', 'tilt'] })
    const steps = ['left', 'right', 'up', 'down', 'stop']
    for (const action of steps) {
        const res = await move(actor, action)
        assert.equal(res.status, 200)
        assert.deepEqual(JSON.parse(res.output), { ok: true })
        if (action !== 'stop') assert.equal((await move(actor, action)).status, 429)
        t.mock.timers.tick(300)
    }
    assert.deepEqual(actions, ['status', ...steps].map(action => [action, 'v1', false]))
    provider.ptz = async () => ({ supported: true, method: 'continuous', axes: ['pan', 'tilt'] })
    assert.equal((await request(actor, 'ptz')).status, 503)
    assert.equal(children.length, 0)
})

test('disabled, expired, remote, cross-site, stale or malformed PTZ requests never reach the device', async t => {
    const actor = session()
    const disabled = fixture(t, { ptz: false })
    disabled.provider.ptz = t.mock.fn()
    assert.equal((await disabled.request(actor, 'ptz')).status, 403)
    assert.equal((await disabled.move(actor, 'left')).status, 403)
    assert.equal(disabled.provider.ptz.mock.callCount(), 0)
    assert.deepEqual(disabled.service.describe(actor), { tplinkCamera: true })
    const { provider, request, move } = fixture(t)
    provider.ptz = t.mock.fn()
    await assert.rejects(request(null, 'ptz'), { status: 401 })
    await assert.rejects(move({ ...actor, ended: true }, 'up'), { status: 401 })
    for (const site of [{ remote: true, secure: true }, { secure: false }]) {
        const other = session('other', site)
        assert.equal((await request(other, 'ptz')).status, 403)
        assert.equal((await move(other, 'down')).status, 403)
    }
    for (const headers of [
        { 'sec-fetch-site': 'same-site' }, { 'sec-fetch-site': undefined }, { origin: 'https://foreign.invalid' },
        { 'x-dashboard-session': 'old' }, { 'x-dashboard-session': undefined },
    ]) {
        assert.equal((await request(actor, 'ptz', { headers })).status, 403)
        assert.equal((await move(actor, 'right', { headers })).status, 403)
    }
    assert.equal((await request(actor, 'ptz?action=up')).status, 403)
    assert.equal((await request(actor, 'ptz', { method: 'PUT' })).status, 405)
    for (const data of [{ action: 'status' }, { action: 'left', speed: 1 }, { action: 'zoom' }, { action: 'up', sessionStamp: 'old' }]) {
        assert.equal((await request(actor, 'ptz', { data: { sessionStamp: actor.sessionStamp, ...data } })).status, 400)
    }
    await assert.rejects(move(actor, 'left', { headers: { 'content-type': 'text/plain' } }), { status: 415 })
    provider.version = () => null
    assert.equal((await move(actor, 'left')).status, 404)
    assert.equal(provider.ptz.mock.callCount(), 0)
})

test('stop preempts a pending step and discards slow request bodies across logins without queuing', async t => {
    const { provider, move } = fixture(t)
    const one = session(), two = session('second')
    const step = Promise.withResolvers(), stop = Promise.withResolvers()
    provider.ptz = t.mock.fn(action => (action === 'stop' ? stop : step).promise)
    const slowBody = new PassThrough()
    const slow = move(one, 'left', { input: slowBody })
    const first = move(one, 'up')
    await setImmediate()
    assert.equal((await move(two, 'right')).status, 429)
    const stopping = move(two, 'stop')
    await setImmediate()
    assert.equal(provider.ptz.mock.calls[0].arguments[2].aborted, true)
    assert.equal((await move(two, 'stop')).status, 429)
    stop.resolve({ ok: true })
    assert.equal((await stopping).status, 200)
    step.resolve({ ok: true })
    assert.equal((await first).status, 409)
    slowBody.end(JSON.stringify({ sessionStamp: one.sessionStamp, action: 'left' }))
    assert.equal((await slow).status, 409)
    assert.deepEqual(provider.ptz.mock.calls.map(call => call.arguments[0]), ['up', 'stop'])
})

test('PTZ cancellation, disconnect, expiry, replacement and shutdown discard late replies', async t => {
    t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 1_000_000 })
    for (const reason of ['logout', 'disconnect', 'expired', 'replacement', 'timeout', 'shutdown']) {
        const { service, provider, move } = fixture(t)
        const actor = session()
        const pending = Promise.withResolvers()
        provider.ptz = t.mock.fn(() => pending.promise)
        let response
        const command = move(actor, 'left', { observe: res => { response = res } })
        await setImmediate()
        if (reason === 'logout') service.cancel(actor)
        if (reason === 'disconnect') response.disconnect()
        if (reason === 'expired') actor.mustEndAt = Date.now()
        if (reason === 'replacement') provider.version = () => 'v2'
        if (reason === 'shutdown') service.close()
        t.mock.timers.tick(reason === 'timeout' ? 30_001 : 151)
        assert.equal(provider.ptz.mock.calls[0].arguments[2].aborted, true, reason)
        pending.resolve({ ok: true })
        assert.equal((await command).status, reason === 'disconnect' ? undefined : reason === 'timeout' ? 504 : 409)
    }
})

test('a PTZ action cannot switch cameras or logins while receiving its body', async t => {
    const { provider, move } = fixture(t)
    provider.ptz = t.mock.fn()
    const actor = session()
    const payload = JSON.stringify({ action: 'up', sessionStamp: actor.sessionStamp })
    const original = new PassThrough()
    const first = move(actor, 'up', { input: original })
    provider.version = () => 'v2'
    original.end(payload)
    assert.equal((await first).status, 409)
    const changed = new PassThrough()
    const second = move(actor, 'up', { input: changed })
    actor.sessionStamp = 'changed'
    changed.end(JSON.stringify({ action: 'up', sessionStamp: actor.sessionStamp }))
    assert.equal((await second).status, 409)
    assert.equal(provider.ptz.mock.callCount(), 0)
})

test('PTZ errors and unsupported profiles do not expose raw credentials or invalidate login', async t => {
    const { request, provider } = fixture(t)
    const actor = session()
    provider.ptz = async () => ({ supported: false, detail: 'private' })
    assert.deepEqual(JSON.parse((await request(actor, 'ptz')).output), { supported: false })
    for (const [code, status] of [['auth', 502], ['timeout', 504], ['offline', 503], ['private', 503]]) {
        provider.ptz = async () => { throw Object.assign(new Error('private'), { code }) }
        const response = await request(actor, 'ptz')
        assert.equal(response.status, status)
        assert.doesNotMatch(response.output.toString(), /private/)
    }
})

test('agent PTZ uses a current local session, captured configuration and only safe response fields', async t => {
    const { provider, service } = fixture(t)
    const actor = session()
    const options = { version: service.authorization(actor), stamp: actor.sessionStamp }
    provider.ptz = t.mock.fn(async action => action === 'status'
        ? { supported: true, method: 'relative', axes: ['pan', 'tilt'], token: 'secret' }
        : { ok: true, serialNumber: 'secret' })
    await assert.rejects(service.ptz(null, 'left', options), { status: 401 })
    await assert.rejects(service.ptz({ ...actor, ended: true }, 'left', options), { status: 401 })
    for (const site of [{ secure: false }, { secure: true, remote: true }]) {
        await assert.rejects(service.ptz({ ...actor, site }, 'right', options), { status: 403 })
    }
    const disabled = fixture(t, { ptz: false })
    disabled.provider.ptz = provider.ptz
    await assert.rejects(disabled.service.ptz(actor, 'up', options), { status: 403 })
    await assert.rejects(service.ptz(actor, 'zoom', options), { status: 400 })
    await assert.rejects(service.ptz(actor, 'left', { ...options, signal: AbortSignal.abort() }), { status: 409 })
    for (const invalid of [undefined, {}, { ...options, version: 'other' }, { ...options, stamp: 'old' }]) {
        await assert.rejects(service.ptz(actor, 'up', invalid), { status: 409 })
    }
    assert.equal(provider.ptz.mock.callCount(), 0)
    assert.deepEqual(await service.ptz(actor, 'status', options),
        { supported: true, method: 'relative', axes: ['pan', 'tilt'] })
    assert.deepEqual(await service.ptz(actor, 'down', options), { ok: true })
    assert.deepEqual(provider.ptz.mock.calls.map(c => c.arguments.slice(0, 2)), [['status', 'v1'], ['down', 'v1']])
    provider.ptz = async () => { throw Object.assign(new Error('secret'), { code: 'auth' }) }
    await assert.rejects(service.ptz(actor, 'status', options), error => error.status === 502 && !/secret/.test(error.message))
    provider.version = () => null
    await assert.rejects(service.ptz(actor, 'status', { ...options, version: null }), { status: 409 })
})

test('agent and dashboard share PTZ exclusivity, rate limits and stop priority in both directions', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 })
    for (const agentMoves of [true, false]) {
        const { service, provider, move } = fixture(t)
        const local = session('loopback', { setup: true })
        const browser = session('https')
        const agent = action => service.ptz(local, action, { version: 'v1', stamp: local.sessionStamp })
        const pending = Promise.withResolvers()
        const generation = service.ptzGeneration()
        assert.equal(generation, 0)
        provider.ptz = t.mock.fn(action => action === 'stop' ? { ok: true } : pending.promise)
        const step = agentMoves ? agent('up') : move(browser, 'right')
        await setImmediate()
        if (agentMoves) {
            assert.equal((await move(browser, 'left')).status, 429)
            assert.equal((await move(browser, 'stop')).status, 200)
        } else {
            await assert.rejects(agent('up'), { status: 429 })
            assert.deepEqual(await agent('stop'), { ok: true })
        }
        assert.equal(service.ptzGeneration(), generation + 1)
        assert.equal(provider.ptz.mock.calls[0].arguments[2].aborted, true)
        pending.resolve({ ok: true })
        if (agentMoves) await assert.rejects(step, { status: 409 })
        else assert.equal((await step).status, 409)
        await assert.rejects(agent('up'), { status: 429 })
        assert.equal((await move(browser, 'up')).status, 429)
        assert.equal(provider.ptz.mock.callCount(), 2)
        t.mock.timers.tick(300)
        assert.deepEqual(await agent('up'), { ok: true })
    }
})

test('agent cancellation, session replacement and shutdown prevent late success', async t => {
    t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 1_000_000 })
    for (const reason of ['external', 'stamp', 'expiry', 'camera', 'cancel', 'close']) {
        const { provider, service } = fixture(t)
        const actor = session()
        const abort = new AbortController()
        const pending = Promise.withResolvers()
        provider.ptz = t.mock.fn(() => pending.promise)
        const step = service.ptz(actor, 'up', { version: 'v1', stamp: actor.sessionStamp, signal: abort.signal })
        if (reason === 'external') abort.abort(new Error('secret'))
        if (reason === 'stamp') actor.sessionStamp = 'different'
        if (reason === 'expiry') actor.mustEndAt = Date.now()
        if (reason === 'camera') provider.version = () => 'v2'
        if (reason === 'cancel') service.cancel(actor)
        if (reason === 'close') service.close()
        t.mock.timers.tick(151)
        assert.equal(provider.ptz.mock.calls[0].arguments[2].aborted, true, reason)
        pending.resolve({ ok: true })
        await assert.rejects(step, error => error.status === 409 && !/secret/.test(error.message))
    }
})

test('a local HTTPS or loopback login can play immediately, without a background stream or extra credential', async t => {
    const { service, provider, children, play } = fixture(t)
    assert.deepEqual(service.describe(null), {})
    for (const actor of [session(), session('loopback', { setup: true })]) {
        assert.deepEqual(service.describe(actor), { tplinkCamera: true })
        assert.equal(service.authorization(actor), 'v1')
        assert.equal(children.length, 0)
    }
    const first = await play(session())
    const second = await play(session('loopback', { setup: true }), 2)
    for (const child of children) child.stdout.write(packet)
    await setImmediate()
    assert.deepEqual(first.output, packet)
    assert.deepEqual(second.output, packet)
    provider.version = () => null
    const actor = session()
    assert.deepEqual(service.describe(actor), {})
    assert.equal(service.authorization(actor), null)
    assert.equal((await play(actor)).status, 404)
    await assert.rejects(service.capture(actor, new AbortController().signal), { status: 403 })
    assert.equal(children.length, 2)
})

test('a remote login needs its own explicit pairing grant and loses both feeds on revocation without interrupting local playback', async t => {
    const store = createMemoryStore(':memory:')
    t.after(() => store.close())
    const { accounts, deviceAccess } = store
    const owner = 'member:' + 'a'.repeat(64)
    accounts.rememberMember(owner, '测试')
    const assistant = await accounts.provision(owner, { name: '账号一', password: 'test-only-password' })
    const other = await accounts.provision(owner, { name: '账号二', password: 'test-only-password' })
    const accessFor = actor => deviceAccess.forOwner(accounts.resolve(actor)?.owner, actor.site.remote ? 'remote' : 'home')
    const { service, provider, play, children } = fixture(t, { accessFor })
    const remote = { ...session('remote', { secure: true, remote: true }), owner, assistant }
    const home = { ...session('home'), owner, assistant }
    const id = deviceNameKey('tplink', 'v1')
    const capabilities = ['visible', 'preview']
    const grant = (revision, value) => deviceAccess.save(assistant.owner, 'remote', revision, { [id]: value },
        [{ id, capabilities, directCamera: true }])
    assert.equal(service.previewAuthorization(remote), null)
    assert.equal((await play(remote)).status, 403)
    grant(0, capabilities)
    assert.equal(service.authorization(remote), null)
    assert.equal(service.previewAuthorization(remote), 'v1')
    for (const actor of [{ ...remote, assistant: other }, { ...remote, assistant: null }]) {
        assert.equal(service.previewAuthorization(actor), null)
        assert.equal((await play(actor)).status, 403)
    }
    const local = await play(home)
    const pair = [await play(remote), await play(remote, 2)]
    assert.equal(children.length, 2)
    for (const child of children) child.stdout.write(packet)
    await setImmediate()
    for (const response of pair) assert.deepEqual(response.output, packet)
    grant(1, [])
    for (const child of children) child.stdout.write(packet)
    await setImmediate()
    for (const response of pair) {
        assert.equal(response.ended, true)
        assert.deepEqual(response.output, packet)
    }
    assert.deepEqual(local.output, Buffer.concat([packet, packet]))
    assert.equal(children[1].killed, true)
    assert.equal(service.previewAuthorization(remote), null)
    grant(2, capabilities)
    service.cancel(remote)
    assert.equal(service.previewAuthorization(remote), null)
    remote.sessionStamp = 'refreshed'
    assert.equal(service.previewAuthorization(remote), 'v1')
    provider.version = () => 'v2'
    assert.equal(service.previewAuthorization(remote), null)
})

test('a remote preview requires HTTPS and the exact same-origin stamped GET and never enables PTZ or capture', async t => {
    const { service, provider, request, move, play, children } = fixture(t, { accessFor: () => ({ allows: () => true }) })
    const origin = 'https://home.invalid'
    const actor = session('remote', { secure: true, remote: true, origin })
    provider.ptz = t.mock.fn()
    assert.equal((await play({ ...actor, site: { remote: true, setup: true } })).status, 403)
    for (const path of ['0/live.mjpeg', '3/live.mjpeg', '1/live.mjpeg?name=test', '1/live.mjpeg?', 'activity', 'ptz']) {
        assert.equal((await request(actor, path)).status, 403)
    }
    for (const headers of [{ 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-site': undefined }, { 'sec-fetch-site': 'none' },
        { origin: 'https://other.invalid' }, { 'x-dashboard-session': 'old' }, { 'x-dashboard-session': undefined }]) {
        assert.equal((await play(actor, 1, { headers })).status, 403)
    }
    for (const method of ['POST', 'HEAD', 'PUT']) assert.equal((await play(actor, 1, { method })).status, 403)
    assert.equal((await move(actor, 'up')).status, 403)
    await assert.rejects(service.ptz(actor, 'up', { version: 'v1', stamp: 'remote' }), { status: 403 })
    await assert.rejects(service.capture(actor, new AbortController().signal), { status: 403 })
    assert.equal(children.length, 0)
    assert.equal(provider.ptz.mock.callCount(), 0)
    const stream = await play(actor, 1, { headers: { origin, 'sec-fetch-site': undefined } })
    children[0].stdout.write(packet)
    await setImmediate()
    assert.equal(stream.status, 200)
    actor.isBound = () => false
    children[0].stdout.write(packet)
    await setImmediate()
    assert.equal(stream.ended, true)
    assert.deepEqual(stream.output, packet)
})

test('local module grants independently restrict vision and control while an authorized preview continues', async t => {
    const modules = new Set(['visible', 'preview'])
    const accessFor = () => ({ allows: (source, version, name) => source === 'tplink' && version === 'v1' && modules.has(name) })
    const { service, provider, move, request, play, children } = fixture(t, { accessFor })
    const actor = session()
    provider.ptz = t.mock.fn(async () => ({ ok: true }))
    const preview = await play(actor)
    assert.equal((await move(actor, 'up')).status, 403)
    assert.equal((await request(actor, 'ptz')).status, 403)
    await assert.rejects(service.ptz(actor, 'up', { version: 'v1', stamp: actor.sessionStamp }), { status: 403 })
    await assert.rejects(service.capture(actor, new AbortController().signal), { status: 403 })
    assert.equal(provider.ptz.mock.callCount(), 0)
    modules.add('control')
    assert.equal((await move(actor, 'up')).status, 200)
    modules.add('vision')
    const job = service.capture(actor, new AbortController().signal)
    const rejected = assert.rejects(job, { status: 403 })
    modules.delete('vision')
    for (const child of children) child.stdout.write(packet)
    await rejected
    assert.equal(children.length, 2)
    assert.deepEqual(preview.output, packet)
    assert.equal(children[1].killed, true)
    modules.delete('visible')
    children[0].stdout.write(packet)
    await setImmediate()
    assert.equal(preview.ended, true)
    assert.equal(service.authorization(actor, 'control'), null)
})

test('ungranted remote, expired, malformed, cross-origin and mismatched requests cannot open a lens', async t => {
    const { service, children, play, request } = fixture(t)
    for (const site of [{ remote: true, secure: true }, { secure: false }]) {
        const user = session('blocked', site)
        assert.deepEqual(service.describe(user), {})
        assert.equal(service.authorization(user), null)
        assert.equal((await play(user)).status, 403)
        await assert.rejects(service.capture(user, new AbortController().signal), { status: 403 })
    }
    await assert.rejects(play(null), { status: 401 })
    await assert.rejects(service.capture(null, new AbortController().signal), { status: 401 })
    const actor = session()
    assert.equal((await request(actor, 'unlock', { data: { sessionStamp: actor.sessionStamp } })).status, 403)
    assert.equal((await play(actor, 1, { method: 'POST' })).status, 403)
    for (const path of ['0/live.mjpeg', '3/live.mjpeg', '1/live.mjpeg?extra=1', '1/snapshot.jpg']) {
        assert.equal((await request(actor, path)).status, 403)
    }
    for (const headers of [{ 'sec-fetch-site': 'cross-site' }, { 'x-dashboard-session': 'old' }, { 'x-dashboard-session': undefined }]) {
        assert.equal((await play(actor, 1, { headers })).status, 403)
    }
    actor.mustEndAt = Date.now() - 1
    assert.deepEqual(service.describe(actor), {})
    assert.equal(service.authorization(actor), null)
    await assert.rejects(play(actor), { status: 401 })
    assert.equal(children.length, 0)
})

test('revoked members lose access to both preview and sampling in the same session', async t => {
    const { service, children, play } = fixture(t)
    const actor = { ...session(), owner: 'member', memberAllowed: () => true }
    const preview = await play(actor)
    children[0].stdout.write(packet)
    await setImmediate()
    actor.memberAllowed = () => false
    children[0].stdout.write(packet)
    await setImmediate()
    assert.equal(preview.ended, true)
    assert.deepEqual(preview.output, packet)
    assert.equal(children[0].killed, true)
    assert.equal(service.authorization(actor), null)
    await assert.rejects(service.capture(actor, new AbortController().signal), { status: 401 })
})

test('one worker per lens, frame-boundary joins, independent cancellation and slow clients', async t => {
    const { service, children, play } = fixture(t)
    const alice = session()
    const bob = session('second')
    const a = await play(alice)
    children[0].stdout.write(packet.subarray(0, 12))
    await setImmediate()
    const b = await play(bob)
    const other = await play(alice, 2)
    assert.deepEqual(children.map(child => child.channel), [1, 2])
    children[0].stdout.write(packet.subarray(12))
    await setImmediate()
    for (const res of [a, b]) {
        assert.equal(res.status, 200)
        assert.equal(res.headers['Cache-Control'], 'no-store')
        assert.equal(res.headers['Cross-Origin-Resource-Policy'], 'same-origin')
        assert.equal(res.headers['Content-Type'], 'multipart/x-mixed-replace; boundary=frame')
        assert.deepEqual(res.output, packet)
    }
    assert.equal(other.output.length, 0)
    b.writableNeedDrain = true
    children[0].stdout.write(packet)
    children[1].stdout.write(packet)
    await setImmediate()
    assert.deepEqual(a.output, Buffer.concat([packet, packet]))
    assert.deepEqual(b.output, packet)
    assert.deepEqual(other.output, packet)
    service.cancel(alice)
    assert.equal(a.ended, true)
    assert.equal(other.ended, true)
    assert.equal((await play(alice)).status, 403)
    assert.equal(children[1].killed, true)
    assert.equal(children[0].killed, false)
    b.writableNeedDrain = false
    children[0].stdout.write(packet)
    await setImmediate()
    assert.deepEqual(b.output, Buffer.concat([packet, packet]))
    b.disconnect()
    assert.equal(children[0].killed, true)
})

test('camera replacement stops the old stream and the next request uses the new version', async t => {
    const { service, provider, children, play } = fixture(t)
    const actor = session()
    const before = await play(actor)
    children[0].stdout.write(packet)
    await setImmediate()
    provider.version = () => 'v2'
    assert.deepEqual(service.describe(actor), { tplinkCamera: true })
    assert.equal(service.authorization(actor), 'v2')
    children[0].stdout.write(packet)
    await setImmediate()
    assert.deepEqual(before.output, packet)
    assert.equal(before.ended, true)
    assert.equal(children[0].killed, true)
    const fresh = await play(actor)
    assert.equal(children[1].version, 'v2')
    service.close()
    assert.equal(fresh.status, 503)
    assert.equal(children[1].killed, true)
    assert.deepEqual(service.describe(actor), {})
})

test('disconnect during startup kills a late worker without closing its replacement', async t => {
    const { provider, children, play } = fixture(t)
    const actor = session()
    const start = provider.stream
    const gate = Promise.withResolvers()
    provider.stream = async (...args) => { await gate.promise; return start(...args) }
    const first = await play(actor)
    first.disconnect()
    provider.stream = start
    const replacement = await play(actor)
    gate.resolve()
    await setImmediate()
    assert.deepEqual(children.map(c => c.killed), [false, true])
    children[0].stdout.write(packet)
    await setImmediate()
    assert.deepEqual(replacement.output, packet)
})

test('expiry removes only its own viewer and a stalled decoder times out even with no more frames', async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000_000 })
    const { children, play } = fixture(t)
    const first = session()
    first.mustEndAt = Date.now() + 500
    const second = session('second')
    const a = await play(first)
    const b = await play(second)
    children[0].stdout.write(packet)
    await setImmediate()
    t.mock.timers.tick(501)
    assert.equal(a.ended, true)
    assert.equal(children[0].killed, false)
    t.mock.timers.tick(15_000)
    assert.equal(b.ended, true)
    assert.equal(children[0].killed, true)
})

test('decoder startup errors are sanitized and leave the channel available for a retry', async t => {
    const { provider, play, children } = fixture(t)
    const actor = session()
    const start = provider.stream
    provider.stream = async () => { throw new Error('private-connection-details') }
    const res = await play(actor)
    await setImmediate()
    assert.equal(res.status, 503)
    assert.doesNotMatch(res.output.toString(), /private-connection-details/)
    provider.stream = start
    const retry = await play(actor)
    children[0].stdout.write(packet)
    await setImmediate()
    assert.deepEqual(retry.output, packet)
})

async function solid(background) {
    return sharp({ create: { width: 160, height: 90, channels: 3, background } }).jpeg().toBuffer()
}

async function frame(worker, bytes) {
    worker.stdout.write(Buffer.concat([
        Buffer.from('--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ' + bytes.length + '\r\n\r\n'),
        bytes, Buffer.from('\r\n'),
    ]))
    await setImmediate()
}

async function colors({ jpeg, channels }) {
    assert.ok(jpeg.length <= maxImageBytes)
    const { info, data } = await sharp(jpeg).raw().toBuffer({ resolveWithObject: true })
    assert.equal(info.width * 9, info.height * 8 * channels.length)
    const result = []
    for (const y of [info.height / 4, info.height * 3 / 4]) {
        for (let i = 0; i < channels.length; i++) {
            const x = info.width * (i + 0.5) / channels.length
            const offset = (y * info.width + x) * 3
            result.push([...data.subarray(offset, offset + 3)].map(v => Math.round(v / 255)).join(''))
        }
    }
    return result
}

test('fresh observations share preview workers, align both columns and sample again one second later', async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000_000 })
    const { service, children, play } = fixture(t)
    const actor = session()
    const [white, red, green, blue, yellow] = await Promise.all(['white', 'red', 'lime', 'blue', 'yellow'].map(solid))
    const preview = await play(actor)
    await frame(children[0], white)
    const capture = service.capture(actor, new AbortController().signal)
    assert.deepEqual(children.map(c => c.channel), [1, 2])
    await frame(children[0], white)
    t.mock.timers.tick(1200)
    await frame(children[0], red)
    await frame(children[1], green)
    t.mock.timers.tick(900)
    await frame(children[0], white)
    await frame(children[1], white)
    t.mock.timers.tick(100)
    await frame(children[1], yellow)
    await frame(children[0], blue)
    const result = await capture
    assert.deepEqual(result.channels, [1, 2])
    assert.deepEqual(await colors(result), ['100', '010', '001', '110'])
    assert.deepEqual(children.map(c => c.killed), [false, true])
    const before = preview.output.length
    await frame(children[0], red)
    assert.ok(preview.output.length > before)
    preview.disconnect()
    assert.equal(children[0].killed, true)
})

test('a single surviving lens is labelled by its channel, missing temporal samples remain black', async t => {
    const { service, children } = fixture(t)
    const actor = session()
    const capture = service.capture(actor, new AbortController().signal)
    await frame(children[0], Buffer.from([0xff, 0xd8, 0xff, 0xd9]))
    await frame(children[1], await solid('blue'))
    for (const child of children) child.stdout.end()
    const result = await capture
    assert.deepEqual(result.channels, [2])
    assert.deepEqual(await colors(result), ['001', '000'])
    assert.ok(children.every(c => c.killed))
})

test('a stalled lens has a bounded wait and busy imagery is re-encoded under the model budget', async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000_000 })
    const { service, children } = fixture(t)
    const actor = session()
    const image = await sharp(randomBytes(640 * 360 * 3), { raw: { width: 640, height: 360, channels: 3 } })
        .withMetadata().jpeg({ quality: 99 }).toBuffer()
    assert.ok(image.length > maxImageBytes)
    const capture = service.capture(actor, new AbortController().signal)
    await frame(children[0], image)
    t.mock.timers.tick(4000)
    t.mock.timers.tick(1001)
    await frame(children[0], image)
    const result = await capture
    assert.deepEqual(result.channels, [1])
    assert.ok(result.jpeg.length <= maxImageBytes)
    assert.equal((await sharp(result.jpeg).metadata()).exif, undefined)
    assert.ok(children.every(c => c.killed))
})

test('sampling requires a current local session, can be cancelled independently and stops on camera replacement', async t => {
    const { service, children, play, provider } = fixture(t)
    const actor = session()
    const active = new AbortController()
    assert.equal(service.authorization(actor), 'v1')
    await assert.rejects(service.capture(actor, AbortSignal.abort()), { name: 'AbortError' })
    actor.site.remote = true
    await assert.rejects(service.capture(actor, active.signal), { status: 403 })
    delete actor.site.remote
    assert.equal(children.length, 0)
    const preview = await play(actor, 1)
    const capture = service.capture(actor, active.signal)
    const image = await solid('red')
    await frame(children[0], image)
    active.abort()
    await assert.rejects(capture, { name: 'AbortError' })
    assert.deepEqual(children.map(c => c.killed), [false, true])
    assert.equal(preview.ended, undefined)
    const next = service.capture(actor, new AbortController().signal)
    await frame(children[0], image)
    service.cancel(actor)
    await assert.rejects(next, { status: 403 })
    assert.equal(service.authorization(actor), null)
    await assert.rejects(service.capture(actor, new AbortController().signal), { status: 403 })
    const fresh = session('another')
    const last = service.capture(fresh, new AbortController().signal)
    await frame(children.at(-2), image)
    provider.version = () => 'v2'
    children.at(-2).stdout.end()
    children.at(-1).stdout.end()
    await assert.rejects(last, { status: 403 })
    assert.equal(service.authorization(fresh), 'v2')
    assert.ok(children.every(c => c.killed))
})

test('expired sessions and empty decoders never yield a collage', async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000_000 })
    const { service, children } = fixture(t)
    const actor = session()
    const failed = service.capture(actor, new AbortController().signal)
    t.mock.timers.tick(15_001)
    await assert.rejects(failed, { status: 503 })
    actor.mustEndAt = Date.now() + 500
    const expired = service.capture(actor, new AbortController().signal)
    await frame(children.at(-1), await solid('red'))
    t.mock.timers.tick(501)
    await assert.rejects(expired, { status: 401 })
    assert.ok(children.every(c => c.killed))
})
