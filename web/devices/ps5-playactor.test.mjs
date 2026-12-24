import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import dgram from 'node:dgram'
import { once } from 'node:events'
import { createRequire, syncBuiltinESMExports } from 'node:module'
import os from 'node:os'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const worker = fileURLToPath(new URL('./ps5-playactor.mjs', import.meta.url))
const target = { host: '10.78.2.42', localBindAddress: '10.78.2.9', id: '021234abcd56' }
const pair = { op: 'pair', ...target, accountId: '12345', pin: '01234567' }
const wake = { op: 'wake', ...target, credential: '98765' }
const encoded = 'OTAAAAAAAAA='
const registration = { 'PS5-RegistKey': 'ab'.repeat(16), 'RP-Key': 'cd'.repeat(16) }
const standby = { op: 'standby', ...target, registration }

// Preload only into the isolated test child. Exercise the installed package's
// Discovery and Waker classes without opening a socket or contacting a console.
function offlineFixture(scenario) {
    const require = createRequire(import.meta.url)
    const offline = () => { throw new Error('unexpected network operation') }
    dgram.createSocket = offline
    os.networkInterfaces = () => ({
        Ethernet: [{ address: target.localBindAddress, cidr: target.localBindAddress + '/24', internal: false }],
    })
    syncBuiltinESMExports()
    const factory = require('playactor/dist/discovery/standard').StandardPS5DiscoveryNetworkFactory
    const { UdpWakerNetwork } = require('playactor/dist/waker/udp')
    const { Waker } = require('playactor/dist/waker')
    const { RemotePlayRegistration } = require('playactor/dist/remoteplay/registration')
    const protocol = require('playactor/dist/remoteplay/protocol')
    const session = require('playactor/dist/remoteplay/session')
    const { ConnectionIntent } = require('playactor/dist/device/model')
    const helpers = require('playactor/dist/credentials/oauth/requester')
    let sent = false
    factory.createDevices = (config, onDevice) => {
        assert.equal(config.localBindAddress, target.localBindAddress)
        return {
            ping(host) {
                assert.equal(host, target.host)
                if (scenario === 'noReply') return
                const standby = scenario === 'standby' && !sent
                const device = {
                    address: { address: host }, id: target.id.toUpperCase(), type: 'PS5', discoveryVersion: '00030010',
                    status: standby ? 'STANDBY' : 'AWAKE', extras: { statusCode: standby ? '620' : '200' },
                }
                if (scenario === 'wrongId') device.id = '001122334455'
                if (scenario === 'wrongStatus') device.extras.statusCode = '500'
                if (scenario === 'otherType') device.type = 'PS4'
                queueMicrotask(() => onDevice(device))
            },
            close() {},
        }
    }
    protocol.request = (url, options) => {
        assert.equal(new URL(url).hostname, target.host)
        assert.equal(options.localAddress, target.localBindAddress)
        assert.equal(options.followRedirect, false)
        assert.equal(options.retry.limit, 0)
    }
    RemotePlayRegistration.prototype.register = async function (device, options) {
        assert.equal(device.address.address, target.host)
        assert.deepEqual(options, { accountId: encoded, pin: pair.pin })
        const post = { method: 'POST' }
        assert.throws(() => protocol.request('http://example.org:9295/', post), /PS5 操作未能确认/)
        protocol.request(protocol.urlWith(device, '/test'), post)
        if (scenario === 'error') throw new Error('sensitive diagnostic ' + pair.pin)
        return { ...registration, 'PS5-Mac': scenario === 'differentMac' ? '001122334455' : target.id,
            'AP-Name': 'never-return-this-value', ...(scenario === 'missing' && { 'RP-Key': undefined }) }
    }
    helpers.registKeyToCredential = key => {
        assert.equal(key, registration['PS5-RegistKey'])
        return wake.credential
    }
    let closed = false
    session.openSession = async (device, config, creds) => {
        assert.equal(scenario, 'sleep')
        assert.equal(device.address.address, target.host)
        assert.equal(device.status, 'AWAKE')
        assert.equal(config.intent, ConnectionIntent.STANDBY)
        assert.equal(config.network.localBindAddress, target.localBindAddress)
        assert.deepEqual(creds, { registration })
        assert.throws(() => protocol.request('http://example.org:9295/', {}), /PS5 操作未能确认/)
        protocol.request(protocol.urlWith(device, '/test'), {})
        return {
            async send() { assert.equal(sent, false); sent = true },
            async *receive() {},
            async close() { closed = true },
        }
    }
    if (scenario === 'sleep') process.once('exit', () => {
        if (!sent || !closed) process.exitCode = 1
    })
    const wakeTarget = Waker.prototype.wake
    Waker.prototype.wake = async function (device, config) {
        await assert.rejects(this.credentials.getForDevice({ ...device, id: '001122334455' }))
        await assert.rejects(this.credentials.getForDevice({ ...device, address: { address: '10.78.2.255' } }))
        const credentials = await this.credentials.getForDevice(device)
        assert.equal(credentials['user-credential'], wake.credential)
        assert.ok(!credentials.registration && !credentials.accountId)
        return wakeTarget.call(this, device, config)
    }
    UdpWakerNetwork.prototype.sendTo = async function (device) {
        assert.equal(scenario, 'standby')
        assert.equal(this.config.localBindAddress, target.localBindAddress)
        assert.equal(device.address.address, target.host)
        assert.equal(device.id.toLowerCase(), target.id)
        assert.equal(sent, false)
        sent = true
    }
}

