import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough, Readable } from 'node:stream'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { createKudoudingCamera } from './kudouding-camera.mjs'
import { withoutBackupVideo } from './kudouding-binding.mjs'

const origin = 'https://home.invalid'
const original = '/api/direct/kudouding/original.mp4'
const smooth = '/api/direct/kudouding/live.mjpeg'
const video = { 'sec-fetch-site': 'same-origin', 'sec-fetch-dest': 'video' }
const actor = () => ({ sessionStamp: 'current', mustEndAt: Date.now() + 60_000, allowed: true,
    site: { origin, secure: true }, idleUntil: Date.now() + 60_000, isBound: () => true })

function fixture(t, { ptz = true, command, accessFor } = {}) {
    const children = []
    const provider = {
        version: () => 'paired',
        ptz: command,
        async stream(channel, version, mode = 'smooth') {
            assert.equal(channel, 1)
            assert.equal(version, 'paired')
            const stdout = new PassThrough()
            const child = Object.assign(new EventEmitter(), { stdout, mode, kill: t.mock.fn(() => stdout.end()) })
            children.push(child)
            return child
        },
    }
    const camera = createKudoudingCamera({ provider, ptz, accessFor, memberAllowed: session => session.allowed })
    t.after(camera.close)
    function play(session, path = original, headers = video, method = 'GET') {
        const res = Object.assign(new EventEmitter(), {
            output: [], write(bytes) { this.output.push(Buffer.from(bytes)); return true },
            writeHead(code, fields) { this.status = code; this.headers = fields; this.headersSent = true },
            end() { this.writableEnded = true },
        })
        res.done = camera.route({ headers, method, url: path }, res, session, new URL(path, origin))
        return res
    }
    return { provider, camera, children, play }
}

function controls(t, { ptz = true, execute, accessFor } = {}) {
    const command = t.mock.fn(execute ?? (async action => action === 'status'
        ? { supported: true, method: 'continuous', axes: ['pan', 'tilt'], token: 'private' }
        : { ok: true, url: 'private' }))
    const service = fixture(t, { ptz, command, accessFor })
    async function request(session, action, { headers, method, fields, query = '', input } = {}) {
        const data = action && { action, sessionStamp: session?.sessionStamp, ...fields }
        const req = input ?? Readable.from(data ? [Buffer.from(JSON.stringify(data))] : [])
        req.method = method ?? (data ? 'POST' : 'GET')
        req.headers = { 'sec-fetch-site': 'same-origin', 'x-dashboard-session': session?.sessionStamp,
            'content-type': 'application/json', ...(data && { origin }), ...headers }
        const res = Object.assign(new EventEmitter(), {
            writeHead(status) { this.status = status },
            end(body) { this.data = JSON.parse(body) },
        })
        await service.camera.route(req, res, session, new URL('/api/direct/kudouding/ptz' + query, origin))
        return { status: res.status, data: res.data }
    }
    return { ...service, command, request }
}

test('酷豆丁 PTZ GET only reads capabilities and POST accepts rate-limited steps without starting video', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 })
    const { command, children, request } = controls(t)
    const user = actor()
    assert.deepEqual(await request(user), {
        status: 200, data: { supported: true, method: 'continuous', axes: ['pan', 'tilt'] },
    })
    const actions = ['up', 'left', 'right', 'down', 'stop']
    for (const action of actions) {
        assert.deepEqual(await request(user, action), { status: 200, data: { ok: true } })
        if (action !== 'stop') assert.equal((await request(user, action)).status, 429)
        t.mock.timers.tick(300)
    }
    assert.deepEqual(command.mock.calls.map(call => call.arguments.slice(0, 2)),
        ['status', ...actions].map(action => [action, 'paired']))
    command.mock.mockImplementation(async () => ({ supported: true, method: 'relative', axes: ['pan', 'tilt'] }))
    assert.equal((await request(user)).status, 503)
    assert.equal(children.length, 0)
})

