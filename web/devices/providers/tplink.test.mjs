import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { createTplinkProvider, localAddress } from './tplink.mjs'

const config = { host: '192.168.1.200', username: 'admin', password: 'dummy%#:/?测试' }
const channel = { codec: 'hevc', width: 2560, height: 1440, frames: 2 }
const success = { channels: [channel, channel], distinct: true }

function camera(report = success) {
    let value
    const vault = { async load() { return value }, async save(saved) { value = saved } }
    const calls = []
    function launch(exe, args, options) {
        const child = Object.assign(new EventEmitter(), {
            stdin: new PassThrough(), stdout: new PassThrough(), kill() {},
        })
        const data = []
        child.stdin.on('data', chunk => data.push(Buffer.from(chunk)))
        child.stdin.on('finish', () => {
            calls.push({ exe, args, options, input: JSON.parse(Buffer.concat(data).toString()) })
            child.stdout.end(JSON.stringify(report))
            child.emit('close', 0)
        })
        return child
    }
    return {
        vault, calls,
        provider: createTplinkProvider({ vault, launch, storage: fileURLToPath(import.meta.url) }),
    }
}

test('local TP-LINK pairing uses two main streams and stores only device credentials', async () => {
    const { provider, calls, vault } = camera({ ...success, raw: config.password })
    assert.deepEqual(await provider.pair({ ...config, extra: 'ignored' }), { report: success, saved: true })
    assert.deepEqual(await vault.load(), config)
    assert.equal(calls.length, 1)
    const { input, ...processOptions } = calls[0]
    assert.deepEqual(input, { ...config, op: 'probe', paths: ['/stream1&channel=1', '/stream1&channel=2'], port: 554 })
    assert.ok(!JSON.stringify(processOptions).includes(config.password))
    assert.equal(processOptions.options.stdio[2], 'ignore')
})

test('new and legacy credentials work without re-pairing or forwarding unrelated fields', async () => {
    for (const stored of [config, { ...config, code: '12345678' }]) {
        const { provider, calls, vault } = camera()
        await vault.save(stored)
        assert.deepEqual(await provider.probe(), success)
        assert.deepEqual(calls[0].input, { ...config, op: 'probe', paths: ['/stream1&channel=1', '/stream1&channel=2'], port: 554 })
        for (const lens of [1, 2]) {
            const worker = await provider.stream(lens, provider.version())
            if (!worker.stdin.writableFinished) await new Promise(resolve => worker.stdin.once('finish', resolve))
            assert.deepEqual(calls[lens].input, { ...config, op: 'stream', paths: ['/stream1&channel=' + lens], port: 554 })
        }
        await assert.rejects(provider.stream(1, 'obsolete'))
        await assert.rejects(provider.stream(3, provider.version()))
        assert.equal(calls.length, 3)
        assert.equal(await vault.load(), stored)
    }
})

test('a rejected login, missing stream or invalid worker output never replaces the previous configuration', async () => {
    const previous = { ...config, host: '192.168.1.201' }
    for (const failure of ['auth', 'stream', 'offline', 'timeout']) {
        const { provider, vault } = camera({ channels: [channel, { error: failure, raw: config.password }], distinct: null })
        await vault.save(previous)
        const result = await provider.pair(config)
        assert.equal(result.saved, false)
        assert.deepEqual(result.report.channels[1], { error: failure })
        assert.equal(await vault.load(), previous)
    }
    for (const malformed of [{ ...success, channels: [channel] }, { ...success, distinct: 'yes' },
        { ...success, channels: [channel, { ...channel, frames: 0 }] }]) {
        const { provider, vault } = camera(malformed)
        await vault.save(previous)
        await assert.rejects(provider.pair(config))
        assert.equal(await vault.load(), previous)
    }
})

test('rejects non-LAN targets before launching any process', async () => {
    const { provider, calls } = camera()
    for (const host of ['localhost', '127.0.0.1', '8.8.8.8', '10.0.0.1:8554', '172.32.0.1', '192.168.0.1/path']) {
        await assert.rejects(provider.probe({ ...config, host }))
    }
    assert.ok(['10.0.0.1', '172.16.0.1', '172.31.1.1', '192.168.0.1'].every(localAddress))
    assert.equal(calls.length, 0)
})

