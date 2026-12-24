import { execFile } from 'node:child_process'
import { createRequire } from 'node:module'
import { networkInterfaces } from 'node:os'
import { fileURLToPath } from 'node:url'
import { privateIPv4 } from '../lan-settings.mjs'
import { localNetworks } from './lan-probes.mjs'

const worker = fileURLToPath(import.meta.url)
const require = createRequire(import.meta.url)
const failure = () => new Error('PS5 操作未能确认，请检查主机状态、网络和配对信息。')
const digits = value => typeof value === 'string' && /^[0-9]{1,20}$/.test(value) && BigInt(value) <= 0xffffffffffffffffn

function validAccount(value) {
    if (digits(value)) return BigInt(value) > 0n
    if (typeof value !== 'string' || !/^[A-Za-z0-9+/]{11}=$/.test(value)) return false
    const bytes = Buffer.from(value, 'base64')
    return bytes.length === 8 && bytes.toString('base64') === value && bytes.some(Boolean)
}

// The standby-only session uses exactly these two fields of the registration.
// Do not serialize PSN identifiers, AP details or the original registration.
export function standbyKeys(registration) {
    const key = registration?.['PS5-RegistKey']
    const session = registration?.['RP-Key']
    if (typeof key !== 'string' || !/^(?:[a-f0-9]{2}){1,32}$/i.test(key) ||
        typeof session !== 'string' || !/^[a-f0-9]{32}$/i.test(session)) return null
    return { 'PS5-RegistKey': key, 'RP-Key': session }
}

function validate({ op, host, localBindAddress, id, accountId, pin, credential, standby = false, registration }) {
    if (!privateIPv4(host) || !privateIPv4(localBindAddress) || host === localBindAddress ||
        typeof id !== 'string' || !/^[0-9a-f]{12}$/.test(id)) throw failure()
    if (op === 'pair' && validAccount(accountId) && typeof pin === 'string' && /^\d{8}$/.test(pin) && typeof standby === 'boolean') {
        return { op, host, localBindAddress, id, accountId, pin, standby }
    }
    if (op === 'wake' && digits(credential)) return { op, host, localBindAddress, id, credential }
    if (op === 'standby' && standbyKeys(registration)) return { op, host, localBindAddress, id, registration: standbyKeys(registration) }
    throw failure()
}

function checkNetwork({ host, localBindAddress }) {
    const networks = localNetworks(networkInterfaces())
    if (networks.some(item => item.address === host || item.broadcast === host) ||
        !networks.some(item => item.address === localBindAddress && item.contains(host))) throw failure()
}

function checkDevice(device, { host, id }) {
    if (device.address.address !== host || device.id?.trim().toLowerCase() !== id ||
        device.type?.trim() !== 'PS5' || device.discoveryVersion?.trim() !== '00030010' ||
        !((device.status === 'AWAKE' && device.extras?.statusCode === '200') ||
          (device.status === 'STANDBY' && device.extras?.statusCode === '620'))) throw failure()
}

// Use only the PS5 network factory. The default discovery factory also sends PS4 queries.
async function discover(request, factory) {
    const { Discovery } = require('playactor/dist/discovery')
    const discovery = new Discovery({ deviceIp: request.host, timeoutMillis: 1800, pingIntervalMillis: 550 }, factory)
    for await (const device of discovery.discover({ localBindAddress: request.localBindAddress })) {
        if (device.address.address !== request.host) continue
        checkDevice(device, request)
        return { ...device, type: 'PS5', discoveryVersion: '00030010' }
    }
    throw failure()
}

// playactor 0.5.1 does not expose HTTP options on register() or openSession().
// Restrict its HTTP client inside this single-use process.
function limitRemotePlay(request) {
    const protocol = require('playactor/dist/remoteplay/protocol')
    const send = protocol.request
    protocol.request = (url, options) => {
        const target = new URL(url)
        if (target.protocol !== 'http:' || target.hostname !== request.host ||
            Number(target.port) !== protocol.REST_PORT ||
            (options.method ?? 'GET') !== (request.op === 'pair' ? 'POST' : 'GET')) throw failure()
        checkNetwork(request)
        return send(url, { ...options, localAddress: request.localBindAddress, followRedirect: false, retry: { limit: 0 } })
    }
}

