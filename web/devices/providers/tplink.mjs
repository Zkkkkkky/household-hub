import { spawn } from 'node:child_process'
import { statSync } from 'node:fs'
import { isIPv4 } from 'node:net'
import { fileURLToPath } from 'node:url'
import { createVault } from '../../auth/vault.mjs'

const file = fileURLToPath(new URL('../../../runtime/tplink-camera.dpapi', import.meta.url))
const python = fileURLToPath(new URL('../../../runtime/camera-venv/Scripts/python.exe', import.meta.url))
const adapter = fileURLToPath(new URL('../../../adapters/tplink_camera.py', import.meta.url))
const ptzAdapter = fileURLToPath(new URL('../../../adapters/tplink_ptz.py', import.meta.url))
const paths = ['/stream1&channel=1', '/stream1&channel=2']
const ptzActions = new Set(['status', 'left', 'right', 'up', 'down', 'stop'])
const ptzErrors = new Set(['auth', 'invalid', 'offline', 'timeout', 'unsupported', 'unconfirmed', 'unavailable'])

function ptzError(code) {
    return Object.assign(new Error('未能确认云台请求。'), { code })
}

function decodePtz(text, action, method) {
    const result = JSON.parse(text)
    if (ptzErrors.has(result?.error)) throw ptzError(result.error)
    if (action === 'status') {
        if (result?.supported === false) return { supported: false }
        if (result?.supported === true && result.method === method &&
            result.axes?.length === 2 && result.axes[0] === 'pan' && result.axes[1] === 'tilt') {
            return { supported: true, method, axes: ['pan', 'tilt'] }
        }
    } else if (result?.ok === true) return { ok: true }
    throw ptzError('unavailable')
}

function validDevice({ host, username, password }) {
    return localAddress(host) && typeof username === 'string' && /^[a-zA-Z0-9_.-]{1,32}$/.test(username) &&
        typeof password === 'string' && /^[^\x00-\x1f\x7f]{1,128}$/u.test(password)
}