function ptzFixture() {
    const ready = Promise.withResolvers()
    const writes = []
    const launch = (exe, args, options) => {
        const worker = Object.assign(new EventEmitter(), {
            stdin: new PassThrough(), stdout: new PassThrough(),
            finish(reply, exit = 0) {
                this.stdout.end(JSON.stringify(reply))
                this.emit('close', exit)
            },
            kill() { this.finish({}, 1) },
        })
        worker.stdin.on('data', bytes => writes.push(bytes.toString()))
        ready.resolve({ exe, args, options, worker })
        return worker
    }
    const vault = { async load() { return { ...config, extra: 'private' } } }
    const provider = createTplinkProvider({ vault, launch, storage: fileURLToPath(import.meta.url) })
    return { provider, writes, ready: ready.promise, version: provider.version() }
}

test('PTZ status uses a private pipe, fixed operation, timeout and sanitized response', async () => {
    const { provider, version, writes, ready } = ptzFixture()
    const status = provider.ptz('status', version)
    const { worker, ...processOptions } = await ready
    assert.match(processOptions.args.at(-1), /tplink_ptz\.py$/)
    assert.deepEqual(JSON.parse(writes[0]), { ...config, action: 'status' })
    assert.equal(processOptions.options.timeout, 12000)
    assert.equal(processOptions.options.stdio[2], 'ignore')
    assert.ok(!JSON.stringify(processOptions).includes(config.password))
    const result = { supported: true, method: 'relative', axes: ['pan', 'tilt'] }
    worker.finish({ ...result, token: 'private' })
    assert.deepEqual(await status, result)
    assert.equal(writes.length, 1)
})

test('movement and stop only proceed after a fresh authorization check', async () => {
    for (const action of ['up', 'down', 'left', 'right', 'stop']) {
        const { provider, version, writes, ready } = ptzFixture()
        const operation = provider.ptz(action, version)
        const { worker } = await ready
        assert.deepEqual(JSON.parse(writes[0]), { ...config, action })
        worker.stdout.write('REA')
        assert.equal(writes.length, 1)
        worker.stdout.write('DY\n')
        assert.deepEqual(writes.slice(1), ['GO\n'])
        worker.finish({ ok: true, extra: 'private' })
        assert.deepEqual(await operation, { ok: true })
    }
})

test('a cancelled or stale PTZ request cannot authorize a step', async () => {
    const { provider, version, writes, ready } = ptzFixture()
    await assert.rejects(provider.ptz('zoom', version), { code: 'invalid' })
    await assert.rejects(provider.ptz('up', 'old'), { code: 'changed' })
    await assert.rejects(provider.ptz('up', version, AbortSignal.abort()), { code: 'cancelled' })
    assert.equal(writes.length, 0)
    const abort = new AbortController()
    const operation = provider.ptz('up', version, abort.signal)
    await ready
    abort.abort()
    await assert.rejects(operation, { code: 'cancelled' })
    assert.equal(writes.length, 1)
})

test('PTZ errors are sanitized, an unconfirmed step is never replayed', async () => {
    for (const reply of [{ error: 'auth' }, { error: config.password }, { ok: true },
        { supported: true, method: 'continuous', axes: ['pan', 'tilt'] }]) {
        const { provider, version, ready } = ptzFixture()
        const status = provider.ptz('status', version)
        const { worker } = await ready
        worker.finish(reply)
        await assert.rejects(status, error =>
            !error.message.includes(config.password) && error.code === (reply.error === 'auth' ? 'auth' : 'unavailable'))
    }
    const { provider, version, writes, ready } = ptzFixture()
    const result = provider.ptz('left', version)
    const { worker } = await ready
    worker.stdout.write('READY\n')
    worker.finish({}, 1)
    await assert.rejects(result, { code: 'unconfirmed' })
    assert.equal(writes.length, 2)
})
