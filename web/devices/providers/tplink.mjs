import { spawn } from 'node:child_process'
import { statSync } from 'node:fs'
import { isIPv4 } from 'node:net'
import { fileURLToPath } from 'node:url'
import { createVault } from '../../auth/vault.mjs'

const file = fileURLToPath(new URL('../../../runtime/tplink-camera.dpapi', import.meta.url))
const python = fileURLToPath(new URL('../../../runtime/camera-venv/Scripts/python.exe', import.meta.url))
const adapter = fileURLToPath(new URL('../../../adapters/tplink_camera.py', import.meta.url))
const paths = ['/stream1&channel=1', '/stream1&channel=2']

export function localAddress(host) {
    return typeof host === 'string' && isIPv4(host) && /^(?:192\.168\.|10\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(host)
}

export function cameraProcess(script, timeout, launch = spawn) {
    const child = launch(python, ['-I', '-B', '-X', 'utf8', script], {
        windowsHide: true, timeout, stdio: ['pipe', 'pipe', 'ignore'],
        env: { SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, USERPROFILE: process.env.USERPROFILE },
    })
    child.stdin.on('error', () => child.kill())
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
        if (!localAddress(host) || !/^[a-zA-Z0-9_.-]{1,32}$/.test(username) ||
            typeof password !== 'string' || !/^[^\x00-\x1f\x7f]{1,128}$/u.test(password) ||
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
        async stream(channel, expected) {
            const config = await credentials().load()
            if (!expected || version() !== expected || ![1, 2].includes(channel)) throw new Error('摄像头配置已变化。')
            return run(config, channel)
        },
    }
}
