import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { createHaimababiProvider } from './haimababi.mjs'
import { createKudoudingProvider } from './kudouding.mjs'

const url = 'rtsp://viewer:private%40key@192.168.1.2/live'
const success = { codec: 'hevc', width: 2560, height: 1440, frames: 2 }

function fixture(t) {
    const dir = mkdtempSync(join(tmpdir(), 'household-kudouding-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const storage = join(dir, 'isolated.dpapi')
    let saved
    const vault = {
        load: t.mock.fn(async () => saved),
        save: t.mock.fn(async value => { saved = value; writeFileSync(storage, 'isolated') }),
    }
    const inputs = [], worker = { report: { ...success, url } }
    const launch = t.mock.fn((exe, args, options) => {
        assert.match(args.at(-1), /[\\/]kudouding\.py$/)
        assert.doesNotMatch(JSON.stringify([exe, args, options]), /private|192\.168|rtsp:/)
        assert.equal(options.stdio[2], 'ignore')
        const stdin = new PassThrough(), stdout = new PassThrough()
        const child = Object.assign(new EventEmitter(), { stdin, stdout })
        stdin.on('data', bytes => inputs.push(JSON.parse(bytes)))
        stdin.on('finish', () => {
            if (inputs.at(-1).op !== 'probe') return
            stdout.end(JSON.stringify(worker.report))
            child.emit('close', 0)
        })
        return child
    })
    const options = { storage, vault, launch }
    return { worker, vault, inputs, options, provider: createKudoudingProvider(options) }
}

test('both playback modes only use the saved camera, scoped to the same live grant', async t => {
    const { inputs, provider, vault, options } = fixture(t)
    assert.equal(provider.version(), null)
    assert.deepEqual(await provider.probe(url), success)
    assert.deepEqual(await provider.probe(), success)
    const version = provider.version()
    assert.ok(version)
    await provider.stream(1, version)
    await provider.stream(1, version, 'smooth')
    await provider.stream(1, version, 'original')
    assert.deepEqual(inputs, ['probe', 'probe', 'stream', 'stream', 'original'].map(op => ({ op, url })))
    await assert.rejects(createHaimababiProvider(options).stream(1, version, 'original'))
    await assert.rejects(provider.stream(2, version, 'original'))
    await assert.rejects(provider.stream(1, version, 'rtsp://10.0.0.1/other'))
    await assert.rejects(provider.stream(1, 'previous', 'smooth'))
    assert.equal(vault.load.mock.callCount(), 4)
    assert.equal(vault.save.mock.callCount(), 1)
    vault.load.mock.mockImplementation(async () => {
        await provider.forget()
        return { url }
    })
    await assert.rejects(provider.stream(1, version, 'original'))
    assert.equal(provider.version(), null)
    assert.equal(inputs.length, 5)
})

test('failed or untrusted probe results never overwrite the working grant or expose RTSP details', async t => {
    const { inputs, worker, provider, vault } = fixture(t)
    await provider.probe(url)
    const version = provider.version()
    for (const invalid of ['https://10.0.0.1/test', 'rtsp://example.org/', 'rtsp://8.8.8.8/test', url + '%0a']) {
        await assert.rejects(provider.probe(invalid))
    }
    assert.equal(inputs.length, 1)
    for (const report of [{ ...success, frames: 1 }, { ...success, width: 0 }, { ...success, codec: 'unknown' },
        { error: 'timeout', raw: url }, { error: url }]) {
        worker.report = report
        assert.deepEqual(await provider.probe('rtsp://10.0.0.1/test'), { error: report.error === 'timeout' ? 'timeout' : 'stream' })
    }
    assert.equal(provider.version(), version)
    assert.deepEqual(await vault.load(), { url })
    assert.equal(vault.save.mock.callCount(), 1)
})

function ptzFixture(t, source = url) {
    const writes = []
    const vault = { load: t.mock.fn(async () => ({ url: source, host: '10.0.0.6', port: 9999, username: 'ignored' })) }
    const stdin = new PassThrough(), stdout = new PassThrough()
    const ready = Promise.withResolvers()
    const child = Object.assign(new EventEmitter(), { stdin, stdout,
        kill: t.mock.fn(() => child.emit('close', 1)),
        reply(data) { stdout.end(JSON.stringify(data)); child.emit('close', 0) },
    })
    stdin.on('data', bytes => writes.push(bytes.toString()))
    const launch = t.mock.fn((exe, args, options) => {
        assert.match(args.at(-1), /[\\/]kudouding_ptz\.py$/)
        assert.doesNotMatch(JSON.stringify([exe, args, options]), /private|192\.168|rtsp:/)
        assert.equal(options.stdio[2], 'ignore')
        ready.resolve(child)
        return child
    })
    const provider = createKudoudingProvider({ storage: fileURLToPath(import.meta.url), vault, launch })
    return { provider, version: provider.version(), launch, writes, ready: ready.promise }
}

test('PTZ uses only the paired RTSP host and decoded credentials, with no movement on status or cancellation', async t => {
    for (const action of ['status', 'right', 'stop', 'cancel']) {
        const { provider, version, writes, ready, launch } = ptzFixture(t, url + '?other=host')
        const controller = new AbortController()
        const op = action === 'cancel' ? 'down' : action
        const result = provider.ptz(op, version, controller.signal)
        const child = await ready
        assert.equal(launch.mock.calls[0].arguments[2].timeout, ['status', 'stop'].includes(op) ? 12_000 : 24_000)
        assert.deepEqual(JSON.parse(writes[0]), {
            host: '192.168.1.2', username: 'viewer', password: 'private@key', action: op,
        })
        assert.equal(writes.length, 1)
        if (action === 'cancel') {
            controller.abort()
            await assert.rejects(result, { code: 'cancelled' })
            assert.equal(child.kill.mock.callCount(), 1)
            assert.equal(writes.length, 1)
        } else if (action === 'status') {
            const reply = { supported: true, method: 'continuous', axes: ['pan', 'tilt'] }
            child.reply({ ...reply, private: url })
            assert.deepEqual(await result, reply)
            assert.equal(writes.length, 1)
        } else {
            child.stdout.write('READY\n')
            assert.deepEqual(writes.slice(1), ['GO\n'])
            child.reply({ ok: true, private: url })
            assert.deepEqual(await result, { ok: true })
        }
    }
})

test('酷豆丁 rejects a relative-only worker and never authorizes an overdue pulse', async t => {
    const status = ptzFixture(t)
    const result = status.provider.ptz('status', status.version)
    const worker = await status.ready
    worker.reply({ supported: true, method: 'relative', axes: ['pan', 'tilt'] })
    await assert.rejects(result, { code: 'unavailable' })
    let now = 100
    t.mock.method(performance, 'now', () => now)
    const { provider, version, writes, ready } = ptzFixture(t)
    const move = provider.ptz('up', version)
    const child = await ready
    now += 12_001
    child.stdout.write('READY\n')
    await assert.rejects(move, { code: 'unavailable' })
    assert.equal(writes.length, 1)
    assert.equal(child.kill.mock.callCount(), 1)
})

test('a granted pulse always leaves Python time to stop, even if the viewer cancels or pipes fail', async t => {
    for (const reason of ['cancel', 'pipe']) {
        const { provider, version, writes, ready } = ptzFixture(t)
        const controller = new AbortController()
        const move = provider.ptz('up', version, controller.signal)
        const child = await ready
        child.stdout.write('READY\n')
        assert.deepEqual(writes.slice(1), ['GO\n'])
        if (reason === 'cancel') controller.abort()
        else {
            child.stdin.emit('error', new Error('closed'))
            child.stdout.write('x'.repeat(1025))
        }
        assert.equal(child.kill.mock.callCount(), 0)
        child.reply({ ok: true })
        await assert.rejects(move, { code: reason === 'cancel' ? 'cancelled' : 'unconfirmed' })
        assert.equal(writes.length, 2)
    }
})

test('no camera control with missing credentials, public/loopback hosts, arbitrary actions or stale grants', async t => {
    for (const source of ['rtsp://192.168.2.7/live', 'rtsp://u:p@127.0.0.1:8554/live',
        'rtsp://u:p@8.8.8.8/live', 'rtsp://u:p@10.0.0.1@host.invalid/live', url + '%0a']) {
        const { provider, version, launch } = ptzFixture(t, source)
        await assert.rejects(provider.ptz('left', version), { code: 'invalid' })
        assert.equal(launch.mock.callCount(), 0)
    }
    const { provider, version, launch } = ptzFixture(t)
    await assert.rejects(provider.ptz('zoom', version), { code: 'invalid' })
    await assert.rejects(provider.ptz('up', 'old'), { code: 'changed' })
    assert.equal(launch.mock.callCount(), 0)
})
