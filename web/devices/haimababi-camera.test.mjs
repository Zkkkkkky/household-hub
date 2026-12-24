import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import sharp from 'sharp'
import { cameraSettings } from '../haimababi-settings.mjs'
import { createHaimababiProvider, validCameraSource } from './providers/haimababi.mjs'
import { createHaimababiCamera } from './haimababi-camera.mjs'

const source = 'rtsp://viewer:private%40value@192.168.0.20:8554/video?quality=2'
const success = { codec: 'hevc', width: 1280, height: 720, frames: 2 }
const path = '/api/direct/haimababi/live.mjpeg'
const login = () => ({
    sessionStamp: 'stamp', site: { origin: 'https://hub.invalid', secure: true },
    mustEndAt: Date.now() + 30_000, access: true, idleUntil: Date.now() + 30_000, isBound: () => true,
})

test('only local, unambiguous RTSP sources are accepted by the Windows pairing process', () => {
    for (const url of [source, 'rtsp://127.0.0.1:8554/camera', 'rtsp://10.0.0.4', 'rtsp://172.31.0.13/live']) {
        assert.equal(validCameraSource(url), true)
    }
    for (const url of [null, {}, 'rtsp://1.1.1.1/', 'http://127.0.0.1/', 'rtsp://example.com/', 'rtsp://127.1/',
        'rtsp://192.168.0.2@external/', 'rtsp://192.168.0.2:65536/', 'rtsp://169.254.1.1/', 'rtsp://[::1]/',
        source + '#secret', source + '%0a', source + '\\x', source + '\r', source + '%', source.repeat(50)]) {
        assert.equal(validCameraSource(url), false)
    }
})

test('pair validates two frames before replacing a grant, status stays offline and forget revokes playback', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'household-pair-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const storage = join(dir, 'isolated.dpapi')
    let saved, report = { ...success, url: source }
    const vault = {
        load: t.mock.fn(async () => saved),
        save: t.mock.fn(async value => { saved = value; writeFileSync(storage, 'opaque') }),
    }
    const launch = t.mock.fn((exe, args, options) => {
        assert.doesNotMatch(JSON.stringify([exe, args, options]), /private|rtsp:|192\.168/)
        assert.equal(options.stdio[2], 'ignore')
        const stdout = new PassThrough(), stdin = new PassThrough()
        const child = Object.assign(new EventEmitter(), { stdout, stdin })
        stdin.on('data', bytes => assert.ok(validCameraSource(JSON.parse(bytes).url)))
        stdin.on('finish', () => { stdout.end(JSON.stringify(report)); child.emit('close', 0) })
        return child
    })
    const provider = createHaimababiProvider({ storage, vault, launch })
    const panel = async (op, extra) => {
        const output = await cameraSettings({ op, ...extra }, provider)
        assert.doesNotMatch(JSON.stringify(output), /private|rtsp:\/\/\S|192\.168/)
        return output
    }
    assert.equal((await panel('status')).configured, false)
    assert.ok((await panel('pair', { url: 'rtsp://evil.invalid' })).error)
    assert.ok((await panel('probe', { url: source })).error)
    assert.equal(launch.mock.callCount(), 0)
    assert.equal((await panel('pair', { url: source })).configured, true)
    assert.equal(saved.url, source)
    const version = provider.version()
    assert.ok(version)
    assert.equal((await panel('status')).configured, true)
    assert.equal(vault.load.mock.callCount(), 0)
    assert.equal(launch.mock.callCount(), 1)
    assert.match((await panel('probe')).status, /两帧 H\.265/)
    assert.equal(vault.load.mock.callCount(), 1)
    for (report of [{ ...success, frames: 1 }, { ...success, codec: 'other' }, { error: 'auth', raw: source }, null]) {
        assert.ok((await panel('pair', { url: 'rtsp://10.1.2.3/test' })).error)
        assert.equal(provider.version(), version)
    }
    assert.equal(vault.save.mock.callCount(), 1)
    assert.equal((await panel('forget')).configured, false)
    assert.equal(provider.version(), null)
    await assert.rejects(provider.stream(1, version))
    assert.equal(vault.load.mock.callCount(), 1)
})