test('酷豆丁 PTZ rejects unauthorized and malformed requests before contacting the camera', async t => {
    const { request, command, provider, camera } = controls(t)
    const user = actor()
    await assert.rejects(request(null), { status: 401 })
    await assert.rejects(request({ ...user, ended: true }, 'up'), { status: 401 })
    for (const denied of [{ ...user, allowed: false }, { ...user, site: { origin, secure: true, remote: true } },
        { ...user, site: { origin, secure: false } }]) {
        assert.equal((await request(denied)).status, 403)
        assert.equal((await request(denied, 'stop')).status, 403)
        await assert.rejects(camera.ptz(denied, 'left'), { status: 403 })
    }
    for (const headers of [{ 'sec-fetch-site': 'cross-site' }, { origin: 'https://other.invalid' },
        { 'sec-fetch-site': undefined, origin: undefined }, { 'x-dashboard-session': 'previous' }]) {
        assert.equal((await request(user, undefined, { headers })).status, 403)
        assert.equal((await request(user, 'right', { headers })).status, 403)
    }
    assert.equal((await request(user, undefined, { query: '?action=up' })).status, 403)
    assert.equal((await request(user, undefined, { method: 'PUT' })).status, 405)
    for (const fields of [{ action: 'zoom' }, { action: 'status' }, { speed: 1 }, { duration: 2 }, { camera: 'tplink' },
        { sessionStamp: 'old' }]) {
        assert.equal((await request(user, 'left', { fields })).status, 400)
    }
    await assert.rejects(request(user, 'up', { headers: { 'content-type': 'text/plain' } }), { status: 415 })
    provider.version = () => null
    assert.equal((await request(user, 'up')).status, 403)
    assert.equal(command.mock.callCount(), 0)
})

test('disabling 酷豆丁 PTZ preserves the video grant and hides controls from both dashboard and agent', async t => {
    const { command, camera, request } = controls(t, { ptz: false })
    const user = actor()
    assert.equal(camera.authorization(user), 'paired')
    assert.equal(camera.ptz, undefined)
    assert.equal((await request(user)).status, 403)
    assert.equal((await request(user, 'stop')).status, 403)
    assert.equal(command.mock.callCount(), 0)
})

test('a dashboard stop preempts an agent step and drops an earlier pending 酷豆丁 POST', async t => {
    const step = Promise.withResolvers()
    const { command, camera, request } = controls(t, {
        execute: action => action === 'stop' ? { ok: true } : step.promise,
    })
    const user = actor()
    const input = new PassThrough()
    const pending = request(user, 'left', { input })
    const generation = camera.ptzGeneration()
    const moving = camera.ptz(user, 'right', { stamp: user.sessionStamp, version: 'paired' })
    assert.equal((await request(user, 'down')).status, 429)
    assert.equal((await request(user, 'stop')).status, 200)
    assert.equal(camera.ptzGeneration(), generation + 1)
    assert.equal(command.mock.calls[0].arguments[2].aborted, true)
    step.resolve({ ok: true })
    await assert.rejects(moving, { status: 409 })
    input.end(JSON.stringify({ action: 'left', sessionStamp: user.sessionStamp }))
    assert.equal((await pending).status, 409)
    assert.deepEqual(command.mock.calls.map(call => call.arguments[0]), ['right', 'stop'])
})

test('酷豆丁 PTZ aborts during a permission or pairing change and never publishes a late success', async t => {
    t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 1_000_000 })
    for (const change of [
        user => { user.allowed = false },
        user => { user.sessionStamp = 'new' },
        (_, provider) => { provider.version = () => 'other' },
        (user, _, camera) => camera.cancel(user),
        (_, __, camera) => camera.close(),
    ]) {
        const step = Promise.withResolvers()
        const { command, camera, request, provider } = controls(t, { execute: () => step.promise })
        const user = actor()
        const operation = request(user, 'down')
        await setImmediate()
        change(user, provider, camera)
        t.mock.timers.tick(151)
        assert.equal(command.mock.calls[0].arguments[2].aborted, true)
        step.resolve({ ok: true })
        assert.equal((await operation).status, 409)
    }
})