async function enterStandby(device, request) {
    if (device.status === 'STANDBY') return { status: 'already' }
    limitRemotePlay(request)
    const { ConnectionIntent } = require('playactor/dist/device/model')
    const { openSession } = require('playactor/dist/remoteplay/session')
    const { RemotePlayDeviceConnection } = require('playactor/dist/connection/remoteplay')
    // openConnection() calls wake() implicitly. Open the standby-only session
    // directly so a console that just went to sleep is never woken again.
    const config = { intent: ConnectionIntent.STANDBY, network: { localBindAddress: request.localBindAddress } }
    const socket = await openSession(device, config, { registration: request.registration })
    const connection = new RemotePlayDeviceConnection(socket)
    try {
        checkNetwork(request)
        await connection.standby()
        // The socket closing is not proof of a completed transition. The caller
        // independently checks the same console's discovery status.
        return { status: 'unconfirmed' }
    } finally { await connection.close() }
}

async function perform(request) {
    checkNetwork(request)
    const { StandardPS5DiscoveryNetworkFactory: factory } = require('playactor/dist/discovery/standard')
    const device = await discover(request, factory)
    checkNetwork(request)
    if (request.op === 'standby') return enterStandby(device, request)
    if (request.op === 'pair') {
        if (device.status !== 'AWAKE') throw failure()
        limitRemotePlay(request)
        const { RemotePlayRegistration } = require('playactor/dist/remoteplay/registration')
        const { extractAccountId, registKeyToCredential } = require('playactor/dist/credentials/oauth/requester')
        const accountId = digits(request.accountId) ? extractAccountId({ user_id: request.accountId }) : request.accountId
        const result = await new RemotePlayRegistration().register(device, { accountId, pin: request.pin })
        // Compare the registered console to the discovery ID, not the ARP
        // address of whichever wired or wireless adapter is active.
        if (result['PS5-Mac']?.replace(/[:-]/g, '').toLowerCase() !== request.id || !result['PS5-RegistKey']) throw failure()
        const credential = registKeyToCredential(result['PS5-RegistKey'])
        const registration = request.standby && standbyKeys(result)
        if (!digits(credential) || (request.standby && !registration)) throw failure()
        return registration ? { credential, registration } : { credential }
    }

    if (device.status === 'AWAKE') return { status: 'already' }
    const { Waker, WakeResult } = require('playactor/dist/waker')
    // No default disk store, PSN OAuth or Remote Play session. Release the
    // minimum wake credentials only for the just-verified paired console.
    const manager = {
        async getForDevice(target) {
            checkNetwork(request)
            checkDevice(target, request)
            if (target.status !== 'STANDBY') throw failure()
            return { 'app-type': 'r', 'auth-type': 'R', 'client-type': 'vr', model: 'w', 'user-credential': request.credential }
        },
    }
    const waker = new Waker(manager, { deviceIp: request.host, timeoutMillis: 6500, pingIntervalMillis: 500 }, undefined, factory)
    const result = await waker.wake(device, { localBindAddress: request.localBindAddress })
    if (result === WakeResult.ALREADY_AWAKE) return { status: 'already' }
    return { status: result === WakeResult.SUCCESS ? 'updated' : 'unconfirmed' }
}

export async function runPlayStation(request, { signal, execute = execFile } = {}) {
    try {
        signal?.throwIfAborted()
        const input = validate(request)
        const output = await new Promise((resolve, reject) => {
            const child = execute(process.execPath, [worker], {
                env: { SystemRoot: process.env.SystemRoot }, windowsHide: true, signal,
                killSignal: 'SIGKILL', timeout: input.op === 'pair' ? 14_000 : 10_000, maxBuffer: 1024,
            }, (error, stdout) => error ? reject(failure()) : resolve(stdout))
            child.stdin.on('error', () => {
                child.kill('SIGKILL')
                reject(failure())
            })
            child.stdin.end(JSON.stringify(input))
        })
        signal?.throwIfAborted()
        const reply = JSON.parse(output)
        if (input.standby && digits(reply.credential) && standbyKeys(reply.registration)) {
            return { credential: reply.credential, registration: standbyKeys(reply.registration) }
        }
        if (Object.keys(reply).length !== 1) throw failure()
        if (input.op === 'pair' && !input.standby && digits(reply.credential)) return { credential: reply.credential }
        if (input.op !== 'pair' && ['updated', 'already', 'unconfirmed'].includes(reply.status)) return { status: reply.status }
    } catch { /* Never pass through subprocess errors, stderr, or registration details. */ }
    throw failure()
}

if (import.meta.main) {
    try {
        let input = ''
        for await (const chunk of process.stdin) {
            input += chunk
            if (input.length > 1024) throw failure()
        }
        const result = await perform(validate(JSON.parse(input)))
        process.stdout.write(JSON.stringify(result), () => process.exit(0))
    } catch { process.exit(1) }
}