function fixture(t, accessFor) {
    const children = []
    const provider = {
        version: () => 'first',
        stream(channel, version) {
            assert.equal(channel, 1)
            assert.equal(version, provider.version())
            const stdout = new PassThrough()
            const child = Object.assign(new EventEmitter(), { stdout, kill: t.mock.fn(() => stdout.end()) })
            children.push(child)
            return child
        },
    }
    const camera = createHaimababiCamera({ provider, accessFor, memberAllowed: actor => actor.access })
    t.after(camera.close)
    function play(actor, { method = 'GET', endpoint = path, headers = {} } = {}) {
        const response = Object.assign(new EventEmitter(), {
            output: [], write(data) { this.output.push(Buffer.from(data)) },
            writeHead(status, fields) { this.status = status; this.headersSent = true; this.headers = fields },
            end(data) { if (data) this.write(data); this.ended = true },
        })
        camera.route({ method, headers: { 'x-dashboard-session': 'stamp', ...headers } },
            response, actor, new URL(endpoint, 'https://hub.invalid'))
        return response
    }
    return { children, camera, provider, play }
}

async function packet(color) {
    const image = await sharp({ create: { width: 80, height: 60, channels: 3, background: color } }).jpeg().toBuffer()
    return Buffer.concat([Buffer.from('--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ' +
        image.length + '\r\n\r\n'), image, Buffer.from('\r\n')])
}

test('a model or browser cannot supply a target, evade session checks or open a feed over the public gateway', async t => {
    const { children, camera, provider, play } = fixture(t, () => ({ allows: () => true }))
    const actor = login()
    assert.throws(() => play(null), { status: 401 })
    for (const user of [{ ...actor, access: false }, { ...actor, site: { remote: true, secure: true } },
        { ...actor, site: { lan: true } }]) {
        assert.equal(camera.authorization(user), null)
        assert.equal(camera.previewAuthorization(user), null)
        assert.equal(play(user, { headers: { 'sec-fetch-site': 'same-origin' } }).status, 403)
        await assert.rejects(camera.capture(user, new AbortController().signal), { status: 403 })
    }
    for (const options of [{ method: 'POST' }, { endpoint: path + '?device=tplink' },
        { endpoint: '/api/direct/haimababi/ptz' }, { headers: { 'x-dashboard-session': 'earlier' } },
        { headers: { 'sec-fetch-site': 'cross-site' } }, { headers: { origin: 'https://invalid.invalid' } }]) {
        assert.equal(play(actor, options).status, 403)
    }
    provider.version = () => null
    assert.equal(play(actor).status, 404)
    assert.equal(children.length, 0)
})

test('海马爸比 rechecks the account vision grant before delivering a sample without interrupting authorized playback', async t => {
    const modules = new Set(['visible', 'preview', 'vision'])
    const { children, camera, play } = fixture(t, () => ({ allows: (source, version, name) =>
        source === 'haimababi' && version === 'first' && modules.has(name) }))
    const user = login()
    const response = play(user)
    const reading = camera.capture(user, new AbortController().signal)
    modules.delete('vision')
    const red = await packet('red')
    children[0].stdout.write(red)
    await assert.rejects(reading, { status: 403 })
    assert.deepEqual(Buffer.concat(response.output), red)
    await assert.rejects(camera.capture(user, new AbortController().signal), { status: 403 })
    modules.delete('preview')
    children[0].stdout.write(red)
    await setImmediate()
    assert.equal(response.ended, true)
    assert.deepEqual(Buffer.concat(response.output), red)
    assert.equal(play(user).status, 403)
})

test('preview and observation share the decoder, await new pixels and stop on lock, disconnect or re-pair', async t => {
    const { children, camera, provider, play } = fixture(t)
    const alice = login(), bob = login()
    const first = play(alice), second = play(bob)
    const worker = children[0]
    const red = await packet('red'), blue = await packet('blue')
    worker.stdout.write(red)
    await setImmediate()
    assert.equal(first.headers['Cache-Control'], 'no-store')
    const observation = camera.capture(alice, new AbortController().signal)
    worker.stdout.write(blue)
    const { jpeg } = await observation
    assert.ok((await sharp(jpeg).stats()).dominant.b > 200)
    assert.equal(children.length, 1)
    alice.sessionStamp = 'switched'
    worker.stdout.write(red)
    await setImmediate()
    assert.ok(first.ended)
    assert.deepEqual(Buffer.concat(first.output), Buffer.concat([red, blue]))
    assert.equal(second.ended, undefined)
    bob.access = false
    worker.stdout.write(blue)
    await setImmediate()
    assert.ok(second.ended)
    assert.equal(worker.kill.mock.callCount(), 1)
    const user = login()
    const pending = camera.capture(user, new AbortController().signal)
    provider.version = () => 'changed'
    children[1].stdout.write(red)
    await assert.rejects(pending, { status: 403 })
    const retry = play(user)
    await setImmediate()
    retry.emit('close')
    assert.equal(children[2].kill.mock.callCount(), 1)
    const abort = new AbortController()
    const cancelled = camera.capture(user, abort.signal)
    abort.abort()
    await assert.rejects(cancelled, { name: 'AbortError' })
    assert.equal(children[3].kill.mock.callCount(), 1)
})