test('direct 酷豆丁 uses fixed local endpoints and refuses locked, cross-site and stale views', async t => {
    const { children, play } = fixture(t)
    const session = actor()
    await assert.rejects(play(null).done, { status: 401 })
    for (const headers of [{}, { ...video, 'sec-fetch-site': 'cross-site' }, { ...video, origin: 'https://else.invalid' },
        { ...video, 'sec-fetch-dest': 'document' }, { ...video, 'x-dashboard-session': 'old' }]) {
        assert.equal(play(session, original, headers).status, 403)
    }
    for (const denied of [{ ...session, allowed: false }, { ...session, site: { secure: true, remote: true } },
        { ...session, site: { secure: false } }]) {
        assert.equal(play(denied).status, 403)
        assert.equal(play(denied, smooth, { 'x-dashboard-session': 'current' }).status, 403)
    }
    assert.equal(play(session, smooth, video).status, 403)
    assert.equal(play(session, original + '?url=invalid').status, 403)
    assert.equal(play(session, original, video, 'POST').status, 403)
    assert.equal(children.length, 0)
})

test('酷豆丁 remote preview requires an exact, same-origin stamped GET and cannot use original video, capture or PTZ', async t => {
    const { request, play, camera, provider, children, command } = controls(t, { accessFor: () => ({ allows: () => true }) })
    const remote = { ...actor(), site: { origin, secure: true, remote: true } }
    const headers = { 'sec-fetch-site': 'same-origin', 'x-dashboard-session': remote.sessionStamp }
    assert.equal(camera.previewAuthorization(remote), 'paired')
    assert.equal(camera.authorization(remote), null)
    assert.equal(play(remote, original).status, 403)
    assert.equal((await request(remote, 'up')).status, 403)
    await assert.rejects(camera.ptz(remote, 'up'), { status: 403 })
    await assert.rejects(camera.capture(remote, new AbortController().signal), { status: 403 })
    for (const user of [{ ...remote, allowed: false }, { ...remote, site: { origin, remote: true, setup: true } }]) {
        assert.equal(camera.previewAuthorization(user), null)
        assert.equal(play(user, smooth, headers).status, 403)
    }
    for (const changed of [{ origin: 'https://outside.invalid' }, { 'sec-fetch-site': 'cross-site' },
        { 'sec-fetch-site': undefined }, { 'x-dashboard-session': undefined }, { 'x-dashboard-session': 'old' }]) {
        assert.equal(play(remote, smooth, { ...headers, ...changed }).status, 403)
    }
    for (const path of [smooth + '?', smooth + '?raw=1', smooth + '#', smooth.replace('live', 'other/../live')]) {
        assert.equal(play(remote, path, headers).status, 403)
    }
    for (const method of ['HEAD', 'POST', 'PUT']) assert.equal(play(remote, smooth, headers, method).status, 403)
    provider.version = () => null
    assert.equal(play(remote, smooth, headers).status, 403)
    assert.equal(children.length, 0)
    assert.equal(command.mock.callCount(), 0)
})

test('酷豆丁 remote viewers share smooth playback with local viewers but lose access independently', async t => {
    const headers = { origin, 'x-dashboard-session': 'current' }
    const packet = Buffer.concat([Buffer.from('--frame\r\nContent-Type: image/jpeg\r\nContent-Length: 4\r\n\r\n'),
        Buffer.from([255, 216, 255, 217, 13, 10])])
    for (const revoke of [
        user => user.modules.delete('preview'), user => user.modules.delete('visible'),
        user => { user.allowed = false }, user => { user.isBound = () => false },
        user => { user.sessionStamp = 'changed' }, user => { user.idleUntil = Date.now() },
    ]) {
        const accessFor = user => ({ allows: (source, version, module) =>
            source === 'kudouding' && version === 'paired' && (!user.site.remote || user.modules.has(module)) })
        const { play, camera, children, provider } = fixture(t, { accessFor })
        const remote = { ...actor(), site: { origin, secure: true, remote: true }, modules: new Set(['visible', 'preview']) }
        const here = play(actor(), smooth, headers)
        const away = play(remote, smooth, headers)
        assert.deepEqual(children.map(c => c.mode), ['smooth'])
        const [child] = children
        child.stdout.write(packet)
        await setImmediate()
        assert.deepEqual(Buffer.concat(away.output), packet)
        revoke(remote)
        child.stdout.write(packet)
        await setImmediate()
        assert.equal(away.writableEnded, true)
        assert.deepEqual(Buffer.concat(away.output), packet)
        assert.deepEqual(Buffer.concat(here.output), Buffer.concat([packet, packet]))
        assert.equal(child.kill.mock.callCount(), 0)
        provider.version = () => 'replacement'
        assert.equal(camera.previewAuthorization({ ...actor(), site: remote.site, modules: new Set(['visible', 'preview']) }), null)
        child.stdout.write(packet)
        await setImmediate()
        assert.equal(here.writableEnded, true)
        assert.equal(child.kill.mock.callCount(), 1)
    }
})