export function localAddress(host) {
    return typeof host === 'string' && isIPv4(host) && /^(?:192\.168\.|10\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(host)
}

export function cameraProcess(script, timeout, launch = spawn, canKill = () => true) {
    const child = launch(python, ['-I', '-B', '-X', 'utf8', script], {
        windowsHide: true, timeout, stdio: ['pipe', 'pipe', 'ignore'],
        env: { SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, USERPROFILE: process.env.USERPROFILE },
    })
    child.stdin.on('error', () => { if (canKill()) child.kill() })
    return child
}

function result(channel) {
    if (['auth', 'offline', 'timeout', 'stream'].includes(channel?.error)) return { error: channel.error }
    const { codec, width, height, frames } = channel ?? {}
    if (!['h264', 'hevc'].includes(codec) || ![width, height, frames].every(n => Number.isInteger(n) && n > 0 && n <= 8192)
        || frames < 2) throw new Error('无效的摄像头检测结果。')
    return { codec, width, height, frames }
}

export function createTplinkProvider({ storage = file, vault, launch } = {}) {
    const credentials = () => vault ?? createVault(storage, { camera: true })

    // A configuration change invalidates streams opened against the old device.
    function version() {
        try {
            const stat = statSync(storage, { bigint: true })
            if (stat.isFile()) return [stat.ino, stat.mtimeNs, stat.size].join('-')
        } catch {}
        return null
    }

    function run({ host, username, password }, channel) {
        if (!validDevice({ host, username, password }) ||
            ![undefined, 1, 2].includes(channel)) throw new Error('请检查摄像头配置。')
        const operation = channel ? { op: 'stream', paths: [paths[channel - 1]] } : { op: 'probe', paths }
        const request = Buffer.from(JSON.stringify({ ...operation, host, port: 554, username, password }) + '\n')
        const child = cameraProcess(adapter, channel ? 0 : 25_000, launch)
        child.stdin.end(request, () => request.fill(0))
        return child
    }

    async function probe(config) {
        const child = run(config ?? await credentials().load())
        const text = await new Promise((resolve, reject) => {
            let data = ''
            child.once('error', reject)
            child.stdout.setEncoding('utf8').on('data', part => {
                data += part
                if (data.length > 4096) child.kill()
            })
            child.once('close', status => status === 0 ? resolve(data) : reject(new Error('摄像头检测失败。')))
        })
        const { channels, distinct } = JSON.parse(text)
        if (!Array.isArray(channels) || channels.length !== 2 || ![null, false, true].includes(distinct)) {
            throw new Error('无效的双路检测结果。')
        }
        return { channels: channels.map(result), distinct }
    }

    async function pair({ host, username, password }) {
        const config = { host, username, password }
        const report = await probe(config)
        if (report.channels.some(ch => ch.error)) return { report, saved: false }
        await credentials().save(config)
        return { report, saved: true }
    }

    return {
        version, probe, pair,
        ptz: createOnvifPtz({ version, launch, script: ptzAdapter, load: () => credentials().load() }),
        async stream(channel, expected) {
            const config = await credentials().load()
            if (!expected || version() !== expected || ![1, 2].includes(channel)) throw new Error('摄像头配置已变化。')
            return run(config, channel)
        },
    }
}

// The device provider fixes the worker and resolves the matching local grant.
// No host, credentials, movement magnitudes or protocol choices come from HTTP.
export function createOnvifPtz({ version, launch, script, load, method = 'relative' }) {
    return async function ptz(action, expected, signal) {
        if (!ptzActions.has(action)) throw ptzError('invalid')
        function check() {
            if (signal?.aborted) throw ptzError('cancelled')
            if (!expected || expected !== version()) throw ptzError('changed')
        }
        check()
        let config
        try { config = await load() } catch { throw ptzError('unavailable') }
        check()
        if (!config || !validDevice(config)) throw ptzError('invalid')
        const { host, username, password } = config
        return new Promise((resolve, reject) => {
            // After GO the continuous worker owns an obligatory Stop. Keep its
            // cleanup window even if discovery was slow or the client left.
            const pulse = method === 'continuous' && action !== 'status' && action !== 'stop'
            const deadline = performance.now() + 12_000
            let child, sent = false
            const canKill = () => !pulse || !sent
            try { child = cameraProcess(script, pulse ? 24_000 : 12_000, launch, canKill) }
            catch { return reject(ptzError('unavailable')) }
            let data = ''
            const cancel = () => {
                if (!sent) child.kill()
            }
            signal?.addEventListener('abort', cancel, { once: true })
            child.once('error', () => reject(ptzError(sent ? 'unconfirmed' : 'unavailable')))
            child.stdout.setEncoding('utf8').on('data', part => {
                if (data === null) return
                data += part
                if (data.length > 1024) {
                    data = null
                    if (canKill()) child.kill()
                    return
                }
                // The worker can only discover profiles/capabilities until this
                // last check. A cancelled discovery cannot queue a later move.
                if (!sent && action !== 'status' && data === 'READY\n') {
                    try { check() } catch { return child.kill() }
                    if (pulse && performance.now() >= deadline) return child.kill()
                    sent = true
                    data = ''
                    child.stdin.end('GO\n')
                }
            })
            child.once('close', status => {
                signal?.removeEventListener('abort', cancel)
                try {
                    check()
                    if (status !== 0 || data === null) throw ptzError(sent ? 'unconfirmed' : 'unavailable')
                    const result = decodePtz(data, action, method)
                    if (action !== 'status' && !sent) throw ptzError('unavailable')
                    resolve(result)
                } catch (error) {
                    if (error instanceof SyntaxError) return reject(ptzError(sent ? 'unconfirmed' : 'unavailable'))
                    reject(error)
                }
            })
            const bytes = Buffer.from(JSON.stringify({ host, username, password, action }) + '\n')
            child.stdin.write(bytes, () => bytes.fill(0))
        })
    }
}