function fixture(scenario) {
    return (program, args, options, callback) => {
        assert.equal(program, process.execPath)
        assert.deepEqual(args, [worker])
        assert.deepEqual(Object.keys(options.env), ['SystemRoot'])
        assert.equal(options.killSignal, 'SIGKILL')
        assert.equal(options.windowsHide, true)
        assert.ok([10_000, 14_000].includes(options.timeout))
        return execFile(program, ['--import', import.meta.url, worker],
            { ...options, env: { ...options.env, PS5_OFFLINE_TEST: scenario } }, callback)
    }
}

if (process.argv[1] === worker && process.env.PS5_OFFLINE_TEST) {
    offlineFixture(process.env.PS5_OFFLINE_TEST)
} else {
    const { runPlayStation } = await import('./ps5-playactor.mjs')

    test('local pairing accepts decimal and Base64 IDs, keeps PIN leading zeros and returns only the wake credential', async () => {
        for (const accountId of [pair.accountId, encoded]) {
            assert.deepEqual(await runPlayStation({ ...pair, accountId }, { execute: fixture('awake') }), { credential: wake.credential })
        }
    })

    test('paired wake sends only to a verified standby PS5 and skips an already awake PS5', async () => {
        assert.deepEqual(await runPlayStation(wake, { execute: fixture('standby') }), { status: 'updated' })
        assert.deepEqual(await runPlayStation(wake, { execute: fixture('awake') }), { status: 'already' })
    })

    test('standby pairing returns only the additional fields required by the local session', async () => {
        const input = { ...pair, standby: true }
        assert.deepEqual(await runPlayStation(input, { execute: fixture('awake') }), { credential: wake.credential, registration })
        await assert.rejects(runPlayStation(input, { execute: fixture('missing') }), /PS5 操作未能确认/)
        await assert.rejects(runPlayStation(input, { execute: (program, args, options, callback) => {
            const stdin = new PassThrough()
            stdin.once('finish', () => callback(null, JSON.stringify({ credential: wake.credential })))
            return { stdin }
        } }), /PS5 操作未能确认/)
    })

    test('standby opens only a standby session on the paired, awake console and cannot wake a sleeping one', async () => {
        assert.deepEqual(await runPlayStation({ ...standby, credential: wake.credential, accountId: pair.accountId },
            { execute: fixture('sleep') }), { status: 'unconfirmed' })
        assert.deepEqual(await runPlayStation(standby, { execute: fixture('standby') }), { status: 'already' })
        await assert.rejects(runPlayStation(standby, { execute: fixture('wrongId') }), /PS5 操作未能确认/)
        const execute = () => { assert.fail('invalid session started a worker') }
        for (const bad of [undefined, {}, { ...registration, 'RP-Key': 'untrusted' }, { ...registration, 'PS5-RegistKey': '\n' }]) {
            await assert.rejects(runPlayStation({ ...standby, registration: bad }, { execute }), /PS5 操作未能确认/)
        }
    })

    test('wrong device, unsupported status, standby registration, mismatched registration and library errors are rejected', async () => {
        for (const scenario of ['wrongId', 'wrongStatus', 'otherType', 'standby', 'differentMac', 'error']) {
            await assert.rejects(runPlayStation(pair, { execute: fixture(scenario) }), /^Error: PS5 操作未能确认，请检查主机状态、网络和配对信息。$/)
        }
    })

    test('off-link, broadcast and wrong interface targets are not eligible', async () => {
        for (const override of [{ host: '10.78.2.255' }, { host: '10.78.3.42' }, { localBindAddress: '10.78.2.7' }]) {
            await assert.rejects(runPlayStation({ ...wake, ...override }, { execute: fixture('awake') }), /PS5 操作未能确认/)
        }
    })

    test('validation and cancellation run before starting a child', async t => {
        const execute = t.mock.fn(() => { throw new Error('unexpected spawn') })
        for (const override of [
            { host: 'example.net' }, { host: '8.8.8.8' }, { host: target.localBindAddress }, { id: 'anything' },
            { accountId: '18446744073709551616' }, { accountId: 'notAnID' }, { accountId: 'OTAAAAAAAAB=' },
            { pin: 12345678 }, { pin: '1122334' }, { op: 'login' }, { op: 'wake', credential: '42\n' },
        ]) await assert.rejects(runPlayStation({ ...pair, ...override }, { execute }), /PS5 操作未能确认/)
        await assert.rejects(runPlayStation(wake, { execute, signal: AbortSignal.abort() }), /PS5 操作未能确认/)
        assert.equal(execute.mock.callCount(), 0)
    })

    test('revocation interrupts a waiting worker and closes the child handle', async () => {
        const controller = new AbortController()
        let closed
        function execute(...args) {
            const child = fixture('noReply')(...args)
            closed = new Promise(resolve => child.once('close', resolve))
            void once(child.stdin, 'finish').then(() => controller.abort(new Error('private')))
            return child
        }
        await assert.rejects(runPlayStation(wake, { execute, signal: controller.signal }), /PS5 操作未能确认/)
        assert.notEqual(await closed, 0)
    })

    test('only whitelisted fields cross stdin, unexpected output and worker errors stay private', async () => {
        for (const [error, result] of [[null, '{"status":"updated","debug":"secret"}'], [null, 'private'], [new Error('secret'), '']]) {
            let input
            const execute = (program, args, options, callback) => {
                const stdin = new PassThrough()
                stdin.on('data', chunk => { input = JSON.parse(chunk) })
                stdin.on('finish', () => callback(error, result))
                return { stdin }
            }
            await assert.rejects(runPlayStation({ ...wake, extra: 'secret' }, { execute }), /^Error: PS5 操作未能确认，请检查主机状态、网络和配对信息。$/)
            assert.deepEqual(input, wake)
        }
    })
}