test('酷豆丁 household module grants cover both streams, PTZ and capture', async t => {
    const modules = new Set(['visible', 'preview'])
    const accessFor = () => ({ allows: (source, version, name) =>
        source === 'kudouding' && version === 'paired' && modules.has(name) })
    const { request, play, camera, children, command } = controls(t, { accessFor })
    const user = actor()
    const hd = play(user)
    children[0].stdout.write('visible')
    await setImmediate()
    assert.equal((await request(user, 'left')).status, 403)
    await assert.rejects(camera.ptz(user, 'up'), { status: 403 })
    await assert.rejects(camera.capture(user, new AbortController().signal), { status: 403 })
    assert.equal(command.mock.callCount(), 0)
    modules.add('control')
    assert.equal((await request(user, 'right')).status, 200)
    assert.equal((await request({ ...user, site: { secure: true, remote: true } }, 'stop')).status, 403)
    modules.delete('preview')
    children[0].stdout.write('hidden')
    await hd.done
    assert.equal(Buffer.concat(hd.output).toString(), 'visible')
    assert.equal(play(user).status, 403)
    assert.equal(play(user, smooth, { 'x-dashboard-session': user.sessionStamp }).status, 403)
    assert.equal((await request(user, 'stop')).status, 403)
    assert.equal(children.length, 1)
})

test('original MP4 streams stop at account, pairing and membership changes or disconnect', async t => {
    for (const change of [
        (s) => { s.sessionStamp = 'new' }, (s) => { s.allowed = false },
        (_, provider) => { provider.version = () => 'new' },
        (_, __, res) => res.emit('close'), (s, _, __, camera) => camera.cancel(s),
    ]) {
        const { children, provider, play, camera } = fixture(t)
        const session = actor()
        const response = play(session)
        const worker = children[0]
        assert.equal(worker.mode, 'original')
        worker.stdout.write('first')
        await setImmediate()
        assert.equal(response.headers['Content-Type'], 'video/mp4')
        assert.equal(response.headers['Cache-Control'], 'no-store')
        change(session, provider, response, camera)
        if (!worker.stdout.writableEnded) worker.stdout.write('late')
        await response.done
        assert.equal(worker.kill.mock.callCount(), 1)
        assert.equal(Buffer.concat(response.output).toString(), 'first')
    }
})

test('original viewers have a fixed limit and do not consume the shared smooth feed', async t => {
    const { children, play, camera } = fixture(t)
    const session = actor()
    const first = play(session, original, { origin })
    const second = play(actor())
    assert.equal(play(actor()).status, 429)
    const low = play(session, smooth, { 'x-dashboard-session': session.sessionStamp })
    assert.deepEqual(children.map(item => item.mode), ['original', 'original', 'smooth'])
    await setImmediate()
    camera.cancel(session)
    await first.done
    assert.ok(low.writableEnded)
    assert.equal(second.writableEnded, undefined)
    second.emit('close')
    await second.done
    assert.ok(children.every(child => child.kill.mock.callCount() === 1))
})

test('only matched HA video aliases are retired, even with identical camera names', () => {
    const camera = { id: 'camera.main', visionCamera: true }
    const extra = { id: 'binary_sensor.motion' }
    const same = { id: 'other', name: '酷豆丁', entities: [camera] }
    const snapshot = { devices: [{ id: 'one', name: same.name, entities: [camera, extra] }, same] }
    const bound = { deviceId: 'one', entityIds: ['camera.main'] }
    assert.deepEqual(withoutBackupVideo(snapshot, bound, '床边').devices,
        [{ id: 'one', name: '床边', entities: [extra] }, same])
    assert.equal(withoutBackupVideo(snapshot, null), snapshot)
    assert.equal(snapshot.devices[0].entities.length, 2)
})
