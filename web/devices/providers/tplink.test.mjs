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
