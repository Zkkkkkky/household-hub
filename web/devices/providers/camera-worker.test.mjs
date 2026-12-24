import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { statSync } from 'node:fs'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { cameraVersion, localAddress, probeOutput } from './camera-worker.mjs'
import { createHaimababiProvider } from './haimababi.mjs'
import { createKudoudingProvider } from './kudouding.mjs'
import { createTplinkProvider } from './tplink.mjs'

test('camera providers preserve the pairing identity used by existing member grants', () => {
    const storage = fileURLToPath(import.meta.url)
    const info = statSync(storage, { bigint: true })
    const existing = [info.ino, info.mtimeNs, info.size].join('-')
    for (const create of [createTplinkProvider, createKudoudingProvider, createHaimababiProvider]) {
        assert.equal(create({ storage }).version(), existing)
    }
    assert.equal(cameraVersion(new URL('.', import.meta.url)), null)
    assert.equal(cameraVersion(storage + '.missing'), null)
})

test('camera targets require literal private IPv4 strings even for coercible input', () => {
    for (const host of [null, 123, ['10.0.0.1'], { toString: () => '10.0.0.1' }, '127.0.0.1', '172.32.0.1']) {
        assert.equal(localAddress(host), false)
    }
    assert.equal(localAddress('172.31.255.254'), true)
})

test('probe output is bounded across chunks and worker failures never return its payload', async () => {
    const worker = () => Object.assign(new EventEmitter(), {
        stdout: new PassThrough(), kill() { this.emit('close', 1) },
    })
    const camera = worker()
    const result = probeOutput(camera, 6, 'failed')
    camera.stdout.write('abc')
    camera.stdout.end('def')
    camera.emit('close', 0)
    assert.equal(await result, 'abcdef')
    const other = worker()
    const failure = probeOutput(other, 6, 'failed')
    other.stdout.write('abc')
    other.stdout.end('defg')
    await assert.rejects(failure, { message: 'failed' })
})
